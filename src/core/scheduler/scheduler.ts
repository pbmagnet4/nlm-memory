/**
 * ScanScheduler — periodic ingest loop. Ports `scheduler.py`.
 *
 * Each tick walks the registered adapters, runs scanOnce to discover idle
 * transcript files, classifies the resulting SessionChunks via the active
 * classifier, and persists them through SqliteSessionStore.insertSession
 * with the embedder. Records adapter_state after each successful insert
 * so the next tick is incremental.
 *
 * Single-process: the scheduler runs alongside the HTTP server (Phase D
 * wires it into `nlm start`). No worker thread; Node's event loop is
 * enough — adapter discovery is filesystem-bound and the per-chunk
 * classify call is async-awaited with a wall-clock timeout to keep the
 * tick loop responsive.
 *
 * Confidence floor of 0.3 mirrors Python: classifier outputs below that
 * are skipped rather than persisted as low-quality noise.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { LLMClient } from "@ports/llm-client.js";
import { DEFAULT_CLASSIFY_TIMEOUT_MS } from "@core/classifier/tuning.js";
import type { SessionChunk, TranscriptAdapter } from "@ports/transcript-adapter.js";
import { deriveSubagentMeta } from "@core/adapters/claude-code.js";
import { scanTranscriptDerivables } from "@core/ingest/transcript-derivables.js";
import { registerContradictionPass, type DreamPassSpec } from "@core/dream/contradiction-pass.js";
import { registerDedupPass } from "@core/dream/dedup-pass.js";
import { registerPromotionPass } from "@core/dream/promotion-pass.js";
import type { SignalStore } from "@ports/signal-store.js";
import type { CodeExemplarStore } from "@ports/code-exemplar-store.js";
import type { CodeEmbedder } from "@ports/code-embedder.js";
import type { WorkstreamStore } from "@ports/workstream-store.js";
import { drainSessionExemplars } from "@core/exemplars/capture-from-session.js";
import { extractFacts } from "@core/facts/extract-facts.js";
import { normalizeSignal } from "@core/signals/ingest-signal.js";
import type { SqliteFactStore } from "@core/storage/sqlite-fact-store.js";
import type {
  IngestRecord,
  SqliteSessionStore,
} from "@core/storage/sqlite-session-store.js";
import { PgSessionStore } from "@core/storage/pg-session-store.js";
import type { PgFactStore } from "@core/storage/pg-fact-store.js";
import type { Fact, Signal } from "@shared/types.js";
import { MAX_CLASSIFY_FAILURES, recordClassified, recordClassifiedPg, recordFailed, recordFailedPg, recordSkipped, recordSkippedPg, scanOnce, scanOncePg, SCAN_SINCE_SKEW_MS, type ScanIncremental, type ScanPacing } from "./scan-once.js";
import type Database from "better-sqlite3";
import type { Violation } from "@core/integrity/check-invariants.js";
import { runCheapChecksOffLoop } from "@core/integrity/integrity-offloop.js";
import { ingestConcurrency } from "@core/classifier/inflight-limiter.js";
import { classifyAdaptive } from "@core/classifier/hierarchical-classify.js";
import { isTransientLLMError } from "@core/classifier/transient-error.js";
import { appendShadowLine, gatedClassification, type GateVerdict, type IngestGateMode } from "@core/classifier/ingest-gate.js";
import { recordClassifyFailure, recordClassifySuccess, recordIngestProgress } from "@core/health/classify-outcomes.js";
import { classifyInflightEnd, classifyInflightStart } from "./classify-inflight.js";
import { TimeoutError } from "@core/util/with-timeout.js";
import {
  timeJob,
  withActiveJob,
  DEFAULT_SYNC_SLICE_THRESHOLD_MS as DEFAULT_LOOP_THRESHOLD_MS,
} from "./loop-monitor.js";
import { bindSessionToWorkstream } from "@core/workstream/bind.js";
import { parseWorkTopics, aliasToLabelMap } from "@core/workstream/work-topics.js";
import { deriveScope } from "@core/scope/derive-scope.js";
import { loadAliasMap } from "@core/scope/alias-map.js";
import { scopeStampEnabled } from "@core/scope/stamp-flag.js";
import { DEFAULT_TEAM_ID } from "@core/tenancy/default-team.js";
import { relevanceStatePath, RELEVANCE_WINDOW_MS } from "@core/health/relevance-judge.js";

function bindWorkstreamsEnabled(): boolean {
  return process.env["NLM_WORKSTREAM_BIND"] === "true";
}

function loadAliasToLabel(): Map<string, string> {
  try {
    const raw = readFileSync(join(homedir(), ".nlm", "work-topics.json"), "utf8");
    return aliasToLabelMap(parseWorkTopics(JSON.parse(raw)));
  } catch {
    // Workstream alias map missing or malformed - workstreams unbound.
    return new Map();
  }
}

// T3331: 10 min. The SLO pages when the oldest pending transcript passes
// 15 min, and a quiesced file waits up to one tick past the idle gate, so
// the interval must sit comfortably under 15 min. Affordable because the
// tick is incremental now (pruned discover + async stat + size-gated parse).
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;

/**
 * T3331: every Nth tick is a full scan (no watermark). Bounds every residual
 * hole the incremental pass cannot see — a transcript with a future mtime,
 * a whole tree restored with backdated mtimes — to ~N ticks. At the 10 min
 * interval this is hourly: 5 cheap ticks per full one.
 */
