/**
 * Missing-fact-embedding measurement shared by the sweep, /api/health and
 * `nlm doctor` (I8). "Missing" means a recall-eligible fact with no vector.
 * Reads the vec0 shadow rowids table, which needs no sqlite-vec extension.
 */

import type Database from "better-sqlite3";
import type { Pool } from "pg";
import { timeSyncSlice } from "@core/scheduler/loop-monitor.js";
import { yieldToEventLoop } from "@core/util/yield-loop.js";

/** Alarm above this share of active facts (E1 acceptance: under 0.5%). */
export const MISSING_SHARE_ALARM = 0.005;

export interface FactEmbedStats {
  readonly active: number;
  readonly missing: number;
  readonly pending: number;
  readonly missingShare: number;
}

const ACTIVE = "f.superseded_by IS NULL AND f.retired_at IS NULL";
const MISSING = `${ACTIVE} AND f.id NOT IN (SELECT id FROM fact_embeddings_rowids)`;

/** Facts per event-loop yield while counting (T1757). Every count below is a
 *  full scan of `facts` — measured 53-86 ms per statement against the live
 *  86,308-fact corpus, which is the `[loop] fact-embed-sweep took 2347ms (sync
 *  slice 605ms)` line, every 2 minutes. 5,000 rows of the same predicate is a
 *  slice of a few ms, and one `setImmediate` per window is nothing next to the
 *  embed round-trips the sweep already awaits. */
export const FACT_COUNT_BATCH_ROWS = 5_000;

export interface FactEmbedStatsPacing {
  /** Rows per window. Default `FACT_COUNT_BATCH_ROWS`. */
  readonly yieldEveryRows?: number;
  /** Yield injection point, so a test can count the hand-offs. */
  readonly yieldFn?: () => Promise<void>;
  /** Loop-monitor sink/threshold for the `[loop] sync fact-embed-sweep:..` line. */
  readonly loopLogger?: (msg: string) => void;
  readonly loopThresholdMs?: number;
}

/**
 * `computeFactEmbedStats`, one rowid window at a time.
 *
 * The three counts are the same predicates restricted to `f.rowid BETWEEN lo AND
 * hi`, and the windows partition the table, so the sums are the whole-table
 * numbers (`fact_embed_pending.fact_id` is the primary key, so the pending join is
 * 1:1 and cannot be double-counted at a window boundary). The only difference from
 * one statement is that a concurrent write landing in a window that has already
 * been counted shows up in neither — the same accepted trade-off as the chunked
 * corpus stats and re-derivation sweeps.
 *
 * The synchronous version stays for callers that run off the serving loop
 * (`nlm doctor`, the I8 integrity check) and as the oracle in the tests.
 */
export async function computeFactEmbedStatsChunked(
  db: Database.Database,
  pacing: FactEmbedStatsPacing = {},
): Promise<FactEmbedStats> {
  const batch = Math.max(1, pacing.yieldEveryRows ?? FACT_COUNT_BATCH_ROWS);
  const yieldFn = pacing.yieldFn ?? yieldToEventLoop;
  const timing = {
    ...(pacing.loopLogger ? { logger: pacing.loopLogger } : {}),
    ...(pacing.loopThresholdMs !== undefined ? { thresholdMs: pacing.loopThresholdMs } : {}),
  };
  const bounds = db
    .prepare<[], { lo: number | null; hi: number | null }>(
      "SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM facts",
    )
    .get();
  if (!bounds || bounds.lo === null || bounds.hi === null) {
    return { active: 0, missing: 0, pending: 0, missingShare: 0 };
  }
  const one = (sql: string): number => db.prepare<[], { n: number }>(sql).get()?.n ?? 0;
  let active = 0;
  let missing = 0;
  let pending = 0;
  for (let lo = bounds.lo; lo <= bounds.hi; lo += batch) {
    const hi = lo + batch - 1;
    const window = `f.rowid BETWEEN ${lo} AND ${hi}`;
    const counts = timeSyncSlice(
      "fact-embed-sweep",
      "count",
      () => ({
        active: one(`SELECT COUNT(*) AS n FROM facts f WHERE ${ACTIVE} AND ${window}`),
        missing: one(`SELECT COUNT(*) AS n FROM facts f WHERE ${MISSING} AND ${window}`),
        pending: one(
          `SELECT COUNT(*) AS n FROM fact_embed_pending p JOIN facts f ON f.id = p.fact_id WHERE ${MISSING} AND ${window}`,
        ),
      }),
      timing,
    );
    active += counts.active;
    missing += counts.missing;
    pending += counts.pending;
    if (hi < bounds.hi!) await yieldFn();
  }
  return { active, missing, pending, missingShare: active === 0 ? 0 : missing / active };
}

export function computeFactEmbedStats(db: Database.Database): FactEmbedStats {
  const one = (sql: string): number => db.prepare<[], { n: number }>(sql).get()?.n ?? 0;
  const active = one(`SELECT COUNT(*) AS n FROM facts f WHERE ${ACTIVE}`);
  const missing = one(`SELECT COUNT(*) AS n FROM facts f WHERE ${MISSING}`);
  const pending = one(
    `SELECT COUNT(*) AS n FROM fact_embed_pending p CROSS JOIN facts f ON f.id = p.fact_id WHERE ${MISSING}`,
  );
  return { active, missing, pending, missingShare: active === 0 ? 0 : missing / active };
}

