/**
 * Ingest-lag health: how many source files the adapters discover that the
 * scheduler has not yet ingested, how long the oldest has waited past
 * eligibility, and whether the classifier is making progress. Stat-only (no
 * transcript reads), bounded to recently modified files, cached for 60s.
 *
 * "Pending" mirrors scan-once.ts: a discovered file the scheduler would parse
 * on its next tick — no adapter_state row, or a size that differs from the
 * recorded one — and that is past the idle gate. Files parked at
 * MAX_CLASSIFY_FAILURES (same size as when they failed) are counted apart.
 *
 * Lag is measured from eligibility (last write + idle window), not from last
 * write: a file still inside its idle gate is not late, so the idle floor
 * (15 min by default) must not read as a breach. `oldest_pending_at` keeps
 * the oldest pending file's mtime; `oldest_eligible_at` is that mtime plus
 * the idle window, and every age below derives from the latter.
 */

import { stat } from "node:fs/promises";
import type Database from "better-sqlite3";
import type { Pool } from "pg";
import { StatManyPartialFailure } from "@ports/transcript-adapter.js";
import type { SourceStat, TranscriptAdapter } from "@ports/transcript-adapter.js";
import { MAX_CLASSIFY_FAILURES } from "@core/scheduler/scan-once.js";
import type { SyncSliceTimingOptions } from "@core/scheduler/loop-monitor.js";
import { queryDbReadonly } from "@core/storage/sqlite-read-offloop.js";
import type { SqliteReadPool } from "@core/storage/sqlite-read-pool.js";
import { yieldToEventLoop } from "@core/util/yield-loop.js";
import { PgSessionStore } from "@core/storage/pg-session-store.js";
import type { SqliteSessionStore } from "@core/storage/sqlite-session-store.js";
import { classifyOutcomesSnapshot } from "./classify-outcomes.js";

/** Only files modified in this window are stat'ed, which keeps the pass cheap. */
export const LOOKBACK_MS = 14 * 86_400_000;
const CACHE_TTL_MS = 60_000;
const DEFAULT_ALERT_HOURS = 6;

/** Sources stat'ed per event-loop yield (T1757). `statSource` is `statSync` for
 *  every file-backed adapter, so the whole 14-day discovery list used to be one
 *  synchronous slice — measured as `alert-health took 4949ms (sync slice
 *  1229.5ms)` on the live corpus. 100 stats is a slice of a few ms even on a
 *  loaded volume, and one `setImmediate` per 100 files costs the wall clock
 *  nothing next to the `fs.stat` the adapter's own `discover()` already awaits
 *  per file. */
export const STAT_BATCH_PATHS = 100;

export interface AdapterLag {
  readonly pending: number;
  readonly parked: number;
  /** Sources whose stat threw (busy, mid-sync or corrupt DB); retried every pass. */
  readonly unreadable: number;
  readonly oldest_pending_at: string | null;
  /** Oldest pending file's eligibility time (last write + idle window); null when nothing is pending. */
  readonly oldest_eligible_at: string | null;
}

export interface IngestLagReport {
  readonly adapters: Readonly<Record<string, AdapterLag>>;
  readonly last_success_at: string | null;
  readonly last_progress_at: string | null;
  readonly timeouts_1h: number;
  readonly errors_1h: number;
  readonly lagging: boolean;
  readonly summary: string;
}

export interface AdapterStateEntry {
  readonly fileSize: number | null;
  readonly failureCount: number;
}

export type AdapterStateReader = (adapterName: string) => Promise<ReadonlyMap<string, AdapterStateEntry>>;

export interface IngestLagDeps {
  /** Enabled, detected adapters; called per computation so source changes apply. */
  readonly listAdapters: () => Promise<ReadonlyArray<TranscriptAdapter>>;
  readonly readState: AdapterStateReader;
  readonly idleMinutes: number;
  readonly thresholdHours: number;
  /** Scheduler tick interval; a stall needs three missed ticks. */
  readonly schedulerIntervalMs: number;
  /** Sources stat'ed between yields. Default `STAT_BATCH_PATHS`. */
  readonly yieldEveryPaths?: number;
  /** Yield injection point, so a test can count the hand-offs. */
  readonly yieldFn?: () => Promise<void>;
  /** File-stat injection point (tests); defaults to async `fs.stat`. Lets a
   *  test bound and observe per-batch stat concurrency. */
  readonly statFile?: (path: string) => Promise<SourceStat>;
  /** Loop-monitor sink/threshold for the synchronous segments (T1757). */
  readonly loopLogger?: (msg: string) => void;
  readonly loopThresholdMs?: number;
  /** Where per-adapter failures (e.g. a throwing discover) are reported; defaults to console.error. */
  readonly logger?: (msg: string) => void;
}