const FULL_SCAN_EVERY_TICKS = 6;
const DEFER_BASE_MS = 30_000;
const DEFER_CAP_MS = 10 * 60 * 1000;

function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
const DEFAULT_CONFIDENCE_FLOOR = 0.3;
export const DEFAULT_IDLE_MINUTES = 15;
const SUBAGENT_RUNTIMES: ReadonlySet<string> = new Set(["claude-code", "muse"]);
const DEFAULT_EXEMPLAR_MAX_PER_BUCKET = 50;
const BODY_CAP = 200_000;

function exemplarMaxPerBucket(): number {
  const raw = process.env["NLM_EXEMPLAR_MAX_PER_BUCKET"];
  if (raw === undefined) return DEFAULT_EXEMPLAR_MAX_PER_BUCKET;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_EXEMPLAR_MAX_PER_BUCKET;
}
const INTEGRITY_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h

function integrityCheckCachePath(): string {
  return process.env["NLM_INTEGRITY_CACHE"] ?? join(homedir(), ".nlm", "integrity-check.json");
}

/** Marker file for a 24 h job: `{ <key>: ISO }`. Missing, corrupt or a blank
 *  key all mean "run now"; a failed write means it may run again next tick,
 *  which is the lesser evil for a background pass. */
function lastRanAt(path: string, key: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const v = raw[key];
    const at = typeof v === "string" ? Date.parse(v) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

function markRan(path: string, key: string, now: number): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ [key]: new Date(now).toISOString() }), "utf8");
  } catch {
    // cache write failure is non-fatal
  }
}

function shouldRunIntegrityCheck(now: number): boolean {
  const last = lastRanAt(integrityCheckCachePath(), "checkedAt");
  return last === null || now - last >= INTEGRITY_CHECK_INTERVAL_MS;
}

function markIntegrityCheckRan(now: number): void {
  markRan(integrityCheckCachePath(), "checkedAt", now);
}

export interface SchedulerOptions {
  readonly store: SqliteSessionStore | PgSessionStore;
  /** Tenant every ingested session/fact is stamped with. Defaults to
   *  DEFAULT_TEAM_ID (M2 threading semantics — see tenant-clause.ts). */
  readonly tenantId?: string;
  readonly adapters: ReadonlyArray<TranscriptAdapter>;
  readonly classifier: LLMClient;
  readonly embedder?: LLMClient | null;
  /**
   * FactStore for Phase B.2 fact ingest. When provided, the scheduler
   * extracts facts from each classify result and persists them atomically
   * with the session row. Optional — when null, sessions ingest as before
   * with no facts written (backwards-compatible default for tests not yet
   * updated, and for any future caller that wants facts off).
   */
  readonly factStore?: SqliteFactStore | PgFactStore | null;
  /** SignalStore for the self-improvement lane. When set, the tick drains
   *  each chunk's embedded nlm.signal payloads, decoupled from classification. */
  readonly signalStore?: SignalStore | null;
  /** Per-install scope stamped on drained signals. Required when signalStore is set. */
  readonly installScope?: string;
  /** Code-exemplar store. When set + NLM_CODE_EXEMPLARS_ENABLED=1, the tick
   *  captures exemplars from committed sessions after they are stored. */
  readonly exemplarStore?: CodeExemplarStore | null;
  /** Code embedder for exemplar vectors (CodeRankEmbed). */
  readonly codeEmbedder?: CodeEmbedder | null;
  /** WorkstreamStore for flag-gated session binding. When set and
   *  NLM_WORKSTREAM_BIND=true, each ingested session is bound to a workstream. */
  readonly workstreams?: WorkstreamStore | null;
  /** Provider and model name of the active classifier, for provenance stamping. */
  readonly classifierDescriptor?: { readonly provider: string; readonly model: string };
  /** Retired importance gate consulted before the classifier. In "shadow" it only
   *  logs; in "live" a below-threshold session is stored without classification. */
  readonly ingestGate?: IngestGate | null;
  readonly intervalMs?: number;
  /** Per classifier request (per chunk for oversized sessions), read on every call so a live retune applies. */
  readonly classifyTimeoutMs?: () => number;
  readonly confidenceFloor?: number;
  readonly idleMinutes?: number;
  /** Defaults to console.error. Set to a noop in tests. */
  readonly logger?: (msg: string) => void;
  /** Synchronous-slice length at which a scheduler job logs a `[loop] .. took`
   *  line (see loop-monitor.ts). Default 250ms. */
  readonly loopThresholdMs?: number;
  /** T1772 disk guard: when set and tripped, the ingest/dream tick is skipped
   *  wholesale (it is one write-heavy unit). Narrowed to the one method the
   *  tick needs so tests pass a plain fake. See core/health/disk-guard.ts. */
  readonly diskGuard?: { shouldSkip(job: string): Promise<boolean> } | null;
  /** T1782 nightly relevance-precision judge (core/health/relevance-judge.ts).
   *  The daemon owns what it means — the gate's configuration, which store to
   *  expand ids from, where the sample lands — and the scheduler owns when it
   *  may run (once per 24 h), that the disk guard gets the first say, and that
   *  a minutes-long network job never blocks a tick. Absent or `enabled() ===
   *  false` (the default: NLM_RELEVANCE_JUDGE unset) costs one file read a
   *  tick and fires nothing. */
  readonly relevanceNightly?: { readonly enabled: () => boolean; readonly run: () => Promise<unknown> } | null;
  /** T1770 integrity sweep runner. Defaults to the off-loop worker
   *  (`runCheapChecksOffLoop`): file-backed SQLite opens a separate
   *  read-only connection in a worker thread, `:memory:` falls back to the
   *  direct path. Tests stub this to avoid spawning threads. */
  readonly integrityRunner?: ((db: Database.Database) => Promise<ReadonlyArray<Violation>>) | null;
}

