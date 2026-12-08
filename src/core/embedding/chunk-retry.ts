/**
 * Session-chunk embedding retry sweep. A chunk whose embed failed at ingest is
 * recorded in chunk_embed_pending; each tick retries those whose backoff
 * elapsed, a few at a time, under the shared embed in-flight cap (a saturated
 * cap stops the batch and counts as shed, not as a failure). After
 * MAX_CHUNK_EMBED_ATTEMPTS failures a chunk is no longer retried but stays in
 * the table, and `nlm doctor` reports it.
 *
 * The sweep stops there by design: an embedder outage longer than the backoff
 * window exhausts chunks, and only an operator who knows the lane is healthy
 * again should spend a second attempt budget on them. `requeueExhaustedChunks`
 * is that explicit step — it requeues capped rows and leaves the embedding to
 * the daemon sweep, so no second embedder ever races the daemon's.
 */

import type Database from "better-sqlite3";
import type { Pool } from "pg";
import type { LLMClient } from "@ports/llm-client.js";
import { tryAcquire, release } from "@core/health/embed-inflight.js";
import { normalizeDbTimestamp, type PendingBacklogAge } from "@core/facts/embed-missing.js";
import { chunkOutageBreaker, isOutageEmbedError, type ChunkOutageBreaker } from "./chunk-outage.js";

export const MAX_CHUNK_EMBED_ATTEMPTS = 5;

export interface ChunkRef {
  readonly sessionId: string;
  readonly chunkIdx: number;
}

export interface StuckChunk extends ChunkRef {
  readonly attempts: number;
  readonly lastError: string | null;
}

/**
 * Storage side of the operator requeue, implemented by the SQLite and Postgres
 * session stores alongside `ChunkRetryStore`.
 */
export interface ChunkRequeueStore {
  /**
   * Capped rows still waiting for a vector, oldest-capped first, at most
   * `limit`. A row whose chunk was mapped since (healthy vector) is not a
   * candidate, so a requeue can never rewrite a good vector.
   */
  listExhaustedChunkEmbeds(tenantId: string, limit: number, sessionId?: string): ReadonlyArray<StuckChunk> | Promise<ReadonlyArray<StuckChunk>>;
  /**
   * Hand `limit` of those rows back their attempt budget and make them due now,
   * in one statement. Returns how many rows it actually requeued. Rows already
   * requeued (attempts < cap) do not match, so a repeated apply is a no-op for
   * them.
   */
  requeueExhaustedChunkEmbeds(tenantId: string, limit: number, now: Date, sessionId?: string): number | Promise<number>;
}

/** Storage side of the sweep, implemented by the SQLite and Postgres session stores. */
export interface ChunkRetryStore {
  listChunksDueForEmbedding(limit: number, now?: Date): ReadonlyArray<ChunkRef> | Promise<ReadonlyArray<ChunkRef>>;
  chunkText(sessionId: string, chunkIdx: number): string | null | Promise<string | null>;
  /** Writes only while the chunk is still pending with `ifTextIs`; false when the write was dropped. */
  insertChunkEmbedding(sessionId: string, chunkIdx: number, vector: Float32Array, ifTextIs: string): boolean | Promise<boolean>;
  markChunkEmbedPending(sessionId: string, chunkIdx: number, error: string, now?: Date): void | Promise<void>;
  /**
   * T3333: push `next_attempt_at` out WITHOUT spending an attempt — the
   * provider never answered (5xx/refused/timeout), so the chunk is not at
   * fault. Optional so older fakes keep compiling; the sweep falls back to
   * leaving the row untouched when it is absent.
   */
  deferChunkEmbedPending?(sessionId: string, chunkIdx: number, error: string, now?: Date): void | Promise<void>;
  clearChunkEmbedPending(sessionId: string, chunkIdx: number): void | Promise<void>;
}

export interface ChunkSweepReport {
  readonly attempted: number;
  readonly repaired: number;
  readonly failed: number;
  readonly shed: boolean;
  /** T3333: due chunks deferred untouched because the provider is down. */
  readonly deferred?: number | undefined;
  /** T3333: true when the sweep stopped early (or never started) on outage. */
  readonly outageOpen?: boolean | undefined;
}

/**
 * T3401 follow-up: with insertSession on a second write connection, a sweep
 * write can collide with a large insert txn and fail fast with SQLITE_BUSY
 * (better-sqlite3 reports `database is locked`). That is pure contention —
 * nothing is wrong with the chunk or the provider — so the sweep defers it
 * instead of counting a failure. Deliberately SQLite-specific: the Postgres
 * store has no second connection, and its write errors must keep failing.
 */
export function isWriteContentionError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "SQLITE_BUSY") return true;
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("database is locked") || message.includes("SQLITE_BUSY");
}

export interface ChunkSweepOptions {
  readonly store: ChunkRetryStore;
  readonly embedder: LLMClient;
  readonly batchSize?: number;
  readonly now?: () => Date;
  /** T3333 outage breaker; defaults to the process-wide chunkOutageBreaker. */
  readonly breaker?: ChunkOutageBreaker;
  /** Consecutive outage failures that stop the batch early. Default 3. */
  readonly outageStopAfter?: number;
}