/** NLM_INGEST_LAG_ALERT_HOURS, default 6; read once at boot. */
export function ingestLagThresholdHours(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env["NLM_INGEST_LAG_ALERT_HOURS"]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ALERT_HOURS;
}

/** Reads adapter_state from whichever backend the store runs on, as the scheduler does.
 *  `timing` only re-routes the `[loop] sync ..` line (tests); the read is the same. */
export function adapterStateReader(
  store: SqliteSessionStore | PgSessionStore,
  timing: SyncSliceTimingOptions = {},
): AdapterStateReader {
  if (store instanceof PgSessionStore) return pgStateReader(store.pool);
  return sqliteStateReader(store.rawDb(), timing, store.readPool);
}

function sqliteStateReader(
  db: Database.Database,
  _timing: SyncSliceTimingOptions,
  pool?: SqliteReadPool,
): AdapterStateReader {
  return async (adapterName) => {
    // T3358: one statement for every row of this adapter's `adapter_state`
    // (one per source path ever ingested) — now on a pooled read-only worker
    // instead of a timed sync slice (one-shot worker without a pool; inline
    // for `:memory:`). Same rows, same Map.
    // `_timing` only re-routes the (now removed) `[loop] sync` line in tests.
    void _timing;
    const sql =
      "SELECT source_path, file_size, COALESCE(failure_count, 0) AS failure_count FROM adapter_state WHERE adapter_name = ?";
    const label = `ingest-lag adapter_state:${adapterName} worker`;
    const rows = pool
      ? await pool.query<{ source_path: string; file_size: number | null; failure_count: number }>(sql, [adapterName], { label })
      : await queryDbReadonly<{ source_path: string; file_size: number | null; failure_count: number }>(
          db,
          sql,
          [adapterName],
          { label },
        );
    return new Map(rows.map((r) => [r.source_path, { fileSize: r.file_size, failureCount: r.failure_count }]));
  };
}

function pgStateReader(pool: Pool): AdapterStateReader {
  return async (adapterName) => {
    const res = await pool.query<{ source_path: string; file_size: string | null; failure_count: number }>(
      "SELECT source_path, file_size, COALESCE(failure_count, 0) AS failure_count FROM adapter_state WHERE adapter_name = $1",
      [adapterName],
    );
    // pg returns BIGINT as a string.
    return new Map(
      res.rows.map((r) => [
        r.source_path,
        { fileSize: r.file_size === null ? null : Number(r.file_size), failureCount: r.failure_count },
      ]),
    );
  };
}

const UNREADABLE = Symbol("unreadable");

/** Async file stats in flight within one batch (matches scan-once STAT_CONCURRENCY). */
const FILE_STAT_CONCURRENCY = 32;

/** Whole-pass stat for adapters with a batched `statMany` (hermes-agent,
 *  opencode): a single off-loop round-trip, so no per-batch splitting. A
 *  throw marks every source UNREADABLE (never fails the pass). */
