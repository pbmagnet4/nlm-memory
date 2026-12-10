import type { SqliteWriteWorker } from "@core/storage/sqlite-write-worker.js";
/**
 * scanOnce — mtime-gated incremental discovery shared by every adapter.
 *
 * The Python codebase bundled this logic into each adapter (`scan_once` +
 * `record_classified` methods). In the TS port the adapter stays a pure
 * parser (TranscriptAdapter port); the mtime check and adapter_state
 * upsert live here, generic over the adapter. Same behavior, less
 * duplication across claude-code / hermes / pi.
 *
 * Contract (per file under adapter.discover()):
 *   - If `now - mtime < idleMinutes * 60s` → still active, skip
 *   - Lookup adapter_state by (adapterName, sourcePath):
 *       no row + file idle                       → NEW: parse + return (chunk, supersedes=null)
 *       row exists, size match, failures < ceil  → UNCHANGED: skip
 *       row exists, size match, failures >= ceil → FAILED_CEILING: skip (log once per session)
 *       row exists, file grew                    → RESUMED: parse + return, reset failure_count
 *   - After successful classify+insert downstream, call `recordClassified`
 *     to upsert adapter_state with the new size + session_id.
 *   - On classify/storage failure, call `recordFailed` to increment failure_count.
 *     When failure_count reaches MAX_CLASSIFY_FAILURES and the file hasn't grown,
 *     the file is permanently skipped until new content arrives.
 */