/** Postgres counterpart of computeFactEmbedStats: missing means no fact_embeddings row. */
export async function computeFactEmbedStatsOnPg(pool: Pool): Promise<FactEmbedStats> {
  const res = await pool.query<{ active: string; missing: string; pending: string }>(
    `SELECT COUNT(*) AS active,
            COUNT(*) FILTER (WHERE e.fact_id IS NULL) AS missing,
            COUNT(*) FILTER (WHERE e.fact_id IS NULL AND p.fact_id IS NOT NULL) AS pending
     FROM facts f
     LEFT JOIN fact_embeddings e ON e.fact_id = f.id
     LEFT JOIN fact_embed_pending p ON p.fact_id = f.id
     WHERE ${ACTIVE}`,
  );
  const row = res.rows[0]!;
  const [active, missing, pending] = [Number(row.active), Number(row.missing), Number(row.pending)];
  return { active, missing, pending, missingShare: active === 0 ? 0 : missing / active };
}

/**
 * Pending fact-embedding backlog age for the embedding-backlog alert (T1769).
 *
 * Age source is `fact_embed_pending.created_at` — the durable entry time of
 * the first failed embed for that fact (first insert wins; ON CONFLICT
 * preserves it on both backends). It reads as queue wait: the fact row and
 * its first embed attempt happen inline at ingest, so a pending row's age is
 * how long the fact has gone without a vector *since the embedder first
 * failed on it*.
 *
 * Deliberately NOT `facts.created_at`: that column carries the source
 * session/transcript time (`extractFacts(classification, chunk.id,
 * chunk.startedAt, ...)`), so it is often historical and must never be
 * alerted on as queue age.
 *
 * Partial scope, stated plainly: this covers recorded failures (rows in
 * `fact_embed_pending`). Unrecorded drops — a crash between fact commit and
 * the inline embed, or a pre-T732 drop never recorded — have no enqueue
 * timestamp and are invisible to this sampler (the fact sweep still repairs
 * them via vector absence, since listFactsDueForEmbedding includes
 * never-recorded rows; only the age is unknown. The chunk sweep has no such
 * fallback — see oldestChunkEmbedPending).
 *
 * Shape: `{ pending, oldestAt }`. `pending: 0` is idle (nothing waiting —
 * the alert clears). `pending > 0` with `oldestAt: null` is unknown, not
 * idle (cannot happen for facts today — the column is NOT NULL on both
 * backends — but the contract distinguishes it anyway). A throw is also
 * unknown. Both unknowns skip the transition without touching state.
 * Returned timestamps are strict ISO (`…T…Z`); the SQLite
 * `datetime('now')` default has no designator and is normalized here.
 */
export interface PendingBacklogAge {
  readonly pending: number;
  readonly oldestAt: string | null;
}

/** Normalize a DB timestamp to strict ISO, or null when it carries no time. */
export function normalizeDbTimestamp(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const raw = value instanceof Date ? value.toISOString() : value;
  // SQLite `datetime('now')`: UTC, space separator, no designator.
  const bare = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(raw);
  if (bare) return `${bare[1]}T${bare[2]}Z`;
  return Number.isFinite(Date.parse(raw)) ? raw : null;
}

const STILL_MISSING_SQLITE =
  "NOT EXISTS (SELECT 1 FROM fact_embeddings_rowids r WHERE r.id = p.fact_id)";

// Recall-eligibility matches the retry sweep's due set: the JOIN is on the
// facts primary key, and the shared ACTIVE predicate excludes superseded,
// retired, and deleted facts (deleted rows additionally vanish via the FK
// cascade, and the JOIN excludes any orphan that survives it).
export function oldestFactEmbedPending(db: Database.Database): PendingBacklogAge {
  const row = db
    .prepare<[], { n: number; oldest: string | null }>(
      // CROSS JOIN pins the small pending table as the outer loop. With a plain
      // JOIN the planner scanned every fact via idx_facts_subject_current to
      // find ~23 pending rows: 76ms warm, 7.5s on the main thread under IO
      // contention (T3525).
      `SELECT COUNT(*) AS n, MIN(p.created_at) AS oldest
       FROM fact_embed_pending p CROSS JOIN facts f ON f.id = p.fact_id
       WHERE ${ACTIVE} AND ${STILL_MISSING_SQLITE}`,
    )
    .get();
  return { pending: row?.n ?? 0, oldestAt: normalizeDbTimestamp(row?.oldest ?? null) };
}

/** Postgres counterpart: async, so the aggregate never blocks the loop. */
export async function oldestFactEmbedPendingOnPg(pool: Pool): Promise<PendingBacklogAge> {
  const res = await pool.query<{ n: string; oldest: string | Date | null }>(
    `SELECT COUNT(*) AS n, MIN(p.created_at) AS oldest
     FROM fact_embed_pending p JOIN facts f ON f.id = p.fact_id
     WHERE ${ACTIVE}
       AND NOT EXISTS (SELECT 1 FROM fact_embeddings e WHERE e.fact_id = p.fact_id)`,
  );
  const row = res.rows[0];
  return { pending: Number(row?.n ?? 0), oldestAt: normalizeDbTimestamp(row?.oldest ?? null) };
}

export function missingFactEmbeddingSamples(db: Database.Database, limit = 6): string[] {
  return db
    .prepare<[number], { id: string }>(`SELECT f.id FROM facts f WHERE ${MISSING} LIMIT ?`)
    .all(limit)
    .map((r) => r.id);
}