export async function sweepChunkEmbeddings(opts: ChunkSweepOptions): Promise<ChunkSweepReport> {
  const now = opts.now ?? (() => new Date());
  const breaker = opts.breaker ?? chunkOutageBreaker();
  const outageStopAfter = opts.outageStopAfter ?? 3;
  const due = await opts.store.listChunksDueForEmbedding(opts.batchSize ?? 10, now());
  // A dead lane answers at once: do not even list work as attempted.
  if (due.length > 0 && !breaker.allow()) {
    return { attempted: 0, repaired: 0, failed: 0, shed: false, deferred: due.length, outageOpen: true };
  }
  let attempted = 0;
  let repaired = 0;
  let failed = 0;
  let deferred = 0;
  let shed = false;
  let outageStreak = 0;
  /**
   * Run a persistence write (mark/defer) that a real chunk failure already
   * paid for. If the write itself collides with the insert worker, the
   * UPSERT never applied, so the attempt is unspent: count a deferral and
   * leave the row for the next pass instead of aborting the batch.
   */
  const persistWithoutBurning = async (write: () => void | Promise<void>): Promise<void> => {
    try {
      await write();
    } catch (persistErr) {
      if (!isWriteContentionError(persistErr)) throw persistErr;
      deferred += 1;
    }
  };
  try {
    for (const { sessionId, chunkIdx } of due) {
      const text = await opts.store.chunkText(sessionId, chunkIdx);
      if (text === null) {
        // The session was rewritten shorter; there is no such chunk to embed.
        try {
          await opts.store.clearChunkEmbedPending(sessionId, chunkIdx);
        } catch (err) {
          // Write contention with the insert worker: the row stays pending
          // and the next pass re-reads it. Never aborts the batch.
          if (!isWriteContentionError(err)) throw err;
          deferred += 1;
        }
        continue;
      }
      if (!tryAcquire()) {
        shed = true;
        break;
      }
      attempted += 1;
      try {
        const { vector } = await opts.embedder.embed(text, "document");
        // A dropped write means a re-ingest replaced the chunk meanwhile: not a repair, not a failure.
        if (await opts.store.insertChunkEmbedding(sessionId, chunkIdx, vector, text)) repaired += 1;
        outageStreak = 0;
        breaker.success();
      } catch (err) {
        if (isWriteContentionError(err)) {
          // T3401: the insert worker holds the write lock. Nothing is wrong
          // with the chunk or the provider — the row is untouched and still
          // due, so the next pass retries it with no attempt spent. The
          // outage streak and breaker are untouched: contention says nothing
          // about provider health.
          deferred += 1;
          continue;
        }
        const msg = String(err);
        const at = now();
        if (isOutageEmbedError(err)) {
          // Outage: the provider never answered, so the chunk is not at fault.
          // Defer without spending an attempt; the breaker counts the storm.
          breaker.failure(msg);
          failed += 1;
          deferred += 1;
          if (opts.store.deferChunkEmbedPending) {
            await persistWithoutBurning(() => opts.store.deferChunkEmbedPending!(sessionId, chunkIdx, msg, at));
          }
          outageStreak += 1;
          if (outageStreak >= outageStopAfter) {
            // Storm confirmed: leave the rest of this batch untouched for the
            // next tick's probe instead of burning their budgets now.
            deferred += due.length - attempted;
            break;
          }
        } else {
          // The provider answered (400/401/empty reply): chunk-specific, spend.
          failed += 1;
          outageStreak = 0;
          breaker.success();
          await persistWithoutBurning(() => opts.store.markChunkEmbedPending(sessionId, chunkIdx, msg, at));
        }
      } finally {
        release();
      }
    }
  } finally {
    // Release a consumed half-open probe on every exit path — shed, an
    // empty/gone batch, or a store throw before any outcome was reported.
    // cancelProbe is a no-op once success()/failure() resolved the probe,
    // so paths that reported an outcome are unaffected.
    breaker.cancelProbe();
  }
  return { attempted, repaired, failed, shed, deferred, outageOpen: deferred > 0 && repaired === 0 ? breaker.snapshot().state !== "closed" : undefined };
}

const STUCK_SQL = `
  SELECT session_id, chunk_idx, attempts, last_error
  FROM chunk_embed_pending
  WHERE attempts >= ${MAX_CHUNK_EMBED_ATTEMPTS}
  ORDER BY session_id, chunk_idx
`;

interface StuckRow { session_id: string; chunk_idx: number; attempts: number; last_error: string | null }

const toStuck = (r: StuckRow): StuckChunk => ({
  sessionId: r.session_id,
  chunkIdx: r.chunk_idx,
  attempts: r.attempts,
  lastError: r.last_error,
});

export function stuckChunksOnSqlite(db: Database.Database): StuckChunk[] {
  return db.prepare<[], StuckRow>(STUCK_SQL).all().map(toStuck);
}