export interface IngestGate {
  readonly mode: IngestGateMode;
  readonly threshold: number;
  readonly judge: (text: string) => Promise<GateVerdict>;
  readonly shadowLogPath: string;
}

export interface TickReport {
  readonly inserted: number;
  readonly gatedSkips: number;
  readonly skippedLowConfidence: number;
  readonly classifyFailures: number;
  readonly storageFailures: number;
  readonly chunksSeen: number;
  /** Sessions put back for a later tick (retouched without new content, backing off, or classifier unreachable). */
  readonly deferred: number;
}

export class ScanScheduler {
  private readonly opts: Required<Omit<SchedulerOptions, "embedder" | "factStore" | "signalStore" | "installScope" | "exemplarStore" | "codeEmbedder" | "workstreams" | "classifierDescriptor" | "tenantId" | "ingestGate" | "diskGuard" | "relevanceNightly" | "integrityRunner">> & {
    readonly tenantId: string;
    readonly embedder: LLMClient | null;
    readonly factStore: SqliteFactStore | PgFactStore | null;
    readonly signalStore: SignalStore | null;
    readonly installScope: string;
    readonly exemplarStore: CodeExemplarStore | null;
    readonly codeEmbedder: CodeEmbedder | null;
    readonly workstreams: WorkstreamStore | null;
    readonly classifierDescriptor: { readonly provider: string; readonly model: string } | undefined;
    readonly ingestGate: IngestGate | null;
    readonly diskGuard: { shouldSkip(job: string): Promise<boolean> } | null;
    readonly relevanceNightly: { readonly enabled: () => boolean; readonly run: () => Promise<unknown> } | null;
    readonly integrityRunner: ((db: Database.Database) => Promise<ReadonlyArray<Violation>>) | null;
  };
  private readonly aliasToLabel: ReadonlyMap<string, string>;
  /** Periodic background passes (dream lane), run from the tick tail. */
  private readonly dreamPasses: DreamPassSpec[] = [];
  private readonly dreamPassLastRun = new Map<string, number>();
  /** One nightly relevance judge at a time — it outlives the tick that fired it. */
  private relevanceRunning = false;
  private relevanceTask: Promise<void> | null = null;
  private readonly activeTicks = new Set<Promise<TickReport>>();
  private stopped = true;
  /** Hash of the normalized text last classified per source; a touch that adds no content is not re-classified. */
  private readonly classifiedHash = new Map<string, string>();
  /** Sources whose last attempt hit an infrastructure error; retried after `until` with doubling delay. */
  private readonly deferrals = new Map<string, { until: number; delayMs: number }>();
  /**
   * T3331 incremental scan: per-adapter end time of the last scanOnce pass.
   * The next tick passes `since = lastEnd - idle - skew` so adapters can
   * prune untouched directories. In-memory only: a restart starts from a
   * full scan, which also heals anything appended while the daemon was down.
   */
  private readonly scanHighWater = new Map<string, number>();
  private readonly pendingPaths = new Map<string, Set<string>>();
  /** Ticks completed (drives the periodic full scan). */
  private tickCount = 0;
  private timer: NodeJS.Timeout | null = null;
  /** Set by start(); when false the tick wrapper skips timing so a stopped
   *  scheduler's manual tick() calls (tests, `nlm scan --once`) stay quiet. */
  private timingEnabled = false;