async function statManyWhole(
  adapter: TranscriptAdapter,
  paths: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, SourceStat | null | typeof UNREADABLE>> {
  try {
    return (await adapter.statMany!(paths)) as ReadonlyMap<string, SourceStat | null | typeof UNREADABLE>;
  } catch (e) {
    if (e instanceof StatManyPartialFailure) {
      // Only the failed chunk reads UNREADABLE (retried next pass); the good
      // chunks' stats stay in play.
      return new Map<string, SourceStat | null | typeof UNREADABLE>([
        ...e.partial,
        ...e.failedSources.map((s): [string, typeof UNREADABLE] => [s, UNREADABLE]),
      ]);
    }
    return new Map(paths.map((p) => [p, UNREADABLE]));
  }
}

/**
 * One batch of stats. A custom sync stat (none in-tree) keeps its
 * one-source-at-a-time behavior so a throw still maps to that source alone;
 * file sources use bounded-concurrency async stat so a large backlog never
 * bursts one promise per path. Null when the source is gone; UNREADABLE when
 * stat throws (never fails the pass).
 */
async function statSlice(
  adapter: TranscriptAdapter,
  slice: ReadonlyArray<string>,
  statFile: (path: string) => Promise<SourceStat>,
): Promise<ReadonlyMap<string, SourceStat | null | typeof UNREADABLE>> {
  const out = new Map<string, SourceStat | null | typeof UNREADABLE>();
  if (adapter.stat) {
    for (const p of slice) {
      try {
        out.set(p, adapter.stat(p));
      } catch {
        out.set(p, UNREADABLE);
      }
    }
    return out;
  }
  for (let i = 0; i < slice.length; i += FILE_STAT_CONCURRENCY) {
    const chunk = slice.slice(i, i + FILE_STAT_CONCURRENCY);
    await Promise.all(
      chunk.map(async (p) => {
        try {
          const st = await statFile(p);
          out.set(p, { mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          out.set(p, UNREADABLE);
        }
      }),
    );
  }
  return out;
}

async function adapterLag(
  adapter: TranscriptAdapter,
  deps: IngestLagDeps,
  now: number,
): Promise<{ pending: number; parked: number; unreadable: number; oldestMs: number | null }> {
  const state = await deps.readState(adapter.name);
  const idleMs = deps.idleMinutes * 60_000;
  const yieldFn = deps.yieldFn ?? yieldToEventLoop;
  const batch = Math.max(1, deps.yieldEveryPaths ?? STAT_BATCH_PATHS);
  void deps.loopLogger;
  void deps.loopThresholdMs;
  let pending = 0;
  let parked = 0;
  let unreadable = 0;
  let oldestMs: number | null = null;
  // A throwing discover (corrupt DB, unknown schema, SQLITE_BUSY) must not
  // fail the whole lag pass: the scheduler isolates per-adapter scanOnce
  // errors, and so do we — the adapter reports one unreadable source and
  // the log names it.
  let paths: ReadonlyArray<string>;
  try {
    paths = await adapter.discover({ since: new Date(now - LOOKBACK_MS) });
  } catch (e) {
    const log = deps.logger ?? console.error;
    log(`[ingest-lag] ${adapter.name} discover failed, skipped this pass: ${e instanceof Error ? e.message : String(e)}`);
    return { pending, parked, unreadable: 1, oldestMs };
  }
  // T3358: stats are async and bounded — statMany adapters do one off-loop
  // round-trip up front; everything else stats each batch inside the loop
  // (bounded concurrency for files) so yields gate stat I/O, not just
  // counting. No synchronous slice ever logs here. Same paths, same order,
  // same counters.
  const statFile =
    deps.statFile ??
    (async (p: string): Promise<SourceStat> => {
      const st = await stat(p);
      return { mtimeMs: st.mtimeMs, size: st.size };
    });
  const whole = adapter.statMany ? await statManyWhole(adapter, paths) : undefined;
  for (let i = 0; i < paths.length; i += batch) {
    const slice = paths.slice(i, i + batch);
    const stats = whole ?? (await statSlice(adapter, slice, statFile));
    for (const path of slice) {
      const st = stats.get(path);
      if (st === UNREADABLE) {
        unreadable += 1;
        continue;
      }
      if (!st || now - st.mtimeMs < idleMs) continue;
      const prior = state.get(path);
      if (prior && (prior.fileSize ?? 0) === st.size) {
        if (prior.failureCount >= MAX_CLASSIFY_FAILURES) parked += 1;
        continue;
      }
      pending += 1;
      if (oldestMs === null || st.mtimeMs < oldestMs) oldestMs = st.mtimeMs;
    }
    if (i + batch < paths.length) await yieldFn();
  }
  return { pending, parked, unreadable, oldestMs };
}

function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export async function computeIngestLag(deps: IngestLagDeps, now: number = Date.now()): Promise<IngestLagReport> {
  const idleMs = deps.idleMinutes * 60_000;
  // Several sources can share an adapter name (one hermes-agent per remote DB): aggregate by name.
  const byName = new Map<string, { pending: number; parked: number; unreadable: number; oldestMs: number | null }>();
  let totalPending = 0;
  let totalUnreadable = 0;
  let oldestMs: number | null = null;
  for (const adapter of await deps.listAdapters()) {
    try {
      const lag = await adapterLag(adapter, deps, now);
      const agg = byName.get(adapter.name) ?? { pending: 0, parked: 0, unreadable: 0, oldestMs: null };
      agg.pending += lag.pending;
      agg.parked += lag.parked;
      agg.unreadable += lag.unreadable;
      if (lag.oldestMs !== null && (agg.oldestMs === null || lag.oldestMs < agg.oldestMs)) agg.oldestMs = lag.oldestMs;
      byName.set(adapter.name, agg);
      totalPending += lag.pending;
      totalUnreadable += lag.unreadable;
      if (lag.oldestMs !== null && (oldestMs === null || lag.oldestMs < oldestMs)) oldestMs = lag.oldestMs;
    } finally {
      // Adapters are built fresh per pass (listAdapters is called per
      // computation so source changes apply). Pooled adapters boot a read
      // worker on first statMany — close it or every pass leaks a worker
      // thread plus its SQLite handle for the daemon's life. A failing close
      // must neither fail a healthy pass nor mask the pass error, so it is
      // caught (sync throws included — evaluation happens inside the try)
      // and logged.
      try {
        await adapter.close?.();
      } catch (error) {
        (deps.logger ?? console.error)(
          `[ingest-lag] adapter ${adapter.name} close failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  const eligibleAt = (ms: number | null): number | null =>
    ms === null ? null : Math.max(0, now - (ms + idleMs));
  const adapters: Record<string, AdapterLag> = {};
  for (const [name, { oldestMs: adapterOldest, ...counts }] of byName) {
    adapters[name] = {
      ...counts,
      oldest_pending_at: adapterOldest === null ? null : new Date(adapterOldest).toISOString(),
      oldest_eligible_at: adapterOldest === null ? null : new Date(adapterOldest + idleMs).toISOString(),
    };
  }

  const outcomes = classifyOutcomesSnapshot(now);
  // Wait past eligibility, not age since last write: the idle window is
  // expected quiescence, not lateness. Same file is oldest either way (the
  // idle window is uniform per computation).
  const eligibleAgeMs = eligibleAt(oldestMs);
  // Stalled: a file has waited three ticks past eligibility and three ticks
  // passed without progress. Ticks that find nothing do not record progress,
  // so a quiet period alone must not trip this.
  const stallMs = 3 * deps.schedulerIntervalMs;
  const stalled =
    eligibleAgeMs !== null &&
    eligibleAgeMs > stallMs &&
    now - (outcomes.lastProgressAt ?? outcomes.startedAt) > stallMs;
  const lagging = (eligibleAgeMs !== null && eligibleAgeMs > deps.thresholdHours * 3_600_000) || stalled;
  const summary =
    `${totalPending} pending, ` +
    (eligibleAgeMs === null ? "" : `oldest ${formatAge(eligibleAgeMs)}, `) +
    `${outcomes.successes1h} ok/1h` +
    (totalUnreadable > 0 ? `, ${totalUnreadable} unreadable` : "");

  return {
    adapters,
    last_success_at: outcomes.lastSuccessAt === null ? null : new Date(outcomes.lastSuccessAt).toISOString(),
    last_progress_at: outcomes.lastProgressAt === null ? null : new Date(outcomes.lastProgressAt).toISOString(),
    timeouts_1h: outcomes.timeouts1h,
    errors_1h: outcomes.errors1h,
    lagging,
    summary,
  };
}

export interface IngestLagMonitor {
  get(): Promise<IngestLagReport>;
}

/** Caches the computed report for 60s in-process (concurrent callers share one pass). */
export function createIngestLagMonitor(deps: IngestLagDeps, clock: () => number = Date.now): IngestLagMonitor {
  let cached: { at: number; report: Promise<IngestLagReport> } | null = null;
  return {
    get() {
      const now = clock();
      if (cached && now - cached.at < CACHE_TTL_MS) return cached.report;
      const report = computeIngestLag(deps, now);
      cached = { at: now, report };
      report.catch(() => {
        if (cached?.report === report) cached = null;
      });
      return report;
    },
  };
}