import { promises as fsPromises, statSync } from "node:fs";
import type Database from "better-sqlite3";
import type { Pool } from "pg";
import { StatManyPartialFailure } from "@ports/transcript-adapter.js";
import type {
  DiscoverOptions,
  SessionChunk,
  SourceStat,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import { queryDbReadonly } from "@core/storage/sqlite-read-offloop.js";
import type { SqliteReadPool } from "@core/storage/sqlite-read-pool.js";
import { yieldToEventLoop } from "@core/util/yield-loop.js";
import {
  INGEST_SEGMENT_THRESHOLD_MS,
  timeSyncSlice,
  type SyncSliceTimingOptions,
} from "@core/scheduler/loop-monitor.js";
import { recordIngestProgress } from "@core/health/classify-outcomes.js";

export interface ScanResult {
  readonly chunk: SessionChunk;
  readonly supersedes: string | null;
  readonly fileSize: number;
  readonly readMs: number;
  /** True when the source was classified before and has changed size since (not a first sighting). */
  readonly resumed: boolean;
}

export const MAX_CLASSIFY_FAILURES = 3;
export const MAX_PENDING_PATHS = 10_000;

function rememberPending(pending: Set<string> | undefined, path: string): void {
  if (!pending || pending.has(path)) return;
  if (pending.size >= MAX_PENDING_PATHS) pending.delete(pending.values().next().value!);
  pending.add(path);
}

/**
 * T3331 incremental scan hint. `since` is the scheduler's high-water mark
 * (last scan end minus the idle window and a skew margin); adapters may skip
 * readdir of directories untouched since then. `pruneUnchangedDirs` opts
 * into that pruning — without it, `since` keeps its old file-level meaning.
 * Either way the scan unions discovery with the adapter_state known paths
 * and stats those unconditionally: appends never bump dir mtime, so pruning
 * alone would miss them.
 */
export interface ScanIncremental {
  readonly since?: Date;
  readonly pruneUnchangedDirs?: boolean;
}

/** Tick-overlap margin folded into the high-water mark (clock granularity). */
export const SCAN_SINCE_SKEW_MS = 60_000;

/**
 * parseSession returns null only for a source with nothing to classify; an I/O
 * error throws. A throw leaves the source unrecorded so the next tick retries
 * it, and must not stop the scan of the other sources.
 */
async function parseOrLog(
  adapter: TranscriptAdapter,
  source: string,
  log: (msg: string) => void,
): Promise<{ chunk: SessionChunk | null } | null> {
  try {
    return { chunk: await adapter.parseSession(source) };
  } catch (e) {
    log(`[scan] ${adapter.name} could not read ${source}, will retry: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Adapter-provided stat for non-file sources, else the file's; null when unreadable. */
function statSource(adapter: TranscriptAdapter, source: string): SourceStat | null {
  if (adapter.stat) return adapter.stat(source);
  try {
    return statSync(source);
  } catch {
    return null;
  }
}

/**
 * Stat failures from an adapter (a busy DB) skip that source for this tick; the
 * scan continues. Collected so the tick logs once per adapter, not per source.
 */
class StatFailures {
  private count = 0;
  private first = "";

  stat(adapter: TranscriptAdapter, source: string): SourceStat | null | undefined {
    try {
      return statSource(adapter, source);
    } catch (e) {
      if (this.count++ === 0) this.first = e instanceof Error ? e.message : String(e);
      return undefined;
    }
  }

  /**
   * Records a whole-batch stat failure (the T3358 statMany path): every
   * skipped source counts, and the first error is kept for the end-of-tick
   * report — a busy-DB or pool hiccup must not skip silently.
   */
  recordBatchFailure(skipped: number, error: unknown): void {
    if (skipped <= 0) return;
    if (this.count === 0) this.first = error instanceof Error ? error.message : String(error);
    this.count += skipped;
  }

  report(adapter: TranscriptAdapter, log: (msg: string) => void): void {
    if (this.count > 0) {
      log(`[scan] ${adapter.name} could not stat ${this.count} source(s), skipped this tick: ${this.first}`);
    }
  }
}

/**
 * T3331: stat one candidate. Adapter-provided stat stays synchronous (live
 * DB reads) and keeps the counted skip-on-throw behavior; files go through
 * async stat so a 50k-file sweep is I/O-bound wall time, never a sync loop
 * slice. A file that vanished mid-scan reads as null and is skipped, as the
 * old statSync path did.
 */
const permanentFailures = new WeakMap<Set<string>, Map<string, number>>();
const permanentErrnos = new Set(["EACCES", "EPERM", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);

async function statOne(
  adapter: TranscriptAdapter,
  failures: StatFailures,
  path: string,
  pending: Set<string> | undefined,
  log: (msg: string) => void,
): Promise<SourceStat | null | undefined> {
  const counts = pending ? permanentFailures.get(pending) ?? new Map<string, number>() : undefined;
  if (pending && counts) permanentFailures.set(pending, counts);
  if (adapter.stat) return failures.stat(adapter, path);
  try {
    const stat = await fsPromises.stat(path);
    counts?.delete(path);
    return stat;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code && permanentErrnos.has(code) && counts) {
      const count = (counts.get(path) ?? 0) + 1;
      if (count >= 3) {
        counts.delete(path);
        log(`[scan] ${adapter.name} dropping ${path}: ${code}`);
        return null;
      }
      counts.set(path, count);
    } else counts?.delete(path);
    return code === "ENOENT" ? null : undefined;
  }
}

/** Files statted per event-loop turn batch (T3331). 32 in flight keeps a
 *  50k-file sweep to one wall-clock pass of concurrent I/O while every
 *  batch boundary hands the loop back. */
export const STAT_CONCURRENCY = 32;

async function statCandidates(
  adapter: TranscriptAdapter,
  failures: StatFailures,
  candidates: ReadonlyArray<string>,
  pending: Set<string> | undefined,
  log: (msg: string) => void,
): Promise<Map<string, SourceStat | null>> {
  // T3358: adapters with a batched statMany do one off-loop round-trip for
  // the whole candidate set; a throw skips every candidate this tick (they
  // are retried on the next tick, like a busy-DB skip).
  if (adapter.statMany) {
    let stats: ReadonlyMap<string, SourceStat | null>;
    let failed = new Set<string>();
    try {
      stats = await adapter.statMany(candidates);
    } catch (e) {
      if (e instanceof StatManyPartialFailure) {
        // Only the failed chunk skips (retried next tick); the good chunks'
        // stats stay in play, and the tick log names the failed count.
        failures.recordBatchFailure(e.failedSources.length, e);
        stats = e.partial;
        failed = new Set(e.failedSources);
      } else {
        failures.recordBatchFailure(candidates.length, e);
        return new Map();
      }
    }
    const out = new Map<string, SourceStat | null>();
    for (const p of candidates) {
      const st = stats.get(p);
      if (!failed.has(p)) out.set(p, st ?? null);
    }
    return out;
  }
  const out = new Map<string, SourceStat | null>();
  for (let i = 0; i < candidates.length; i += STAT_CONCURRENCY) {
    const slice = candidates.slice(i, i + STAT_CONCURRENCY);
    const stats = await Promise.all(slice.map((p) => statOne(adapter, failures, p, pending, log)));
    for (let j = 0; j < slice.length; j++) {
      const st = stats[j];
      if (st !== undefined) out.set(slice[j]!, st);
    }
  }
  return out;
}

/** Discovery plus the known-path union, in scan order: discovered paths in
 *  adapter order, then known-but-undiscovered paths sorted. The union only
 *  adds paths when the caller passed an incremental hint; a full scan keeps
 *  exactly the old candidate set. */
export function scanCandidates(
  discovered: ReadonlyArray<string>,
  knownPaths: Iterable<string>,
  incremental: ScanIncremental | undefined,
): string[] {
  if (!incremental) return [...discovered];
  const seen = new Set(discovered);
  const extra = [...new Set(knownPaths)].filter((p) => !seen.has(p)).sort();
  return [...discovered, ...extra];
}

function discoverOptions(incremental: ScanIncremental | undefined): DiscoverOptions | undefined {
  if (!incremental) return undefined;
  return {
    ...(incremental.since ? { since: incremental.since } : {}),
    ...(incremental.pruneUnchangedDirs ? { pruneUnchangedDirs: true as const } : {}),
  };
}

interface AdapterStateRow {
  source_path: string;
  file_size: number | null;
  session_id: string | null;
  failure_count: number;
}

/** Sources examined between event-loop yields (T1757). Everything between two
 *  of these positions in the scan loop is synchronous for an unchanged file —
 *  `statSync`, a Map lookup, sometimes one `UPDATE` — so the loop over a whole
 *  adapter's discovery list was one slice: `scheduler-tick took 166164ms (sync
 *  slice 5750.8ms)` on the live corpus. 100 is a few milliseconds of stat even on
 *  a loaded volume, and the yield costs nothing next to the `parseSession` and
 *  classify calls the loop already awaits for the files that are new. */
export const SCAN_BATCH_SOURCES = 100;

/** How the scan loop hands the loop back (T1757). All optional; production uses
 *  the defaults, tests count the hand-offs through `yieldFn`. */
export interface ScanPacing {
  readonly yieldEverySources?: number;
  readonly yieldFn?: () => Promise<void>;
  /** Loop-monitor sink/threshold for `[loop] sync scan:..` lines. */
  readonly loopLogger?: (msg: string) => void;
  readonly loopThresholdMs?: number;
}

const DEFAULT_SCAN_PACING: ScanPacing = {};

/** Yield position for scan iteration `i`: `false` for the first `batch` sources
 *  and after the last one is handled implicitly (the loop ends). Checked at the
 * *top* of each iteration rather than at its end so no `continue` in the body can
 *  skip a hand-off. */
function shouldYield(i: number, batch: number): boolean {
  return i > 0 && i % batch === 0;
}

export async function scanOnce(
  adapter: TranscriptAdapter,
  idleMinutes: number,
  db: Database.Database,
  now: number = Date.now(),
  log: (msg: string) => void = console.error,
  pacing: ScanPacing = DEFAULT_SCAN_PACING,
  incremental?: ScanIncremental,
  // T3363: persistent read pool for the adapter_state SELECT when the caller
  // has one (the scheduler passes its store's pool). Absent, the read falls
  // back to a one-shot worker (file-backed) or inline (`:memory:`) exactly
  // as before — same SQL, same rows either way.
  pool?: SqliteReadPool,
  writer?: SqliteWriteWorker,
  pending?: Set<string>,
): Promise<ReadonlyArray<ScanResult>> {
  const idleMs = idleMinutes * 60 * 1000;
  const yieldFn = pacing.yieldFn ?? yieldToEventLoop;
  const batch = Math.max(1, pacing.yieldEverySources ?? SCAN_BATCH_SOURCES);
  // T3358: the adapter_state read at the top of every tick runs on a
  // read-only worker (no `scan adapter_state:..` sync slice on the loop).
  // Same rows; `:memory:` runs inline. loopLogger/loopThresholdMs pacing
  // fields are accepted but no longer emit (documented in ScanPacing).
  void pacing.loopLogger;
  void pacing.loopThresholdMs;
  const stateSql =
    "SELECT source_path, file_size, session_id, COALESCE(failure_count, 0) AS failure_count FROM adapter_state WHERE adapter_name = ?";
  const stateLabel = `scan adapter_state:${adapter.name} worker`;
  const stateRows = pool
    ? await pool.query<AdapterStateRow>(stateSql, [adapter.name], { label: stateLabel })
    : await queryDbReadonly<AdapterStateRow>(db, stateSql, [adapter.name], { label: stateLabel });
  const byPath = new Map<string, AdapterStateRow>(stateRows.map((r) => [r.source_path, r]));

  const out: ScanResult[] = [];
  const opts = discoverOptions(incremental);
  const files = opts === undefined ? await adapter.discover() : await adapter.discover(opts);
  // T3331: with a hint, union discovery with known paths (pruned dirs cannot
  // hide new files, but appends to known files never bump dir mtime, so those
  // are statted unconditionally). Without a hint the candidate set is exactly
  // the old one.
  const candidates = scanCandidates(files, [...byPath.keys(), ...(pending ?? [])], incremental);
  const statFailures = new StatFailures();
  // T3331: stat everything up front with bounded concurrency. File stat is
  // async I/O now, so this phase never holds the loop; the process loop
  // below keeps its yield positions.
  const stats = await statCandidates(adapter, statFailures, candidates, pending, log);

  for (let i = 0; i < candidates.length; i++) {
    if (shouldYield(i, batch)) await yieldFn();
    const path = candidates[i]!;
    const st = stats.get(path);
    if (!st) {
      if (st === null) pending?.delete(path);
      else if (!byPath.has(path)) rememberPending(pending, path);
      continue;
    }
    if (!byPath.has(path)) rememberPending(pending, path);
    const age = now - st.mtimeMs;
    if (age < idleMs) continue;

    const prior = byPath.get(path);
    if (prior) {
      const sizeUnchanged = (prior.file_size ?? 0) === st.size;
      if (sizeUnchanged) {
        pending?.delete(path);
        // File hasn't grown — skip whether clean or failed. Failures only
        // retry when the transcript file receives new content.
        continue;
      }
      // File grew: reset failure_count so resume gets a clean slate.
      if (prior.failure_count >= MAX_CLASSIFY_FAILURES) {
        if (writer) await writer.call<void>("adapterState", "resetFailures", [adapter.name, path]);
        else db.prepare("UPDATE adapter_state SET failure_count = 0 WHERE adapter_name = ? AND source_path = ?").run(adapter.name, path);
      }
    }

    const readStart = performance.now();
    const parsed = await parseOrLog(adapter, path, log);
    const readMs = performance.now() - readStart;
    if (!parsed) continue;
    const chunk = parsed.chunk;
    if (!chunk) {
      if (writer) await writer.call<void>("adapterState", "recordSkipped", [adapter.name, path, st.size]);
      else recordSkipped(db, adapter.name, path, st.size);
      pending?.delete(path);
      recordIngestProgress();
      continue;
    }
    const supersedes =
      prior?.session_id && prior.session_id !== chunk.id ? prior.session_id : null;
    out.push({ chunk, supersedes, fileSize: st.size, readMs, resumed: prior !== undefined });
  }
  statFailures.report(adapter, log);
  return out;
}

export function recordClassified(
  db: Database.Database,
  adapterName: string,
  sourcePath: string,
  sessionId: string,
  fileSize: number,
  timing?: SyncSliceTimingOptions,
): void {
  timeSyncSlice("ingest", "classify-persist", () => {
    db.prepare(
      `INSERT INTO adapter_state
         (adapter_name, source_path, last_offset, file_size, session_id, failure_count, last_processed_at)
       VALUES (?, ?, ?, ?, ?, 0, datetime('now'))
       ON CONFLICT(adapter_name, source_path) DO UPDATE SET
         last_offset = excluded.last_offset,
         file_size = excluded.file_size,
         session_id = excluded.session_id,
         failure_count = 0,
         last_processed_at = excluded.last_processed_at`,
    ).run(adapterName, sourcePath, fileSize, fileSize, sessionId);
  }, { ...timing, thresholdMs: timing?.thresholdMs ?? INGEST_SEGMENT_THRESHOLD_MS });
}

export function recordFailed(
  db: Database.Database,
  adapterName: string,
  sourcePath: string,
  fileSize: number,
  timing?: SyncSliceTimingOptions,
): void {
  timeSyncSlice("ingest", "classify-persist", () => {
    db.prepare(
      `INSERT INTO adapter_state
         (adapter_name, source_path, last_offset, file_size, session_id, failure_count, last_processed_at)
       VALUES (?, ?, ?, ?, NULL, 1, datetime('now'))
       ON CONFLICT(adapter_name, source_path) DO UPDATE SET
         file_size = excluded.file_size,
         failure_count = failure_count + 1,
         last_processed_at = excluded.last_processed_at`,
    ).run(adapterName, sourcePath, fileSize, fileSize);
  }, { ...timing, thresholdMs: timing?.thresholdMs ?? INGEST_SEGMENT_THRESHOLD_MS });
}

export async function scanOncePg(
  adapter: TranscriptAdapter,
  idleMinutes: number,
  pool: Pool,
  now: number = Date.now(),
  log: (msg: string) => void = console.error,
  pacing: ScanPacing = DEFAULT_SCAN_PACING,
  incremental?: ScanIncremental,
  pending?: Set<string>,
): Promise<ScanResult[]> {
  const idleMs = idleMinutes * 60 * 1000;
  const stateRows = await pool.query<{
    source_path: string;
    file_size: string | null;
    session_id: string | null;
    failure_count: number;
  }>(
    `SELECT source_path, file_size, session_id, COALESCE(failure_count, 0) AS failure_count
     FROM adapter_state WHERE adapter_name = $1`,
    [adapter.name],
  );
  // pg returns BIGINT (file_size) as a string; coerce to number so the
  // unchanged-size check compares against statSync's numeric size.
  const stateMap = new Map(
    stateRows.rows.map((r) => [
      r.source_path,
      {
        fileSize: r.file_size === null ? null : Number(r.file_size),
        sessionId: r.session_id,
        failureCount: r.failure_count,
      },
    ]),
  );

  const pgOpts = discoverOptions(incremental);
  const discovered = pgOpts === undefined ? await adapter.discover() : await adapter.discover(pgOpts);
  // T3331: same union as the SQLite path — see scanOnce.
  const paths = scanCandidates(discovered, [...stateMap.keys(), ...(pending ?? [])], incremental);
  const results: ScanResult[] = [];
  const statFailures = new StatFailures();
  const yieldFn = pacing.yieldFn ?? yieldToEventLoop;
  const batch = Math.max(1, pacing.yieldEverySources ?? SCAN_BATCH_SOURCES);
  const pgStats = await statCandidates(adapter, statFailures, paths, pending, log);

  for (let i = 0; i < paths.length; i++) {
    if (shouldYield(i, batch)) await yieldFn();
    // Bug 1 fix: mtime gate — skip files still being written
    const sourcePath = paths[i]!;
    const st = pgStats.get(sourcePath);
    if (!st) {
      if (st === null) pending?.delete(sourcePath);
      else if (!stateMap.has(sourcePath)) rememberPending(pending, sourcePath);
      continue;
    }
    if (!stateMap.has(sourcePath)) rememberPending(pending, sourcePath);
    if (now - st.mtimeMs < idleMs) continue;

    const state = stateMap.get(sourcePath);

    // Bug 2 fix: skip unchanged files for ALL paths, not just failure-ceiling paths
    if (state?.fileSize !== undefined && state.fileSize !== null) {
      if (st.size === state.fileSize) { pending?.delete(sourcePath); continue; }
    }

    if (state && state.failureCount >= MAX_CLASSIFY_FAILURES) {
      // File has grown (we didn't continue above), reset failure count
      await pool.query(
        "UPDATE adapter_state SET failure_count = 0 WHERE adapter_name = $1 AND source_path = $2",
        [adapter.name, sourcePath],
      );
    }

    const readStart = performance.now();
    const parsed = await parseOrLog(adapter, sourcePath, log);
    const readMs = performance.now() - readStart;
    if (!parsed) continue;
    const chunk = parsed.chunk;
    if (!chunk) {
      await recordSkippedPg(pool, adapter.name, sourcePath, st.size);
      pending?.delete(sourcePath);
      recordIngestProgress();
      continue;
    }

    const supersedes =
      state?.sessionId && state.sessionId !== chunk.id ? state.sessionId : null;
    results.push({ chunk, supersedes, fileSize: st.size, readMs, resumed: state !== undefined });
  }

  statFailures.report(adapter, log);
  return results;
}

export async function recordClassifiedPg(
  pool: Pool,
  adapterName: string,
  sourcePath: string,
  sessionId: string,
  fileSize: number,
): Promise<void> {
  await pool.query(
    `INSERT INTO adapter_state (adapter_name, source_path, last_offset, file_size, session_id, failure_count, last_processed_at)
     VALUES ($1, $2, 0, $3, $4, 0, NOW())
     ON CONFLICT (adapter_name, source_path) DO UPDATE SET
       file_size = EXCLUDED.file_size,
       session_id = EXCLUDED.session_id,
       failure_count = 0,
       last_processed_at = NOW()`,
    [adapterName, sourcePath, fileSize, sessionId],
  );
}

/** Marks a source seen at this size without a session (low-confidence or empty): skipped until it grows. */
export function recordSkipped(
  db: Database.Database,
  adapterName: string,
  sourcePath: string,
  fileSize: number,
  timing?: SyncSliceTimingOptions,
): void {
  timeSyncSlice("ingest", "classify-persist", () => {
    db.prepare(
      `INSERT INTO adapter_state
         (adapter_name, source_path, last_offset, file_size, session_id, failure_count, last_processed_at)
       VALUES (?, ?, ?, ?, NULL, 0, datetime('now'))
       ON CONFLICT(adapter_name, source_path) DO UPDATE SET
         last_offset = excluded.last_offset,
         file_size = excluded.file_size,
         failure_count = 0,
         last_processed_at = excluded.last_processed_at`,
    ).run(adapterName, sourcePath, fileSize, fileSize);
  }, { ...timing, thresholdMs: timing?.thresholdMs ?? INGEST_SEGMENT_THRESHOLD_MS });
}

export async function recordSkippedPg(
  pool: Pool,
  adapterName: string,
  sourcePath: string,
  fileSize: number,
): Promise<void> {
  await pool.query(
    `INSERT INTO adapter_state (adapter_name, source_path, last_offset, file_size, session_id, failure_count, last_processed_at)
     VALUES ($1, $2, 0, $3, NULL, 0, NOW())
     ON CONFLICT (adapter_name, source_path) DO UPDATE SET
       file_size = EXCLUDED.file_size,
       failure_count = 0,
       last_processed_at = NOW()`,
    [adapterName, sourcePath, fileSize],
  );
}

export async function recordFailedPg(
  pool: Pool,
  adapterName: string,
  sourcePath: string,
  fileSize: number | null,
): Promise<number> {
  const res = await pool.query<{ failure_count: number }>(
    `INSERT INTO adapter_state (adapter_name, source_path, last_offset, failure_count, file_size)
     VALUES ($1, $2, 0, 1, $3)
     ON CONFLICT (adapter_name, source_path) DO UPDATE SET
       failure_count = adapter_state.failure_count + 1,
       file_size = $3,
       last_processed_at = NOW()
     RETURNING failure_count`,
    [adapterName, sourcePath, fileSize],
  );
  return res.rows[0]?.failure_count ?? 1;
}