  constructor(opts: SchedulerOptions) {
    this.opts = {
      store: opts.store,
      tenantId: opts.tenantId ?? DEFAULT_TEAM_ID,
      adapters: opts.adapters,
      classifier: opts.classifier,
      embedder: opts.embedder ?? null,
      factStore: opts.factStore ?? null,
      signalStore: opts.signalStore ?? null,
      installScope: opts.installScope ?? "default",
      exemplarStore: opts.exemplarStore ?? null,
      codeEmbedder: opts.codeEmbedder ?? null,
      workstreams: opts.workstreams ?? null,
      classifierDescriptor: opts.classifierDescriptor,
      ingestGate: opts.ingestGate && opts.ingestGate.mode !== "off" ? opts.ingestGate : null,
      intervalMs: opts.intervalMs ?? DEFAULT_INTERVAL_MS,
      classifyTimeoutMs: opts.classifyTimeoutMs ?? (() => DEFAULT_CLASSIFY_TIMEOUT_MS),
      confidenceFloor: opts.confidenceFloor ?? DEFAULT_CONFIDENCE_FLOOR,
      idleMinutes: opts.idleMinutes ?? DEFAULT_IDLE_MINUTES,
      logger: opts.logger ?? ((msg) => console.error(msg)),
      loopThresholdMs: opts.loopThresholdMs ?? DEFAULT_LOOP_THRESHOLD_MS,
      diskGuard: opts.diskGuard ?? null,
      relevanceNightly: opts.relevanceNightly ?? null,
      integrityRunner: opts.integrityRunner ?? null,
    };
    this.aliasToLabel = loadAliasToLabel();

    // T1609 contradiction dream pass. Policy lives in the settings module:
    // the pass always registers and its run closure reads the live
    // settings, so POST /api/dreaming edits apply with no restart. The PG
    // backend passes no sqlite handle and the pass self-skips.
    registerContradictionPass({
      host: this,
      sqliteDb: opts.store instanceof PgSessionStore ? null : opts.store.rawDb(),
      factStore: this.opts.factStore,
      transcripts: this.opts.store,
      llm: this.opts.classifier,
      tenantId: this.opts.tenantId,
      logger: this.opts.logger,
    });

    // T1610 dedup dream pass. Same live-settings split: it always
    // registers and its run closure reads the live settings, so
    // POST /api/dreaming edits apply with no restart. Deterministic
    // scoring, no LLM lane. The PG backend passes no sqlite handle and
    // the pass self-skips.
    registerDedupPass({
      host: this,
      sqliteDb: opts.store instanceof PgSessionStore ? null : opts.store.rawDb(),
      factStore: this.opts.factStore,
      tenantId: this.opts.tenantId,
      logger: this.opts.logger,
    });

    // T1611 promotion dream pass. Same live-settings split as its siblings:
    // it always registers and its run closure reads the live settings, so
    // POST /api/dreaming edits — enabling the pass included — apply with no
    // restart. Deterministic scoring over hook/citation telemetry, no LLM
    // lane. The PG backend passes no sqlite handle and the pass self-skips.
    registerPromotionPass({
      host: this,
      sqliteDb: opts.store instanceof PgSessionStore ? null : opts.store.rawDb(),
      tenantId: this.opts.tenantId,
      logger: this.opts.logger,
    });
  }

  /**
   * Register a periodic background pass (e.g. the contradiction dream pass).
   * Runs at the end of a tick at most once per `pass.intervalMs`; a failing
   * pass is logged and never breaks ingest.
   */
  registerDreamPass(pass: DreamPassSpec): void {
    this.dreamPasses.push(pass);
  }