/**
 * Pending chunk-embedding backlog age for the embedding-backlog alert (T1769).
 *
 * Age source is `chunk_embed_pending.created_at` — the durable enqueue time
 * of the first failed embed for that chunk (migration 053 / pg 049;
 * writers pass it explicitly on first insert and ON CONFLICT preserves it).
 * Chunk vectors are attempted inline right after the session insert, so a
 * pending row's age is how long the chunk has gone without a vector *since
 * the embedder first failed on it*. `next_attempt_at` is retry scheduling
 * (now + backoff), never queue age, and must not be read as one.
 *
 * Legacy rows (queued before the migration) carry NULL and read as unknown:
 * `pending > 0` with `oldestAt: null` skips the transition without touching
 * state — never as idle, never as new. Unrecorded drops (a crash between the
 * session commit and the inline embed, before the retry row is recorded) have
 * no row at all: the sweep only selects due rows FROM chunk_embed_pending, so
 * it cannot repair them — they wait for explicit reconciliation/backfill, and
 * only the age is unknown here.
 *
 * Both queries touch only the (small) pending table — bounded by the failure
 * count, never by the corpus — so the 5-minute alert cadence adds no
 * main-loop scan.
 */
const STILL_UNMAPPED_SQLITE =
  "NOT EXISTS (SELECT 1 FROM session_chunk_map m WHERE m.session_id = p.session_id AND m.chunk_idx = p.chunk_idx)";

export function oldestChunkEmbedPending(db: Database.Database): PendingBacklogAge {
  const row = db
    .prepare<[], { n: number; oldest: string | null }>(
      `SELECT COUNT(*) AS n, MIN(p.created_at) AS oldest
       FROM chunk_embed_pending p WHERE ${STILL_UNMAPPED_SQLITE}`,
    )
    .get();
  return { pending: row?.n ?? 0, oldestAt: normalizeDbTimestamp(row?.oldest ?? null) };
}

/** Postgres counterpart: async, so the aggregate never blocks the loop. */
export async function oldestChunkEmbedPendingOnPg(pool: Pool): Promise<PendingBacklogAge> {
  const res = await pool.query<{ n: string; oldest: string | Date | null }>(
    `SELECT COUNT(*) AS n, MIN(p.created_at) AS oldest
     FROM chunk_embed_pending p
     WHERE NOT EXISTS (SELECT 1 FROM session_chunk_map m
                       WHERE m.session_id = p.session_id AND m.chunk_idx = p.chunk_idx)`,
  );
  const row = res.rows[0];
  return { pending: Number(row?.n ?? 0), oldestAt: normalizeDbTimestamp(row?.oldest ?? null) };
}

export async function stuckChunksOnPg(pool: Pool): Promise<StuckChunk[]> {
  return (await pool.query<StuckRow>(STUCK_SQL)).rows.map(toStuck);
}

/** Chunks per requeue run. An operator raising it is asking for a broader pass. */
export const CHUNK_REQUEUE_DEFAULT_LIMIT = 50;

export interface ChunkRequeueOptions {
  readonly store: ChunkRequeueStore;
  readonly tenantId: string;
  /** False only on an explicit `--apply`; a dry run writes nothing. */
  readonly dryRun?: boolean;
  readonly limit?: number;
  /** Restrict the run to one session (a copy-of-a-backup verification run). */
  readonly sessionId?: string;
  readonly now?: () => Date;
}

export interface ChunkRequeueReport {
  readonly dryRun: boolean;
  readonly tenantId: string;
  readonly limit: number;
  /** Capped rows the run found, at most `limit` — so `candidates === limit` means more may remain. */
  readonly candidates: number;
  /** Rows whose attempt budget was reset. Embedding itself is the daemon sweep's job, so this run repairs nothing. */
  readonly queued: number;
  readonly chunks: ReadonlyArray<StuckChunk>;
}

/**
 * Give chunks stranded at the attempt cap a fresh attempt budget so the
 * daemon's sweep re-embeds them. Nothing is embedded here, no vector is
 * written or deleted, and the row set is bounded, tenant-scoped and optional
 * per-session. Run it again after a lane comes back for the rows that failed
 * again; rows the sweep has since embedded are no longer candidates.
 */
export async function requeueExhaustedChunks(opts: ChunkRequeueOptions): Promise<ChunkRequeueReport> {
  const limit = opts.limit ?? CHUNK_REQUEUE_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`requeueExhaustedChunks: limit must be a positive integer, got ${limit}`);
  const dryRun = opts.dryRun ?? true;
  const now = opts.now ?? (() => new Date());
  const chunks = await opts.store.listExhaustedChunkEmbeds(opts.tenantId, limit, opts.sessionId);
  const queued = dryRun || chunks.length === 0
    ? 0
    : await opts.store.requeueExhaustedChunkEmbeds(opts.tenantId, limit, now(), opts.sessionId);
  return { dryRun, tenantId: opts.tenantId, limit, candidates: chunks.length, queued, chunks };
}