  /** Returns the verdict when the live gate says skip; null means classify. */
  private async consultGate(chunk: SessionChunk): Promise<GateVerdict | null> {
    const gate = this.opts.ingestGate;
    if (!gate) return null;
    const verdict = await gate.judge(chunk.text);
    if (gate.mode === "shadow") {
      try {
        appendShadowLine(gate.shadowLogPath, { id: chunk.id, runtime: chunk.runtime, chars: chunk.text.length, threshold: gate.threshold, ...verdict });
      } catch (e) {
        this.opts.logger(`[scheduler] gate shadow log write failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return null;
    }
    return verdict.skip ? verdict : null;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.timingEnabled = process.env["NLM_LOOP_LOG"] !== "0";
    this.scheduleNext(0);
  }

  stop(): void {
    this.stopped = true;
    this.timingEnabled = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async drain(): Promise<void> {
    while (this.activeTicks.size > 0 || this.relevanceTask) {
      await Promise.allSettled([...this.activeTicks, ...(this.relevanceTask ? [this.relevanceTask] : [])]);
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.scheduleNext(this.opts.intervalMs));
    }, delayMs);
  }

  /** Timed entry point. The tick is the scheduler's biggest single unit of
   *  synchronous SQLite work (scanOnce discovery, insertSession, adapter_state
   *  writes) so it gets its own `[loop]` line. See loop-monitor.ts for why a
   *  *sync slice* rather than wall time is the trigger. */
  tick(): Promise<TickReport> {
    const tick = this.timed("scheduler-tick", () => this.runTick());
    this.activeTicks.add(tick);
    void tick.then(() => this.activeTicks.delete(tick), () => this.activeTicks.delete(tick));
    return tick;
  }

  /** Run one scheduler unit under both loop hooks (T1757): entered into the
   *  process-wide active-job set so a `[loop] stall` line can name it, and —
   *  when measurement is on — timed for its own `[loop] .. took` line. The two
   *  are independent: attribution has to survive `NLM_LOOP_LOG=0`, because the
   *  lag monitor keeps sampling in that mode and an unattributed stall is the
   *  exact finding this task was opened for. */
  private async timed<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    if (!this.timingEnabled) return withActiveJob(name, fn);
    return withActiveJob(name, () =>
      timeJob(name, fn, { logger: this.opts.logger, thresholdMs: this.opts.loopThresholdMs }),
    );
  }

  /**
   * T1782: fire the nightly relevance sample. Deliberately *not* awaited — the
   * job is minutes of network time (measured p95 20 s per judge call), and a tick
   * that waits on an inference host is the exact shape the loop monitor exists
   * to catch; it would also sit inside `withActiveJob("scheduler-tick")` and get
   * blamed for stalls it does not cause. Gates, cheapest first: the flag, the
   * once-a-night marker, the disk guard (the job writes, so it asks like every
   * other job). The marker is written before the run, so a night that fails
   * against an offline judge costs one WARN a day rather than a retry every tick.
   */
  private fireRelevanceNightly(): void {
    const job = this.opts.relevanceNightly;
    if (!job || !job.enabled() || this.relevanceRunning) return;
    const marker = relevanceStatePath();
    const now = Date.now();
    const last = lastRanAt(marker, "attemptedAt");
    if (last !== null && now - last < RELEVANCE_WINDOW_MS) return;
    this.relevanceRunning = true;
    markRan(marker, "attemptedAt", now);
    this.relevanceTask = (async () => {
      if (this.opts.diskGuard && (await this.opts.diskGuard.shouldSkip("relevance-nightly"))) return;
      await job.run();
    })()
      .catch((e: unknown) => {
        this.opts.logger(
          `[relevance] WARN nightly judge failed (${e instanceof Error ? e.message : String(e)}); the last sample stands`,
        );
      })
      .finally(() => {
        this.relevanceRunning = false;
        this.relevanceTask = null;
      });
  }

  private async runTick(): Promise<TickReport> {
    const stages = ["read", "queue", "classify", "facts", "insert", "total"] as const;
    type Stage = typeof stages[number];
    const sums: Record<Stage, number> = { read: 0, queue: 0, classify: 0, facts: 0, insert: 0, total: 0 };
    const maxima = { ...sums };
    let timedSessions = 0;
    const logSummary = (): void => {
      const fields = stages.map((stage) => `${stage}_sum=${Math.round(sums[stage])} ${stage}_max=${Math.round(maxima[stage])}`).join(" ");
      this.opts.logger(`[ingest] tick count=${timedSessions} ${fields}`);
    };
    // T1772: a tripped disk guard pauses the whole tick — discovery is pure
    // read but classification ends in writes, and the dream passes at the
    // tick tail all write. Recall and every other read path stay served.
    if (this.opts.diskGuard && (await this.opts.diskGuard.shouldSkip("scheduler-tick"))) {
      logSummary();
      return { inserted: 0, gatedSkips: 0, skippedLowConfidence: 0, classifyFailures: 0, storageFailures: 0, chunksSeen: 0, deferred: 0 };
    }
    this.tickCount += 1;
    // T3331: first tick per adapter is a full scan (watermark empty); every
    // FULL_SCAN_EVERY_TICKS-th tick is a full scan again (bounds the holes
    // pruning cannot see). All other ticks prune untouched directories.
    const fullScanTick = this.tickCount % FULL_SCAN_EVERY_TICKS === 0;

    let inserted = 0;
    let skippedLowConfidence = 0;
    let gatedSkips = 0;
    let classifyFailures = 0;
    let storageFailures = 0;
    let chunksSeen = 0;
    let deferred = 0;

    const now = Date.now();
    // Backend split: exactly one of (_pgPool, sqliteDb) is non-null. PG branches
    // use the pool; SQLite branches use the raw better-sqlite3 handle.
    const store = this.opts.store;
    const _pgPool = store instanceof PgSessionStore ? store.pool : null;
    const sqliteDb = store instanceof PgSessionStore ? null : store.rawDb();
    // T3363: the store's persistent read pool serves scanOnce's adapter_state
    // SELECT — one warm pool per tick instead of a one-shot worker spawn.
    const readPool = store instanceof PgSessionStore ? undefined : store.readPool;
    const writer = store instanceof PgSessionStore ? undefined : store.writeWorker;
    // T1770: daily cheap-invariant sweep off the main JS loop. File-backed
    // SQLite runs in a worker thread over a separate read-only connection
    // (awaiting it yields the event loop, so HTTP/recall stay served); the
    // `:memory:` fallback runs directly on the live handle. PG has no branch
    // here and stays unaffected. Cadence (24 h marker, stamped only on
    // success) and FAIL/error logging are unchanged; there is deliberately no
    // `[loop] integrity-check` sync-slice line — nothing synchronous remains.
    if (!_pgPool && shouldRunIntegrityCheck(now)) {
      try {
        const violations = await (this.opts.integrityRunner ?? runCheapChecksOffLoop)(sqliteDb!);
        markIntegrityCheckRan(now);
        for (const v of violations) {
          this.opts.logger(`[integrity] FAIL ${v.id} count=${v.count} ${v.description}  run \`nlm doctor\` to inspect or \`nlm doctor --fix\` to repair`);
        }
      } catch (e) {
        this.opts.logger(`[integrity] check error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // T1782: fired, never awaited — see fireRelevanceNightly.
    this.fireRelevanceNightly();

    let classifierDown = false;
    const pending: Array<{ adapter: TranscriptAdapter; item: Awaited<ReturnType<typeof scanOnce>>[number] }> = [];
    for (const adapter of this.opts.adapters) {
      let results;
      let paths = this.pendingPaths.get(adapter.name);
      if (!paths) {
        paths = new Set();
        this.pendingPaths.set(adapter.name, paths);
      }
      try {
        // T3331: first tick per adapter is a full scan (no watermark yet);
        // later ticks prune untouched directories. The window reaches back
        // past the idle gate plus skew so files that were still writing, or
        // landed mid-scan, are re-examined next tick.
        const lastEnd = this.scanHighWater.get(adapter.name);
        const incremental: ScanIncremental | undefined = (lastEnd === undefined || fullScanTick)
          ? undefined
          : {
            since: new Date(lastEnd - this.opts.idleMinutes * 60_000 - SCAN_SINCE_SKEW_MS),
            pruneUnchangedDirs: true,
          };
        results = await this.timed(`scan:${adapter.name}`, () => _pgPool
          ? scanOncePg(adapter, this.opts.idleMinutes, _pgPool, Date.now(), this.opts.logger, this.scanPacing, incremental, paths)
          : scanOnce(adapter, this.opts.idleMinutes, sqliteDb!, Date.now(), this.opts.logger, this.scanPacing, incremental, readPool, writer, paths));
        this.scanHighWater.set(adapter.name, Date.now());
      } catch (e) {
        this.opts.logger(
          `[scheduler] scanOnce error for ${adapter.name}: ${e instanceof Error ? e.message : String(e)}`,
        );
        continue;
      }

      pending.push(...results.map((item) => ({ adapter, item })));
    }
    pending.sort((a, b) => a.item.chunk.startedAt.localeCompare(b.item.chunk.startedAt) || a.item.chunk.id.localeCompare(b.item.chunk.id));
    const enqueued = performance.now();
    let priorInsert = Promise.resolve();
    const processSession = async ({ adapter, item: { chunk, supersedes, fileSize, resumed, readMs } }: typeof pending[number], waitForPrior: Promise<void>, release: () => void): Promise<void> => {
        const started = performance.now();
        const durations: Record<Stage, number> = { read: readMs, queue: started - enqueued, classify: 0, facts: 0, insert: 0, total: 0 };
        try {
          chunksSeen += 1;
          const stateKey = `${adapter.name}\0${chunk.sourcePath}`;
          const backoff = this.deferrals.get(stateKey);
          if (backoff && now < backoff.until) {
            deferred += 1;
            return;
          }
          const hash = contentHash(chunk.text);
          if (resumed && this.classifiedHash.get(stateKey) === hash) {
            // Source changed on disk but yields the same session text: remember the new size, skip the classifier.
            if (_pgPool) {
              await recordClassifiedPg(_pgPool, adapter.name, chunk.sourcePath, chunk.id, fileSize);
            } else {
              if (writer) await writer.call<void>("adapterState", "recordClassified", [adapter.name, chunk.sourcePath, chunk.id, fileSize]);
              else recordClassified(sqliteDb!, adapter.name, chunk.sourcePath, chunk.id, fileSize);
            }
            recordIngestProgress();
            this.pendingPaths.get(adapter.name)?.delete(chunk.sourcePath);
            deferred += 1;
            return;
          }
          const chunkScope: string | null = scopeStampEnabled()
            ? (deriveScope(chunk.projectDir ?? "", loadAliasMap()) ?? null)
            : null;
          await this.drainSignals(chunk, chunkScope);

          const gated = await this.consultGate(chunk);
          let classification;
          if (gated) {
            gatedSkips += 1;
            classification = gatedClassification(chunk.label);
            this.opts.logger(`[scheduler] gate skipped classifier for ${chunk.id} (P(stored) ${gated.score?.toFixed(3)})`);
          } else {
            // In-flight age (T1769): tracked at the scheduler boundary only —
            // one-shot classifyAdaptive callers (reprocess, reclassify-oversized)
            // are untracked and unchanged. The finally always clears, success or
            // failure, so a dead call can never wedge the snapshot.
            if (classifierDown) { deferred += 1; return; }
            const inflight = classifyInflightStart();
            const classifyStart = performance.now();
            try {
              classification = await classifyAdaptive(chunk.text, this.opts.classifier, {
                perCallTimeoutMs: this.opts.classifyTimeoutMs(),
              });
              recordClassifySuccess();
            } catch (e) {
              recordClassifyFailure(e instanceof TimeoutError ? "timeout" : "error");
              if (isTransientLLMError(e)) {
                classifierDown = true;
                // Infrastructure error, not the transcript's fault: no strike, retry with exponential backoff.
                const delayMs = Math.min((backoff?.delayMs ?? DEFER_BASE_MS / 2) * 2, DEFER_CAP_MS);
                this.deferrals.set(stateKey, { until: Date.now() + delayMs, delayMs });
                deferred += 1;
                this.opts.logger(
                  `[scheduler] classifier unavailable for ${chunk.id} (${e instanceof Error ? e.message : String(e)}): deferred, retry in ${Math.round(delayMs / 1000)}s`,
                );
                return;
              }
              classifyFailures += 1;
              const reason = e instanceof TimeoutError ? "timed out" : `error: ${e instanceof Error ? e.message : String(e)}`;
              let count: number;
              if (_pgPool) {
                count = await recordFailedPg(_pgPool, adapter.name, chunk.sourcePath, fileSize);
              } else {
                if (writer) await writer.call<void>("adapterState", "recordFailed", [adapter.name, chunk.sourcePath, fileSize]);
                else recordFailed(sqliteDb!, adapter.name, chunk.sourcePath, fileSize);
                count = sqliteDb!
                  .prepare<[string, string], { failure_count: number }>(
                    "SELECT COALESCE(failure_count, 0) AS failure_count FROM adapter_state WHERE adapter_name = ? AND source_path = ?",
                  )
                  .get(adapter.name, chunk.sourcePath)?.failure_count ?? 1;
              }
              const ceiling = count >= MAX_CLASSIFY_FAILURES ? ` (failure ${count}/${MAX_CLASSIFY_FAILURES} — will skip until file grows)` : ` (failure ${count}/${MAX_CLASSIFY_FAILURES})`;
              this.pendingPaths.get(adapter.name)?.delete(chunk.sourcePath);
              this.opts.logger(`[scheduler] classifier ${reason} for ${chunk.id}${ceiling}`);
              return;
            } finally {
              durations.classify = performance.now() - classifyStart;
              classifyInflightEnd(inflight);
            }
          }

          if (classification.confidence < this.opts.confidenceFloor) {
            skippedLowConfidence += 1;
            if (_pgPool) {
              await recordSkippedPg(_pgPool, adapter.name, chunk.sourcePath, fileSize);
            } else {
              if (writer) await writer.call<void>("adapterState", "recordSkipped", [adapter.name, chunk.sourcePath, fileSize]);
              else recordSkipped(sqliteDb!, adapter.name, chunk.sourcePath, fileSize);
            }
            recordIngestProgress();
            this.pendingPaths.get(adapter.name)?.delete(chunk.sourcePath);
            this.opts.logger(
              `[scheduler] low-confidence (${classification.confidence} < ${this.opts.confidenceFloor}) for ${chunk.id} - skipping until file grows`,
            );
            return;
          }

          // Task #352 phase 2: stamp agent_persona/parent_session_id at classify
          // time. claude-code and muse encode subagent lineage in
          // runtimeSessionId + label (deriveSubagentMeta reverses that encoding);
          // every other adapter has no subagent concept, so persona is just the
          // runtime name.
          const subagentMeta = SUBAGENT_RUNTIMES.has(adapter.name)
            ? deriveSubagentMeta(chunk.runtimeSessionId, chunk.label)
            : { persona: adapter.name, parentSessionId: null };

          // Task #352 phase 2 (Task 5): re-scan the raw transcript for
          // primary_model/total_tokens/skill. claude-code-jsonl only in v1;
          // scanTranscriptDerivables itself returns all-null for every other
          // transcriptKind, so this is safe to call unconditionally.
          const transcriptDerivables = await scanTranscriptDerivables(chunk.sourcePath, adapter.transcriptKind);

          const record: IngestRecord = {
            id: chunk.id,
            runtime: chunk.runtime,
            runtimeSessionId: chunk.runtimeSessionId || null,
            startedAt: chunk.startedAt,
            endedAt: chunk.endedAt || null,
            durationMin: chunk.durationMin,
            label: classification.label,
            summary: classification.summary,
            body: chunk.text.slice(0, BODY_CAP),
            status: "closed",
            transcriptKind: adapter.transcriptKind,
            transcriptPath: chunk.sourcePath,
            transcriptOffset: chunk.byteRange[0],
            transcriptLength: chunk.byteRange[1],
            entities: classification.entities,
            decisions: classification.decisions,
            openQuestions: classification.open,
            scope: chunkScope,
            projectDir: chunk.projectDir,
            agentPersona: subagentMeta.persona,
            parentSessionId: subagentMeta.parentSessionId,
            primaryModel: transcriptDerivables.primaryModel,
            totalTokens: transcriptDerivables.totalTokens,
            skill: transcriptDerivables.skill,
            ...(gated
              ? { classifier: { provider: "ingest-gate", model: "gate", confidence: gated.score ?? 0 } }
              : this.opts.classifierDescriptor !== undefined
                ? { classifier: { ...this.opts.classifierDescriptor, confidence: classification.confidence } }
                : {}),
          };

          const supersedesArg = supersedes ? { priorSessionId: supersedes, kind: "replaces" as const } : null;
          const factsStart = performance.now();
          const facts: ReadonlyArray<Fact> = this.opts.factStore
            ? extractFacts(classification, chunk.id, chunk.startedAt, { sourceBody: record.body ?? "" })
            : [];
          durations.facts = performance.now() - factsStart;

          await waitForPrior;
          try {
            const insertStart = performance.now();
            try {
            // Store + factStore are constructed from the same backend, so the
            // factStore cast below is sound — TS just can't correlate the two
            // union members across a single call site.
            if (store instanceof PgSessionStore) {
              await store.insertSession(this.opts.tenantId, record, this.opts.embedder, supersedesArg,
                this.opts.factStore ? { factStore: this.opts.factStore as PgFactStore, facts } : null);
            } else {
              await store.insertSession(this.opts.tenantId, record, this.opts.embedder, supersedesArg,
                this.opts.factStore ? { factStore: this.opts.factStore as SqliteFactStore, facts } : null);
            }
            if (_pgPool) {
              await recordClassifiedPg(_pgPool, adapter.name, chunk.sourcePath, chunk.id, fileSize);
            } else {
              if (writer) await writer.call<void>("adapterState", "recordClassified", [adapter.name, chunk.sourcePath, chunk.id, fileSize]);
              else recordClassified(sqliteDb!, adapter.name, chunk.sourcePath, chunk.id, fileSize);
            }
            } finally {
              durations.insert = performance.now() - insertStart;
              release();
            }
            recordIngestProgress();
            this.pendingPaths.get(adapter.name)?.delete(chunk.sourcePath);
            inserted += 1;
            this.deferrals.delete(stateKey);
            if (!gated) this.classifiedHash.set(stateKey, hash);
            if (!gated && bindWorkstreamsEnabled() && this.opts.workstreams) {
              await bindSessionToWorkstream(
                {
                  namer: this.opts.classifier,
                  workstreams: this.opts.workstreams,
                  sessions: this.opts.store,
                  aliasToLabel: this.aliasToLabel,
                  log: this.opts.logger,
                },
                this.opts.tenantId,
                {
                  sessionId: chunk.id,
                  label: classification.label,
                  summary: classification.summary,
                  ...(record.body != null ? { body: record.body } : {}),
                  entities: classification.entities,
                  startedAt: chunk.startedAt,
                  scope: chunkScope,
                },
              );
            }
            if (this.opts.exemplarStore && this.opts.installScope) {
              await drainSessionExemplars(
                this.opts.tenantId,
                {
                  sessionId: chunk.id,
                  projectDir: chunk.projectDir,
                  text: chunk.text,
                  startedAt: chunk.startedAt,
                  summary: classification.summary,
                  decisions: classification.decisions,
                  installScope: this.opts.installScope,
                  ...(chunk.model ? { model: chunk.model } : {}),
                  scope: chunkScope,
                },
                { exemplarStore: this.opts.exemplarStore, codeEmbedder: this.opts.codeEmbedder, logger: this.opts.logger },
              );
            }
          } catch (e) {
            storageFailures += 1;
            if (_pgPool) {
              await recordFailedPg(_pgPool, adapter.name, chunk.sourcePath, fileSize);
            } else {
              if (writer) await writer.call<void>("adapterState", "recordFailed", [adapter.name, chunk.sourcePath, fileSize]);
              else recordFailed(sqliteDb!, adapter.name, chunk.sourcePath, fileSize);
            }
            this.opts.logger(
              `[scheduler] storage error for ${chunk.id}: ${e instanceof Error ? e.message : String(e)}`,
            );
            this.pendingPaths.get(adapter.name)?.delete(chunk.sourcePath);
          }
        } catch (e) {
          storageFailures += 1;
          this.opts.logger(`[scheduler] ingest error for ${chunk.id}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          release();
          durations.total = readMs + durations.queue + performance.now() - started;
          timedSessions += 1;
          for (const stage of stages) {
            sums[stage] += durations[stage];
            maxima[stage] = Math.max(maxima[stage], durations[stage]);
          }
          const fields = stages.map((stage) => `${stage}=${Math.round(durations[stage])}`).join(" ");
          this.opts.logger(`[ingest] session ${adapter.name} ${chunk.id.slice(0, 12)} ${fields}`);
        }
      };
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < pending.length) {
          const item = pending[next++]!;
          const waitForPrior = priorInsert;
          let release!: () => void;
          const turn = new Promise<void>((resolve) => { release = resolve; });
          priorInsert = Promise.all([waitForPrior, turn]).then(() => {});
          await processSession(item, waitForPrior, release);
        }
      };
      await Promise.all(Array.from({ length: Math.min(ingestConcurrency(), pending.length) }, worker));
    logSummary();

    if (
      process.env["NLM_CODE_EXEMPLARS_ENABLED"] === "1" &&
      this.opts.exemplarStore &&
      this.opts.installScope
    ) {
      try {
        const pruned = await this.opts.exemplarStore.pruneReverted(this.opts.tenantId, this.opts.installScope);
        if (pruned > 0) {
          this.opts.logger(`[scheduler] exemplar pruneReverted: deleted ${pruned}`);
        }
      } catch (e) {
        this.opts.logger(
          `[scheduler] exemplar pruneReverted failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      try {
        await this.opts.exemplarStore.applyBucketCap(this.opts.tenantId, this.opts.installScope, exemplarMaxPerBucket());
      } catch (e) {
        this.opts.logger(
          `[scheduler] exemplar bucket cap failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    // Dream lane: rate-limited background passes, after ingest work so a
    // long sample never delays discovery/classification of new transcripts.
    for (const pass of this.dreamPasses) {
      if (now - (this.dreamPassLastRun.get(pass.name) ?? 0) < pass.intervalMs) continue;
      try {
        await this.timed(`dream-pass:${pass.name}`, () => pass.run());
        // Stamp only on success: a throwing pass must retry on the next tick
        // instead of consuming its whole interval slot.
        this.dreamPassLastRun.set(pass.name, Date.now());
      } catch (e) {
        this.opts.logger(
          `[scheduler] dream pass ${pass.name} failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    return { inserted, gatedSkips, skippedLowConfidence, classifyFailures, storageFailures, chunksSeen, deferred };
  }

  /** Pacing for the per-source scan loops (T1757). The yields are always on —
   *  they are the fix, not the measurement — while the `[loop] sync scan:..`
   *  lines follow the same `NLM_LOOP_LOG` switch as every other loop line. */
  private get scanPacing(): ScanPacing {
    return this.timingEnabled
      ? { loopLogger: this.opts.logger, loopThresholdMs: this.opts.loopThresholdMs }
      : {};
  }

  private async drainSignals(chunk: { id: string; signals?: ReadonlyArray<unknown> }, scope: string | null): Promise<void> {
    if (process.env["NLM_SIGNALS_ENABLED"] === "0") return;
    if (!this.opts.signalStore || !chunk.signals?.length) return;
    const inheritedScope = scope === "global" ? null : scope;
    try {
      const normalized: Signal[] = [];
      for (const raw of chunk.signals) {
        try {
          const sig = normalizeSignal(raw, this.opts.installScope);
          normalized.push({ ...sig, scope: inheritedScope });
        } catch {
          // skip a malformed embedded signal; one bad entry must not lose the rest
        }
      }
      if (normalized.length > 0) await this.opts.signalStore.insertMany(this.opts.tenantId, normalized);
    } catch (e) {
      this.opts.logger(
        `[scheduler] signal drain failed for ${chunk.id}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

