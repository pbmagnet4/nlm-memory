import { isMemoryDbPath } from "./one-shot-worker.js";
import { SqlitePropertyStore, type ResolvedRepositoryOrigin } from "./sqlite-property-store.js";
import { propertyAssociationsEnabled } from "@core/properties/model.js";
import { isAbsolute } from "node:path";
/**
 * SqliteSessionStore — the canonical SessionStore implementation backed by
 * better-sqlite3 with the sqlite-vec extension loaded for KNN search.
 *
 * Layering note: core/ imports this concrete class only at the composition
 * root (CLI / server bootstrap). The recall use case and every other piece
 * of core depends on the SessionStore *port*, never on this file.
 *
 * Schema parity with the Python daemon: sessions row + session_entities +
 * markers + session_embedding_chunks (vec0). Idle-status overlay (computed
 * from transcript mtime) is deferred to a later phase; A.2 returns the
 * persisted status verbatim.
 *
 * Tenancy (program spec §4, M2 plan Wave B): every method takes `tenantId`
 * as its non-optional first parameter. `sessions`, `entities`,
 * `entity_variants`, and `session_entities` are STAMP tables and every
 * SELECT/UPDATE/DELETE against them routes its WHERE fragment through
 * `tenantClause`; INSERTs stamp `tenant_id` explicitly. `markers` and
 * `session_edges` carry no `tenant_id` column (DERIVE-VIA-FK) — they are
 * reached only through an already tenant-filtered session id set, or (for
 * `recentMarkers`/`markSuperseded`'s fact cascade) via an explicit join back
 * to a tenant-filtered `sessions` row.
 */

import { bodyVersion, persistedText } from "@core/context/source-version.js";
import { readSemanticSessions } from "./sqlite-semantic-sessions.js";
import type { SqliteReadPool } from "./sqlite-read-pool.js";
import type { SqliteSemanticReader } from "./sqlite-semantic-reader.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import type {
  KeywordNeighbor,
  SearchOptions,
  SemanticNeighbor,
  SessionStore,
} from "@ports/session-store.js";
import type {
  Session,
  SessionStatus,
  SessionEdgeKind,
} from "@shared/types.js";
import { liveSessionStatus } from "./live-status.js";
import { loadActionOverlay, openQuestionId } from "@core/actions/overlay.js";
import type { ActionOverlay } from "@core/actions/overlay.js";
import type { Fact } from "@shared/types.js";
import { runMigrations } from "./migrate.js";
import { SqliteFactStore } from "./sqlite-fact-store.js";
import type { SqliteWriteWorker } from "./sqlite-write-worker.js";
import { tokenize } from "@core/recall/tokenize.js";
import { chunkSessionText } from "@core/embedding/chunk-body.js";
import { MAX_CHUNK_EMBED_ATTEMPTS, type ChunkRef, type StuckChunk } from "@core/embedding/chunk-retry.js";
import { storedBatchWinners } from "./fact-batch.js";
import type { FactJudge } from "@core/facts/write-judge.js";
import { tenantClause } from "@core/tenancy/tenant-clause.js";
import { applySqliteCacheSize } from "./sqlite-cache.js";
import {
  INGEST_SEGMENT_THRESHOLD_MS,
  timeSyncSlice,
  type SyncSliceTimingOptions,
} from "@core/scheduler/loop-monitor.js";
import { keywordSearchOffLoop } from "./sqlite-fts-offloop.js";
import { NXTLOGS_LESSON_RUNTIME } from "@core/sources/nxtlogs-inbox.js";
import { DEFAULT_TEAM_ID } from "@core/tenancy/default-team.js";
import { recordEmbedFailure } from "@core/health/embed-failure-state.js";
import { tryAcquire, release } from "@core/health/embed-inflight.js";
import { composeFactEmbedText } from "@core/facts/embed-backfill.js";

export interface SqliteSessionStoreOptions {
  readonly dbPath: string;
  readonly migrationsDir: string;
  readonly readonly?: boolean;
}

/** Full ingest payload for SqliteSessionStore.insertSession. */
export interface IngestRecord {
  readonly projectDir?: string;
  readonly id: string;
  readonly runtime: string;
  readonly runtimeSessionId: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly durationMin: number | null;
  readonly label: string;
  readonly summary: string;
  readonly body: string | null;
  readonly status: SessionStatus;
  readonly transcriptKind: string | null;
  readonly transcriptPath: string | null;
  readonly transcriptOffset: number | null;
  readonly transcriptLength: number | null;
  readonly entities: ReadonlyArray<string>;
  readonly decisions: ReadonlyArray<string>;
  readonly openQuestions: ReadonlyArray<string>;
  readonly classifier?: { readonly provider: string; readonly model: string; readonly confidence: number };
  readonly scope: string | null;
  /**
   * Subagent persona slug / "orchestrator" / runtime name, or the runtime
   * name for non-claude-code runtimes. Optional: callers with no chunk to
   * derive from (reprocess, reclassify-oversized) omit it and COALESCE in
   * the upsert preserves whatever a prior classify-time stamp wrote.
   */
  readonly agentPersona?: string | null;
  /** RUNTIME parent session id (join key against runtime_session_id). Same omit/COALESCE contract as agentPersona. */
  readonly parentSessionId?: string | null;
  /**
   * Majority model across assistant messages in the transcript (claude-code
   * jsonl only, v1), from scanTranscriptDerivables. NULL when not derivable.
   * Same omit/COALESCE contract as agentPersona.
   */
  readonly primaryModel?: string | null;
  /** Sum of input_tokens + output_tokens across assistant messages. Same omit/COALESCE contract as agentPersona. */
  readonly totalTokens?: number | null;
  /** Slug of the first Skill-tool invocation in the transcript, or null. Same omit/COALESCE contract as agentPersona. */
  readonly skill?: string | null;
}

/**
 * Supersedence target for insertSession. `kind` selects the relation:
 * `replaces` (mechanical re-ingest of a grown transcript → predecessor
 * status `replaced`) or `supersedes` (operator overturn → status
 * `superseded`). The scheduler ingest path passes `replaces`; operator
 * overturn goes through markSuperseded, not here. See
 * docs/plans/2026-06-10-supersedence-split.md.
 */
export interface Supersedes {
  readonly priorSessionId: string;
  readonly kind: SessionEdgeKind;
}

type SessionRow = {
  id: string;
  runtime: string;
  runtime_session_id: string | null;
  started_at: string;
  ended_at: string | null;
  duration_min: number | null;
  label: string;
  summary: string;
  status: "active" | "closed" | "superseded" | "replaced";
  transcript_kind: string | null;
  transcript_path: string | null;
  body: string | null;
  body_version?: string | null;
  workstream_id: string | null;
  classifier_provider?: string | null;
  classifier_model?: string | null;
  classifier_confidence?: number | null;
  scope: string | null;
  agent_persona?: string | null;
  parent_session_id?: string | null;
  primary_model?: string | null;
  total_tokens?: number | null;
  skill?: string | null;
};

type EntityRow = { session_id: string; entity_canonical: string };
type MarkerRow = { session_id: string; kind: "decision" | "open"; text: string };
type KeywordRow = { session_id: string; score: number };

/** Fold entity rows into per-session canonical lists. Shared by the inline
 *  and pooled hydration paths so the two cannot diverge. */
function groupEntityRows(rows: ReadonlyArray<EntityRow>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const list = out.get(r.session_id);
    if (list) list.push(r.entity_canonical);
    else out.set(r.session_id, [r.entity_canonical]);
  }
  return out;
}

/** Fold marker rows into per-session decision/open buckets. Shared by the
 *  inline and pooled hydration paths so the two cannot diverge. */
function groupMarkerRows(rows: ReadonlyArray<MarkerRow>): Map<string, { decisions: string[]; open: string[] }> {
  const out = new Map<string, { decisions: string[]; open: string[] }>();
  for (const r of rows) {
    let bucket = out.get(r.session_id);
    if (!bucket) {
      bucket = { decisions: [], open: [] };
      out.set(r.session_id, bucket);
    }
    if (r.kind === "decision") bucket.decisions.push(r.text);
    else bucket.open.push(r.text);
  }
  return out;
}

export interface RecentWrite {
  id: string;
  runtime: string;
  label: string;
  summary: string;
  createdAt: string;
  /** Topic canonicals associated with the session at write time. Newest writes
   *  may have empty arrays if the classifier hasn't tagged the session yet. */
  entities: string[];
}

export interface RecentMarker {
  sessionId: string;
  kind: "decision" | "open";
  text: string;
  label: string;
  createdAt: string;
}

/** Filter for the fact-backfill candidate query (backfill-facts.ts). */
export interface BackfillCandidateFilter {
  /** Only sessions with started_at strictly before this cutoff (avoid racing live ingest). */
  readonly cutoff: string;
  /** Resume marker: only sessions with id lexicographically greater than this. */
  readonly from?: string;
  /** When false, exclude sessions that already have any facts. */
  readonly reprocess: boolean;
}

/** One eligible session for fact backfill. */
export interface BackfillCandidate {
  readonly id: string;
  readonly startedAt: string;
  readonly body: string | null;
}

/**
 * Find the most recent prior session whose entity-set is identical to the new
 * session's, so a `continues` edge can link the two. "Identical" means same set
 * of distinct entity canonicals (order-insensitive). Used only when the new
 * session is not superseding/replacing anything — a continuation extends a prior
 * topic rather than overturning it. Returns null when there is no such prior
 * (no entities, or no exact-set match), which leaves the pair unlinked and thus
 * eligible to surface in the re_derivation_rate metric. Scoped to the same
 * tenant as the new session — a continuation can never cross tenants.
 */
function findContinuesPredecessor(
  db: Database.Database,
  tenantId: string,
  newId: string,
  startedAt: string,
  rawEntities: ReadonlyArray<string>,
): string | null {
  const entities = [...new Set(rawEntities.map((e) => e.trim()).filter(Boolean))];
  if (entities.length === 0) return null;
  const placeholders = entities.map(() => "?").join(",");
  // Reduce the entity index hits to exact-set candidates before fetching
  // session rows. Joining first makes common entities pay a session lookup
  // even when the candidate cannot match the full set.
  const tc = tenantClause(tenantId, "se.tenant_id");
  const row = db
    .prepare<unknown[], { id: string }>(
      `WITH matches AS MATERIALIZED (
         SELECT se.session_id, se.tenant_id
           FROM session_entities se
          WHERE ${tc.sql}
            AND se.session_id != ?
            AND se.entity_canonical IN (${placeholders})
          GROUP BY se.session_id
         HAVING COUNT(DISTINCT se.entity_canonical) = ?
            AND COUNT(DISTINCT se.entity_canonical)
              = (SELECT COUNT(*) FROM session_entities x WHERE x.session_id = se.session_id)
       )
       SELECT s.id AS id
         FROM matches m
         JOIN sessions s ON s.id = m.session_id AND s.tenant_id = m.tenant_id
        WHERE (s.started_at < ? OR (s.started_at = ? AND s.id < ?))
        ORDER BY s.started_at DESC, s.id DESC
        LIMIT 1`,
    )
    .get(tc.param, newId, ...entities, entities.length, startedAt, startedAt, newId);
  return row?.id ?? null;
}

export class SqliteSessionStore implements SessionStore {
  private readonly db: Database.Database;
  // Cached read of sessions_fts_vocab (migration 052); prepared on first use
  // so a long query pays the parse once, not once per term.
  private vocabStmt?: Database.Statement<[string], { doc: number }>;

  semanticReader?: SqliteSemanticReader;
  /** T3358 pooled read-only workers for the recall/health SQL reads. Wired by
   *  SqliteStorage.create for file-backed handles; unset keeps the one-shot
   *  worker (`:memory:`/anonymous keep the inline read). */
  readPool?: SqliteReadPool | undefined;

  /** T3401 single writer worker owning the insertSession write txn. Wired by
   *  SqliteStorage.create for file-backed handles; unset keeps the inline
   *  txn. The loop must never block on disk, so production always wires it. */
  writeWorker?: SqliteWriteWorker | undefined;
  // Keyed by tenantId — a single-tenant Map entry today (DEFAULT_TEAM_ID),
  // but the overlay's content is tenant-scoped (program spec §4.6 hardening
  // 1) and must never bleed across tenants once M3 adds real multi-tenant
  // traffic to one daemon instance.
  private overlayCache = new Map<string, { overlay: ActionOverlay; at: number }>();
  private factJudge: FactJudge | null = null;
  private insertChains = new Map<string, Promise<void>>();

  /**
   * @internal. Construct via SqliteStorage.create(...) instead. Direct
   * construction is preserved for the SqliteStorage adapter only; all
   * other callers should reach SessionStore via storage.sessions.
   */
  constructor(opts: SqliteSessionStoreOptions) {
    const dbPath = isMemoryDbPath(opts.dbPath) ? ":memory:" : resolve(opts.dbPath);
    const parent = dirname(dbPath);
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true });

    this.db = new Database(dbPath, opts.readonly ? { readonly: true } : {});
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("journal_mode = WAL");
    applySqliteCacheSize(this.db);

    sqliteVec.load(this.db);

    if (!opts.readonly) {
      runMigrations(this.db, opts.migrationsDir);
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Drains the WAL into the main database and truncates the -wal file.
   * WAL mode is on but nothing else checkpoints, so the file grows
   * unbounded under continuous readers. The daemon calls this on an
   * interval. Synchronous — keep the WAL small so each call is cheap.
   */
  checkpoint(): void {
    timeSyncSlice("wal-checkpoint", "checkpoint", () => this.db.pragma("wal_checkpoint(TRUNCATE)"));
  }

  /**
   * T3358: same TRUNCATE checkpoint on a one-shot worker connection, so the
   * fsync burst after a large delete/prune no longer lands on the main loop
   * (RC12 6.7s `wal-checkpoint` sync slice). Resolves with the checkpoint
   * counters; a busy/uncheckpointed result (or a throw) means "retry next
   * turn" — the 1000-page auto backstop still fires regardless. `:memory:`
   * handles run the existing synchronous path (same pragma, same effect).
   */
  async checkpointOffLoop(): Promise<{ busy: number; log: number; checkpointed: number }> {
    const { fileBackedDbPath, runOneShotWorker } = await import("./one-shot-worker.js");
    const dbPath = fileBackedDbPath(this.db);
    if (dbPath === null) {
      const row = this.db.pragma("wal_checkpoint(TRUNCATE)") as unknown as {
        busy: number;
        log: number;
        checkpointed: number;
      };
      return { busy: row.busy, log: row.log, checkpointed: row.checkpointed };
    }
    return runOneShotWorker<{ busy: number; log: number; checkpointed: number } | { error: string }, {
      busy: number;
      log: number;
      checkpointed: number;
    }>(import.meta.url, {
      entryFile: "./sqlite-checkpoint-worker.js",
      workerData: { dbPath },
      label: "wal-checkpoint worker",
      timeoutMs: 30_000,
      reply: (message) => {
        if ("error" in message) throw new Error(message.error);
        return { busy: message.busy, log: message.log, checkpointed: message.checkpointed };
      },
    });
  }

  /** Raw db handle for ingest helpers (Scheduler, scanOnce). Avoid using
   *  directly from the recall path — it bypasses the SessionStore port. */
  rawDb(): Database.Database {
    return this.db;
  }

  invalidateOverlayCache(): void {
    this.overlayCache.clear();
  }

  private overlay(tenantId: string): ActionOverlay {
    // TTL backstop: explicit invalidation covers the daemon's own writers; the
    // 30s expiry bounds staleness if another process ever writes actions to
    // this database file.
    const cached = this.overlayCache.get(tenantId);
    if (cached !== undefined && Date.now() - cached.at < 30_000) {
      return cached.overlay;
    }
    const overlay = loadActionOverlay(this.db, tenantId);
    this.overlayCache.set(tenantId, { overlay, at: Date.now() });
    return overlay;
  }

  /** Recently-written sessions ordered by created_at desc. Powers /live Writes column. */
  recentWrites(tenantId: string, limit: number): RecentWrite[] {
    const tc = tenantClause(tenantId);
    const rows = this.db
      .prepare<[string, number], Omit<RecentWrite, "entities">>(
        `SELECT id, runtime, label, summary, created_at AS createdAt
         FROM sessions
         WHERE ${tc.sql}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(tc.param, limit);
    if (rows.length === 0) return [];

    // Pull associated entities in one shot keyed by session id; cheap because
    // limit is small (<=50). Renders as topic chips on the /live row.
    const placeholders = rows.map(() => "?").join(",");
    const entTc = tenantClause(tenantId);
    const entityRows = this.db
      .prepare<unknown[], { session_id: string; entity_canonical: string }>(
        `SELECT session_id, entity_canonical
         FROM session_entities
         WHERE ${entTc.sql} AND session_id IN (${placeholders})
         ORDER BY entity_canonical`,
      )
      .all(entTc.param, ...rows.map((r) => r.id));
    const byId = new Map<string, string[]>();
    for (const e of entityRows) {
      const list = byId.get(e.session_id);
      if (list) list.push(e.entity_canonical);
      else byId.set(e.session_id, [e.entity_canonical]);
    }
    return rows.map((r) => ({ ...r, entities: byId.get(r.id) ?? [] }));
  }

  /** Recently-extracted markers ordered by session created_at desc. Powers /live Decisions column. */
  recentMarkers(tenantId: string, limit: number): RecentMarker[] {
    const tc = tenantClause(tenantId, "s.tenant_id");
    return this.db
      .prepare<[string, number], RecentMarker>(
        `SELECT m.session_id AS sessionId, m.kind, m.text, s.label, s.created_at AS createdAt
         FROM markers m
         JOIN sessions s ON s.id = m.session_id
         WHERE ${tc.sql}
         ORDER BY s.created_at DESC, m.position ASC
         LIMIT ?`,
      )
      .all(tc.param, limit);
  }

  /**
   * Atomic ingest: writes the session row, markers, entity rows + links,
   * supersedes edge (if any), and the embedding (best-effort) in one
   * transaction. Idempotent on re-ingest — ON CONFLICT updates the session
   * in place; markers are deleted and rewritten; entity links are replaced
   * (DELETE + re-insert, session_count recomputed exactly); embedding row is
   * DELETE+INSERT (vec0 doesn't UPDATE).
   *
   * Mirrors Python's SQLiteStore.insert_session. Markdown projection is not
   * yet ported and skipped here.
   */
  async insertSession(
    tenantId: string,
    record: IngestRecord,
    embedder: import("@ports/llm-client.js").LLMClient | null = null,
    supersedes: Supersedes | null = null,
    factSink: { factStore: SqliteFactStore; facts: ReadonlyArray<Fact> } | null = null,
    timing?: SyncSliceTimingOptions,
  ): Promise<void> {
    record = { ...record, body: record.body === null ? null : persistedText(record.body) };
    const db = this.db;
    const localLesson = record.runtime === NXTLOGS_LESSON_RUNTIME;
    // Single atomic transaction for the whole insert (T3367 review: row+facts
    // stay atomic — a later-phase failure must never leave a committed partial
    // session). The txn runs inline on this connection, or on the T3401 writer
    // worker's connection when one is wired (production): the worker executes
    // the same runInsertTxn below, so the loop never blocks on disk no matter
    // what the txn costs (cold cache, checkpoint, merge, contention).
    const seg = <R>(label: string, fn: () => R): R =>
      timeSyncSlice("ingest", label, fn, {
        ...timing,
        thresholdMs: timing?.thresholdMs ?? INGEST_SEGMENT_THRESHOLD_MS,
      });
    // Route the atomic write txn: writer worker when wired, inline otherwise.
    // The disabled/no-directory lane commits with zero awaits before it —
    // exactly the old ordering; the enabled lane serializes per session below.
    const runInsert = async (propertyOrigin: ResolvedRepositoryOrigin): Promise<void> => {
      if (this.writeWorker) {
        await this.writeWorker.insertSession({
          tenantId,
          record,
          facts: factSink?.facts ?? null,
          supersedes,
          propertyOrigin,
          durable: localLesson,
        });
        return;
      }
      this.runInsertTxn(
        tenantId,
        record,
        factSink?.factStore ?? null,
        factSink?.facts ?? null,
        supersedes,
        propertyOrigin,
        timing,
        localLesson,
      );
    };
    const needsAsync = propertyAssociationsEnabled() && !!record.projectDir && isAbsolute(record.projectDir);
    const key = JSON.stringify([tenantId, record.id]);
    const pending = this.insertChains.get(key);
    if (localLesson) {
      await runInsert({ origin: null, catalog: null });
      return;
    }
    if (!needsAsync && !pending) {
      await runInsert({ origin: null, catalog: null });
    } else {
      const prev = pending ?? Promise.resolve();
      let release!: () => void;
      const turn = new Promise<void>((resolve) => { release = resolve; });
      this.insertChains.set(key, turn);
      try {
        await prev;
        await runInsert(needsAsync
          ? await new SqlitePropertyStore(this.db).resolveRepositoryOrigin(tenantId, record.projectDir)
          : { origin: null, catalog: null });
      } finally {
        if (this.insertChains.get(key) === turn) this.insertChains.delete(key);
        release();
      }
    }

    // Embedding is best-effort and lives outside the txn so a slow Ollama
    // doesn't block the row commit. Body is chunked into ≤MAX_CHUNK_CHARS
    // windows (see chunk-body.ts) and each chunk embedded independently.
    // Per-chunk embedder failures are tolerated; the chunks that did embed
    // still contribute to recall.
    if (embedder) {
      const chunks = chunkSessionText({
        label: record.label,
        summary: record.summary,
        body: record.body,
      });
      await this.deleteSessionChunks(record.id);
      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const text = chunks[chunkIdx]!;
        if (!text) continue;
        try {
          const { vector } = await embedder.embed(text, "document");
          await seg("embed-chunk-write", () => this.insertChunkEmbedding(record.id, chunkIdx, vector));
        } catch (err) {
          // Per-chunk embedder failure must not roll the ingest back or
          // abort subsequent chunks.
          recordEmbedFailure("chunk");
          await this.markChunkEmbedPending(record.id, chunkIdx, String(err));
          process.stderr.write(`[nlm] embedding chunk failed session=${record.id} chunk=${chunkIdx}: ${String(err)}\n`);
        }
      }

      if (factSink !== null) {
        await this.embedFacts(tenantId, factSink.factStore, factSink.facts, embedder);
      }
    }
    if (factSink !== null) await this.judgeNewFacts(tenantId, factSink.facts);
  }

  deleteSessionChunks(sessionId: string): void | Promise<void> {
    if (this.writeWorker) return this.writeWorker.call<void>("sessions", "deleteSessionChunks", [sessionId]);
    const db = this.db;
    db.transaction(() => {
      const rows = db
        .prepare<[string], { chunk_id: number }>(
          "SELECT chunk_id FROM session_chunk_map WHERE session_id = ?",
        )
        .all(sessionId);
      if (rows.length > 0) {
        const placeholders = rows.map(() => "?").join(",");
        db.prepare(
          `DELETE FROM session_embedding_chunks WHERE chunk_id IN (${placeholders})`,
        ).run(...rows.map((r) => r.chunk_id));
        db.prepare("DELETE FROM session_chunk_map WHERE session_id = ?").run(sessionId);
      }
      // A re-ingest re-attempts every chunk, so earlier failures are moot.
      db.prepare("DELETE FROM chunk_embed_pending WHERE session_id = ?").run(sessionId);
    })();
  }

  /**
   * Write a chunk's vector and its map row as one unit: a failure between the
   * two rolls the vector back instead of leaving a map-less orphan (I7b-1).
   * Clears the chunk's retry record.
   *
   * With `ifTextIs` (the retry sweep) the write applies only while the chunk is
   * still pending and still has that text, so a re-ingest during the embed
   * cannot be overwritten by a vector of the old text. Returns false when the
   * write was dropped.
   */
  insertChunkEmbedding(
    sessionId: string,
    chunkIdx: number,
    vector: Float32Array,
    ifTextIs?: string,
  ): boolean | Promise<boolean> {
    if (this.writeWorker) return this.writeWorker.call<boolean>("sessions", "insertChunkEmbedding", [sessionId, chunkIdx, vector, ifTextIs]);
    const db = this.db;
    const blob = Buffer.from(
      vector.buffer,
      vector.byteOffset,
      vector.byteLength,
    );
    // vec0 enforces strict integer typing on aux columns; better-sqlite3 binds
    // JS numbers as FLOAT, so cast chunk_idx via BigInt to bind as INTEGER.
    const idxInt = BigInt(chunkIdx);
    return db.transaction((): boolean => {
      if (ifTextIs !== undefined) {
        const pending = db
          .prepare("SELECT 1 FROM chunk_embed_pending WHERE session_id = ? AND chunk_idx = ?")
          .get(sessionId, chunkIdx);
        if (!pending || this.chunkText(sessionId, chunkIdx) !== ifTextIs) return false;
      }
      // A concurrent re-ingest may have mapped this chunk while the vector was
      // being computed; a second vector would be a stale duplicate.
      const mapped = db
        .prepare("SELECT 1 FROM session_chunk_map WHERE session_id = ? AND chunk_idx = ?")
        .get(sessionId, chunkIdx);
      if (!mapped) {
        const info = db
          .prepare(
            "INSERT INTO session_embedding_chunks (embedding, session_id, chunk_idx) VALUES (?, ?, ?)",
          )
          .run(blob, sessionId, idxInt);
        db.prepare(
          "INSERT INTO session_chunk_map (chunk_id, session_id, chunk_idx) VALUES (?, ?, ?)",
        ).run(Number(info.lastInsertRowid), sessionId, chunkIdx);
      }
      db.prepare("DELETE FROM chunk_embed_pending WHERE session_id = ? AND chunk_idx = ?").run(
        sessionId,
        chunkIdx,
      );
      return true;
    })();
  }

  /**
   * Record that a chunk's vector could not be computed so the sweep retries it
   * with exponential backoff (1 min doubling to a 6 h cap). A chunk at
   * MAX_CHUNK_EMBED_ATTEMPTS stays here for `nlm doctor` to report.
   */
  markChunkEmbedPending(sessionId: string, chunkIdx: number, error: string, now: Date = new Date()): void | Promise<void> {
    if (this.writeWorker) return this.writeWorker.call<void>("sessions", "markChunkEmbedPending", [sessionId, chunkIdx, error, now]);
    const prior = this.chunkPendingAttempts(sessionId, chunkIdx);
    const attempts = prior + 1;
    const delayMs = Math.min(60_000 * 2 ** (attempts - 1), 6 * 3_600_000);
    this.db
      .prepare(
        `INSERT INTO chunk_embed_pending (session_id, chunk_idx, attempts, last_error, next_attempt_at, created_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?)
         ON CONFLICT(session_id, chunk_idx) DO UPDATE SET
           attempts = excluded.attempts, last_error = excluded.last_error,
           next_attempt_at = excluded.next_attempt_at`,
      )
      // created_at is first-enqueue time: passed on insert, preserved by the
      // conflict clause (a retry never rejuvenates the row). Pre-migration
      // rows keep NULL and read as unknown (T1769).
      .run(sessionId, chunkIdx, attempts, error.slice(0, 300), new Date(now.getTime() + delayMs).toISOString(), now.toISOString(), sessionId);
  }

  private chunkPendingAttempts(sessionId: string, chunkIdx: number): number {
    return this.db
      .prepare<[string, number], { attempts: number }>(
        "SELECT attempts FROM chunk_embed_pending WHERE session_id = ? AND chunk_idx = ?",
      )
      .get(sessionId, chunkIdx)?.attempts ?? 0;
  }

  /**
   * T3333: outage defer — push `next_attempt_at` out WITHOUT spending an
   * attempt. Same backoff ladder as a failure at the current attempt count,
   * so a long storm still backs off while the budget stands still.
   */
  deferChunkEmbedPending(sessionId: string, chunkIdx: number, error: string, now: Date = new Date()): void | Promise<void> {
    if (this.writeWorker) return this.writeWorker.call<void>("sessions", "deferChunkEmbedPending", [sessionId, chunkIdx, error, now]);
    const attempts = this.chunkPendingAttempts(sessionId, chunkIdx);
    const delayMs = Math.min(60_000 * 2 ** attempts, 6 * 3_600_000);
    this.db
      .prepare(
        `UPDATE chunk_embed_pending SET last_error = ?, next_attempt_at = ?
         WHERE session_id = ? AND chunk_idx = ?`,
      )
      .run(error.slice(0, 300), new Date(now.getTime() + delayMs).toISOString(), sessionId, chunkIdx);
  }

  /** Pending chunks whose backoff elapsed, under the attempt cap, still unmapped. Oldest first. */
  listChunksDueForEmbedding(limit: number, now: Date = new Date()): ReadonlyArray<ChunkRef> {
    return this.db
      .prepare<[number, string, number], { session_id: string; chunk_idx: number }>(
        `SELECT p.session_id, p.chunk_idx FROM chunk_embed_pending p
         WHERE p.attempts < ? AND p.next_attempt_at <= ?
           AND NOT EXISTS (SELECT 1 FROM session_chunk_map m
                           WHERE m.session_id = p.session_id AND m.chunk_idx = p.chunk_idx)
         ORDER BY p.next_attempt_at LIMIT ?`,
      )
      .all(MAX_CHUNK_EMBED_ATTEMPTS, now.toISOString(), limit)
      .map((r) => ({ sessionId: r.session_id, chunkIdx: r.chunk_idx }));
  }

  /**
   * Capped rows still waiting for a vector, for `nlm requeue-chunks` (T2888):
   * the rows the sweep refuses, in this tenant, that still have no vector. A
   * mapped chunk is not a candidate, so a requeue never spends an attempt on a
   * healthy vector. Highest attempt count first, so a bounded run takes the
   * most stranded rows and stays repeatable.
   */
  listExhaustedChunkEmbeds(tenantId: string, limit: number, sessionId?: string): ReadonlyArray<StuckChunk> {
    const tc = tenantClause(tenantId, "s.tenant_id");
    const params: unknown[] = [MAX_CHUNK_EMBED_ATTEMPTS, tc.param];
    let sessionFilter = "";
    if (sessionId !== undefined) {
      sessionFilter = "AND p.session_id = ?";
      params.push(sessionId);
    }
    params.push(limit);
    return this.db
      .prepare<unknown[], { session_id: string; chunk_idx: number; attempts: number; last_error: string | null }>(
        `SELECT p.session_id, p.chunk_idx, p.attempts, p.last_error
         FROM chunk_embed_pending p
         JOIN sessions s ON s.id = p.session_id
         WHERE p.attempts >= ? AND ${tc.sql}
           AND NOT EXISTS (SELECT 1 FROM session_chunk_map m
                           WHERE m.session_id = p.session_id AND m.chunk_idx = p.chunk_idx)
           ${sessionFilter}
         ORDER BY p.attempts DESC, p.session_id, p.chunk_idx LIMIT ?`,
      )
      .all(...params)
      .map((r) => ({ sessionId: r.session_id, chunkIdx: r.chunk_idx, attempts: r.attempts, lastError: r.last_error }));
  }

  /**
   * One statement, so the bound cannot be overshot by a concurrent re-ingest:
   * the subquery re-checks cap, tenant, scope and the missing vector, and rows
   * a previous apply already requeued no longer match it. Attempts go back to 0
   * and the row is due now, which hands the embed itself to the daemon's sweep
   * (and its backoff, if it fails again) rather than to a second embedder.
   */
  requeueExhaustedChunkEmbeds(tenantId: string, limit: number, now: Date, sessionId?: string): number {
    const tc = tenantClause(tenantId, "s.tenant_id");
    const params: unknown[] = [now.toISOString(), MAX_CHUNK_EMBED_ATTEMPTS, tc.param];
    let sessionFilter = "";
    if (sessionId !== undefined) {
      sessionFilter = "AND p.session_id = ?";
      params.push(sessionId);
    }
    params.push(limit);
    return this.db
      .prepare<unknown[]>(
        `UPDATE chunk_embed_pending SET attempts = 0, next_attempt_at = ?
         WHERE rowid IN (
           SELECT p.rowid FROM chunk_embed_pending p
           JOIN sessions s ON s.id = p.session_id
           WHERE p.attempts >= ? AND ${tc.sql}
             AND NOT EXISTS (SELECT 1 FROM session_chunk_map m
                             WHERE m.session_id = p.session_id AND m.chunk_idx = p.chunk_idx)
             ${sessionFilter}
           ORDER BY p.attempts DESC, p.session_id, p.chunk_idx LIMIT ?
         )`,
      )
      .run(...params).changes;
  }

  /** The text of one chunk of a session as ingest would chunk it now; null when it no longer exists. */
  chunkText(sessionId: string, chunkIdx: number): string | null {
    const row = this.db
      .prepare<[string], { label: string | null; summary: string | null; body: string | null }>(
        "SELECT label, summary, body FROM sessions WHERE id = ?",
      )
      .get(sessionId);
    if (!row) return null;
    return chunkSessionText(row)[chunkIdx] || null;
  }

  clearChunkEmbedPending(sessionId: string, chunkIdx: number): void | Promise<void> {
    if (this.writeWorker) return this.writeWorker.call<void>("sessions", "clearChunkEmbedPending", [sessionId, chunkIdx]);
    this.db.prepare("DELETE FROM chunk_embed_pending WHERE session_id = ? AND chunk_idx = ?").run(sessionId, chunkIdx);
  }

  /**
   * Eligible sessions for fact backfill, ordered (started_at, id) ascending.
   * Non-empty body required (the classifier needs transcript text). When
   * `reprocess` is false, sessions that already have facts are excluded.
   */
  async listBackfillCandidates(tenantId: string, filter: BackfillCandidateFilter): Promise<BackfillCandidate[]> {
    const tc = tenantClause(tenantId, "s.tenant_id");
    const sql = filter.reprocess
      ? `SELECT s.id, s.started_at, s.body FROM sessions s
         WHERE ${tc.sql} AND s.started_at < ? AND s.body IS NOT NULL AND length(s.body) > 0
           ${filter.from ? "AND s.id > ?" : ""}
         ORDER BY s.started_at ASC, s.id ASC`
      // facts.tenant_id is always stamped to match its source_session_id's
      // session tenant, so this is defense in depth on top of the already
      // tenant-filtered outer sessions row (guard test C4 permits
      // column-to-column tenant equality as a join form).
      : `SELECT s.id, s.started_at, s.body FROM sessions s
         WHERE ${tc.sql} AND s.started_at < ? AND s.body IS NOT NULL AND length(s.body) > 0
           AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_session_id = s.id AND f.tenant_id = s.tenant_id)
           ${filter.from ? "AND s.id > ?" : ""}
         ORDER BY s.started_at ASC, s.id ASC`;
    const rows = filter.from
      ? this.db.prepare<[string, string, string], { id: string; started_at: string; body: string | null }>(sql)
          .all(tc.param, filter.cutoff, filter.from)
      : this.db.prepare<[string, string], { id: string; started_at: string; body: string | null }>(sql)
          .all(tc.param, filter.cutoff);
    return rows.map((r) => ({ id: r.id, startedAt: r.started_at, body: r.body }));
  }

  /**
   * The atomic insert txn: session row (+FTS trigger), markers, entities,
   * edges, properties and facts commit or roll back together (source-anchor
   * contract). Runs inline on this connection via insertSession, or on the
   * T3401 writer worker's connection when one is wired — the worker entry
   * constructs its own store and calls this same method, so the loop never
   * blocks on disk no matter what the txn costs. One sync-slice line names
   * the txn when it crosses the ingest threshold.
   */
  runInsertTxn(
    tenantId: string,
    record: IngestRecord,
    factStore: SqliteFactStore | null,
    facts: readonly Fact[] | null,
    supersedes: Supersedes | null,
    propertyOrigin: ResolvedRepositoryOrigin,
    timing?: SyncSliceTimingOptions,
    durable = false,
  ): void {
    const db = this.db;
    const localLesson = record.runtime === NXTLOGS_LESSON_RUNTIME;
    const segTxn = <R>(label: string, fn: () => R): R =>
      timeSyncSlice("ingest", label, fn, {
        ...timing,
        thresholdMs: timing?.thresholdMs ?? INGEST_SEGMENT_THRESHOLD_MS,
      });
    const exec = (): void => {
      segTxn("insert-session", () =>
        db.transaction((): void => {
          const result = db.prepare(`
            INSERT INTO sessions (
              id, runtime, runtime_session_id, started_at, ended_at, duration_min,
              label, summary, body, body_version, status,
              transcript_kind, transcript_path, transcript_offset, transcript_length,
              classifier_provider, classifier_model, classifier_confidence,
              scope, agent_persona, parent_session_id,
              primary_model, total_tokens, skill, tenant_id
            ) VALUES (@id, @runtime, @runtimeSessionId, @startedAt, @endedAt, @durationMin,
              @label, @summary, @body, @bodyVersion, @status,
              @transcriptKind, @transcriptPath, @transcriptOffset, @transcriptLength,
              @classifierProvider, @classifierModel, @classifierConfidence,
              @scope, @agentPersona, @parentSessionId,
              @primaryModel, @totalTokens, @skill, @tenantId)
            ON CONFLICT(id) ${localLesson ? "DO NOTHING" : `DO UPDATE SET
              ended_at = excluded.ended_at,
              duration_min = excluded.duration_min,
              label = excluded.label,
              summary = excluded.summary,
              body = excluded.body,
              body_version = excluded.body_version,
              status = excluded.status,
              classifier_provider = excluded.classifier_provider,
              classifier_model = excluded.classifier_model,
              classifier_confidence = excluded.classifier_confidence,
              scope = COALESCE(excluded.scope, scope),
              agent_persona = COALESCE(excluded.agent_persona, agent_persona),
              parent_session_id = COALESCE(excluded.parent_session_id, parent_session_id),
              primary_model = COALESCE(excluded.primary_model, primary_model),
              total_tokens = COALESCE(excluded.total_tokens, total_tokens),
              skill = COALESCE(excluded.skill, skill),
              updated_at = datetime('now')`}
          `).run({
            id: record.id,
            runtime: record.runtime,
            runtimeSessionId: record.runtimeSessionId,
            startedAt: record.startedAt,
            endedAt: record.endedAt,
            durationMin: record.durationMin,
            label: record.label,
            summary: record.summary,
            body: record.body,
            bodyVersion: record.body === null ? null : bodyVersion(record.body),
            status: record.status === "idle" ? "active" : record.status,
            transcriptKind: record.transcriptKind,
            transcriptPath: record.transcriptPath,
            transcriptOffset: record.transcriptOffset,
            transcriptLength: record.transcriptLength,
            classifierProvider: record.classifier?.provider ?? null,
            classifierModel: record.classifier?.model ?? null,
            classifierConfidence: record.classifier?.confidence ?? null,
            scope: record.scope,
            agentPersona: record.agentPersona ?? null,
            parentSessionId: record.parentSessionId ?? null,
            primaryModel: record.primaryModel ?? null,
            totalTokens: record.totalTokens ?? null,
            skill: record.skill ?? null,
            tenantId,
          });
          if (result.changes === 0) return;
          if (factStore !== null && facts !== null) {
            factStore.ingestSessionFactsInTxn(tenantId, record.id, facts, record.scope);
          }
          db.prepare("DELETE FROM markers WHERE session_id = ?").run(record.id);
          const markerStmt = db.prepare(
            "INSERT INTO markers (session_id, kind, text, position) VALUES (?, ?, ?, ?)",
          );
          record.decisions.forEach((d, i) => markerStmt.run(record.id, "decision", d.trim(), i));
          record.openQuestions.forEach((q, i) => markerStmt.run(record.id, "open", q.trim(), i));
          // Replace entity-link semantics: delete the session's existing links, then
          // re-insert for the new entity list. Without this, nlm reprocess amplifies
          // stale links (INSERT OR IGNORE keeps dropped entities forever) and
          // double-counts session_count on every re-ingest pass.
          const rawNewEntities = [...new Set(record.entities.map((e) => e.trim()).filter(Boolean))];
          // Resolve each extracted entity through entity_variants so merged surface
          // forms bind to the canonical instead of resurrecting the retired source.
          const variantTc = tenantClause(tenantId);
          const resolveVariant = db.prepare<unknown[], { canonical: string }>(
            `SELECT canonical FROM entity_variants WHERE ${variantTc.sql} AND variant = ?`,
          );
          const newEntities = rawNewEntities.map((name) => resolveVariant.get(variantTc.param, name)?.canonical ?? name);
          const oldEntityTc = tenantClause(tenantId);
          const oldEntityRows = db
            .prepare<unknown[], { entity_canonical: string }>(
              `SELECT entity_canonical FROM session_entities WHERE ${oldEntityTc.sql} AND session_id = ?`,
            )
            .all(oldEntityTc.param, record.id);
          const oldEntities = new Set(oldEntityRows.map((r) => r.entity_canonical));

          const deleteEntTc = tenantClause(tenantId);
          db.prepare(`DELETE FROM session_entities WHERE ${deleteEntTc.sql} AND session_id = ?`).run(deleteEntTc.param, record.id);

          const insertEnt = db.prepare(`
            INSERT OR IGNORE INTO entities
              (tenant_id, canonical, type, status, source, first_seen_session, last_seen_session, session_count)
            VALUES (?, ?, 'candidate', 'candidate', 'auto-detected', ?, ?, 0)
          `);
          const touchLastSeenTc = tenantClause(tenantId);
          const touchLastSeen = db.prepare(
            `UPDATE entities SET last_seen_session = ?, updated_at = datetime('now') WHERE ${touchLastSeenTc.sql} AND canonical = ?`,
          );
          const linkEnt = db.prepare(
            "INSERT INTO session_entities (tenant_id, session_id, entity_canonical) VALUES (?, ?, ?)",
          );
          for (const name of newEntities) {
            insertEnt.run(tenantId, name, record.id, record.id);
            // Update last_seen for entities newly added to this session; matches prior touch semantics.
            if (!oldEntities.has(name)) {
              touchLastSeen.run(record.id, tenantId, name);
            }
            linkEnt.run(tenantId, record.id, name);
          }

          // Recompute session_count exactly for every entity in (old union new) so
          // counts reflect reality regardless of prior drift.
          const recomputeInnerTc = tenantClause(tenantId);
          const recomputeOuterTc = tenantClause(tenantId);
          const recomputeCount = db.prepare(
            `UPDATE entities SET session_count = (SELECT COUNT(*) FROM session_entities WHERE ${recomputeInnerTc.sql} AND entity_canonical = ?), updated_at = datetime('now') WHERE ${recomputeOuterTc.sql} AND canonical = ?`,
          );
          for (const name of new Set([...oldEntities, ...newEntities])) {
            recomputeCount.run(tenantId, name, tenantId, name);
          }
          if (supersedes && supersedes.priorSessionId !== record.id) {
            const predecessorStatus = supersedes.kind === "replaces" ? "replaced" : "superseded";
            db.prepare(
              `INSERT OR IGNORE INTO session_edges (from_session, to_session, kind)
               VALUES (?, ?, ?)`,
            ).run(record.id, supersedes.priorSessionId, supersedes.kind);
            const predStatusTc = tenantClause(tenantId);
            db.prepare(
              `UPDATE sessions SET status = ?, updated_at = datetime('now') WHERE id = ? AND ${predStatusTc.sql}`,
            ).run(predecessorStatus, supersedes.priorSessionId, predStatusTc.param);
          } else {
            const priorId = findContinuesPredecessor(db, tenantId, record.id, record.startedAt, record.entities);
            if (priorId !== null) {
              db.prepare(
                `INSERT OR IGNORE INTO session_edges (from_session, to_session, kind)
                 VALUES (?, ?, 'continues')`,
              ).run(record.id, priorId);
            }
          }
          new SqlitePropertyStore(this.db).attributeSession(tenantId, record, propertyOrigin);
        })(),
      );
    };
    if (!durable) {
      exec();
      return;
    }
    // The inbox acknowledgement may survive a power loss, so sync its commit
    // even on installs where SQLite defaults to WAL synchronous=NORMAL.
    const previousSync = db.pragma("synchronous", { simple: true }) as number;
    db.pragma("synchronous = FULL");
    try {
      exec();
    } finally {
      db.pragma(`synchronous = ${previousSync}`);
    }
  }

  /**
   * Phase B.5 — backfill entry point. Writes facts (with deterministic
   * supersedence + best-effort embeddings) for an EXISTING session row
   * versioning its body atomically. Opens its own transaction; callers must not be
   * inside one. The session row must already exist in `sessions` or the
   * FK on facts.source_session_id rejects.
   *
   * Use this when ingesting facts after the fact — e.g. running the
   * classifier across a historical corpus that predates the B.2 ingest
   * write path. The live ingest path (`insertSession`) keeps using the
   * internal helpers directly so session+facts commit together.
   */
  async insertFactsForSession(
    tenantId: string,
    sessionId: string,
    factStore: SqliteFactStore,
    facts: ReadonlyArray<Fact>,
    embedder: import("@ports/llm-client.js").LLMClient | null = null,
  ): Promise<void> {
    // Delegate to the canonical sync ingest (single source of truth for
    // replace + collapse + embedding cleanup). Sync because better-sqlite3 txn
    // callbacks must be sync; ingestSessionFactsInTxn is the sync core.
    if (this.writeWorker) {
      await this.writeWorker.call<void>("sessions", "insertFactsForSession", [tenantId, sessionId, facts]);
    } else {
      await this.insertFactsTransaction(tenantId, sessionId, factStore, facts);
    }
    if (embedder) {
      await this.embedFacts(tenantId, factStore, facts, embedder);
    }
    await this.judgeNewFacts(tenantId, facts);
  }

  async insertFactsTransaction(tenantId: string, sessionId: string, factStore: SqliteFactStore, facts: ReadonlyArray<Fact>): Promise<void> {
    const sessionScope = await this.getSessionScopeById(tenantId, sessionId);
    const txn = this.db.transaction(() => {
      const sourceTc = tenantClause(tenantId);
      const source = this.db.prepare<[string, string], { body: string | null }>(
        `SELECT body FROM sessions WHERE id = ? AND ${sourceTc.sql}`).get(sessionId, sourceTc.param);
      if (!source) throw new Error(`Session ${sessionId} not found`);
      this.db.prepare(`UPDATE sessions SET body_version = ? WHERE id = ? AND ${sourceTc.sql}`)
        .run(source.body === null ? null : bodyVersion(source.body), sessionId, sourceTc.param);
      factStore.ingestSessionFactsInTxn(tenantId, sessionId, facts, sessionScope);
    });
    txn();
  }

  /**
   * Best-effort per-fact embedding. Writes `${subject} ${predicate} ${value}`
   * embeddings to fact_embeddings via FactStore.upsertEmbedding. Per-fact
   * failures don't abort the batch and never affect committed fact rows. A fact
   * whose embed fails, or is shed because recall holds the in-flight cap, is
   * recorded in fact_embed_pending for the daemon sweep rather than dropped.
   */
  /** Attach the write-time fact judge (T734). Daemon wiring only; the judge itself is gated by NLM_FACT_JUDGE. */
  setFactJudge(judge: FactJudge | null): void {
    this.factJudge = judge;
  }

  /** Runs after the facts are committed and embedded; a judge failure never touches the ingest. */
  private async judgeNewFacts(tenantId: string, facts: ReadonlyArray<Fact>): Promise<void> {
    if (!this.factJudge || this.factJudge.mode === "off") return;
    try {
      await this.factJudge.run(tenantId, await storedBatchWinners(new SqliteFactStore(this.db), tenantId, facts));
    } catch (err) {
      process.stderr.write(`[nlm] fact judge failed: ${String(err)}\n`);
    }
  }

  private async embedFacts(
    tenantId: string,
    factStore: SqliteFactStore,
    facts: ReadonlyArray<Fact>,
    embedder: import("@ports/llm-client.js").LLMClient,
  ): Promise<void> {
    for (const fact of await storedBatchWinners(factStore, tenantId, facts)) {
      const factText = composeFactEmbedText(fact.subject, fact.predicate, fact.value);
      if (!factText) continue;
      if (!tryAcquire()) {
        this.markPendingBestEffort(factStore, fact.id, "shed: embed in-flight cap reached");
        continue;
      }
      try {
        const { vector } = await embedder.embed(factText, "document");
        await factStore.upsertEmbedding(tenantId, fact.id, vector);
      } catch (err) {
        recordEmbedFailure("fact");
        this.markPendingBestEffort(factStore, fact.id, String(err));
        process.stderr.write(`[nlm] embedding fact failed fact=${fact.id}: ${String(err)}\n`);
      } finally {
        release();
      }
    }
  }

  /** Bookkeeping must never fail a committed ingest; the sweep also finds drops by absence. */
  private markPendingBestEffort(factStore: SqliteFactStore, factId: string, error: string): void {
    try {
      factStore.markEmbedPending(factId, error);
    } catch (err) {
      process.stderr.write(`[nlm] could not record pending fact embedding fact=${factId}: ${String(err)}\n`);
    }
  }

  async getById(tenantId: string, sessionId: string): Promise<Session | null> {
    const tc = tenantClause(tenantId);
    const row = this.db
      .prepare<[string, string], SessionRow>(`
        SELECT id, runtime, runtime_session_id, started_at, ended_at, duration_min,
               label, summary, status, transcript_kind, transcript_path, body, body_version, workstream_id,
               classifier_provider, classifier_model, classifier_confidence,
               agent_persona, parent_session_id,
               primary_model, total_tokens, skill
        FROM sessions
        WHERE id = ? AND ${tc.sql}
      `)
      .get(sessionId, tc.param);

    if (!row) return null;
    const entities = this.loadEntities(tenantId, [sessionId]);
    const markers = this.loadMarkers([sessionId]);
    const edges = this.loadSessionEdges([sessionId]);
    const overlay = this.overlay(tenantId);
    return this.rowToSession(row, entities, markers, overlay, edges);
  }

  /**
   * Batched session fetch for the recall path. Deliberately omits the
   * `body` column — body is ~48KB/row of session markdown that recall
   * never reads, and SELECTing it for the corpus is what wedged the
   * daemon. Resolved sessions carry `body: ""`.
   */
  async getByIds(
    tenantId: string,
    ids: ReadonlyArray<string>,
    timing?: SyncSliceTimingOptions,
  ): Promise<ReadonlyArray<Session>> {
    if (ids.length === 0) return [];
    // T3361: pooled workers first — hydration fans out per hit on the recall
    // path and the IN queries block the loop on a large corpus. Same SQL and
    // folds as the inline path; only the transport differs.
    if (this.readPool) return this.getByIdsPooled(tenantId, ids, timing);
    // Fully synchronous hydration on the caller's thread (recall_context fans
    // out here per hit). Instrumented so a stall inside names the segment.
    return timeSyncSlice("recall", "hydrate", () => {
      const placeholders = ids.map(() => "?").join(",");
      const tc = tenantClause(tenantId);
      const rows = this.db
        .prepare<unknown[], Omit<SessionRow, "body">>(`
          SELECT id, runtime, runtime_session_id, started_at, ended_at, duration_min,
                 label, summary, status, transcript_kind, transcript_path, body_version
          FROM sessions
          WHERE id IN (${placeholders}) AND ${tc.sql}
        `)
        .all(...ids, tc.param);

      if (rows.length === 0) return [];
      const foundIds = rows.map((r) => r.id);
      const entitiesByIdMap = this.loadEntities(tenantId, foundIds);
      const markersByIdMap = this.loadMarkers(foundIds);
      const overlay = this.overlay(tenantId);
      return rows.map((r) =>
        this.rowToSession({ ...r, body: null }, entitiesByIdMap, markersByIdMap, overlay),
      );
    }, timing ?? {});
  }

  private async getByIdsPooled(
    tenantId: string,
    ids: ReadonlyArray<string>,
    timing?: SyncSliceTimingOptions,
  ): Promise<ReadonlyArray<Session>> {
    const pool = this.readPool!;
    const tc = tenantClause(tenantId);
    const placeholders = ids.map(() => "?").join(",");
    const rows = await pool.query<Omit<SessionRow, "body">>(
      `SELECT id, runtime, runtime_session_id, started_at, ended_at, duration_min,
              label, summary, status, transcript_kind, transcript_path, body_version
       FROM sessions
       WHERE id IN (${placeholders}) AND ${tc.sql}`,
      [...ids, tc.param],
      { label: "recall hydrate sessions pool" },
    );
    if (rows.length === 0) return [];
    const foundIds = rows.map((r) => r.id);
    const foundPlaceholders = foundIds.map(() => "?").join(",");
    const [entityRows, markerRows] = await Promise.all([
      pool.query<EntityRow>(
        `SELECT session_id, entity_canonical
         FROM session_entities
         WHERE session_id IN (${foundPlaceholders}) AND ${tc.sql}
         ORDER BY session_id`,
        [...foundIds, tc.param],
        { label: "recall hydrate entities pool" },
      ),
      pool.query<MarkerRow>(
        `SELECT session_id, kind, text
         FROM markers
         WHERE session_id IN (${foundPlaceholders})
         ORDER BY session_id, position`,
        foundIds,
        { label: "recall hydrate markers pool" },
      ),
    ]);
    const entitiesByIdMap = groupEntityRows(entityRows);
    const markersByIdMap = groupMarkerRows(markerRows);
    const overlay = this.overlay(tenantId);
    // Row mapping (incl. per-row transcript stat) still runs on the caller;
    // named if it ever blocks.
    return timeSyncSlice(
      "recall",
      "hydrate-map",
      () => rows.map((r) => this.rowToSession({ ...r, body: null }, entitiesByIdMap, markersByIdMap, overlay)),
      timing ?? {},
    );
  }

  async listByDateRange(tenantId: string, fromIso: string, toIso: string): Promise<ReadonlyArray<Session>> {
    const tc = tenantClause(tenantId);
    const rows = this.db
      .prepare<[string, string, string], Omit<SessionRow, "body">>(`
        SELECT id, runtime, runtime_session_id, started_at, ended_at, duration_min,
               label, summary, status, transcript_kind, transcript_path, workstream_id
        FROM sessions
        WHERE started_at < ? AND (ended_at IS NULL OR ended_at >= ?) AND ${tc.sql}
        ORDER BY started_at ASC
      `)
      .all(toIso, fromIso, tc.param);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const entitiesByIdMap = this.loadEntities(tenantId, ids);
    const markersByIdMap = this.loadMarkers(ids);
    const overlay = this.overlay(tenantId);
    return rows.map((r) =>
      this.rowToSession({ ...r, body: null }, entitiesByIdMap, markersByIdMap, overlay),
    );
  }

  async semanticSearch(
    tenantId: string,
    queryVector: Float32Array,
    limit: number,
    opts?: SearchOptions,
    execution?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyArray<SemanticNeighbor>> {
    // T1770: always off the main loop when a reader exists; a caller without a
    // signal (MCP tools, the write judge) used to run the scan inline.
    if (this.semanticReader) {
      return this.semanticReader.read({ lane: "sessions", tenantId, queryVector, limit, ...(opts ? { options: opts } : {}) }, execution?.signal) as Promise<ReadonlyArray<SemanticNeighbor>>;
    }
    execution?.signal?.throwIfAborted();
    return readSemanticSessions(this.db, tenantId, queryVector, limit, opts);
  }

  /**
   * Lexical recall via the sessions_fts FTS5 index. BM25 column weights
   * favour label over summary over body. Uses the native `rank` hot path
   * (T1770): `rank MATCH 'bm25(...)'` configures the ranking function inside
   * FTS5 and `ORDER BY rank ASC` lets the index return the best matches
   * first, instead of computing `bm25()` per row and sorting on an output
   * alias. Returns sessions ranked best-first with a positive score (the
   * negated rank value — bm25 is more negative for better matches). User
   * input is tokenized and rebuilt into a quoted OR query so FTS5
   * metacharacters cannot reach the MATCH parser.
   */
  async keywordSearch(
    tenantId: string,
    query: string,
    limit: number,
    opts?: SearchOptions,
  ): Promise<ReadonlyArray<KeywordNeighbor>> {
    const wsIds = opts?.workstreamIds;
    if (wsIds !== undefined && wsIds.length === 0) return [];
    // T3358: pooled workers first (amortized boot, message round-trip per
    // query), then the one-shot worker, then the inline read. No path runs
    // FTS on the loop (`:memory:`/anon keep the inline read).
    if (this.readPool) return this.keywordSearchPooled(tenantId, query, limit, opts);
    const offLoop = await keywordSearchOffLoop(this.db, tenantId, query, limit, opts);
    if (offLoop !== null) return offLoop;
    const matchExpr = toMatchExpression(this.keywordTerms(query));
    if (!matchExpr) return [];
    const tc = tenantClause(tenantId, "s.tenant_id");
    const { sql, params } = buildKeywordSearchQuery(
      {
        tenantId,
        limit,
        ...(wsIds !== undefined ? { workstreamIds: [...wsIds] } : {}),
        ...(opts?.includeSuperseded !== undefined ? { includeSuperseded: opts.includeSuperseded } : {}),
        ...(opts?.property !== undefined ? { property: opts.property } : {}),
      },
      matchExpr,
      tc,
    );
    const rows = timeSyncSlice("fts", "keyword-search", () =>
      this.db.prepare<unknown[], KeywordRow>(sql).all(...params),
    );
    return rows.map((r) => ({ sessionId: r.session_id, score: r.score }));
  }

  /**
   * T3358 pooled keyword search: tokenize on the caller, vocab docfreq and
   * the MATCH on pool workers. Point selects stay point selects (T1770k: a
   * single IN read measured 4-15x slower); on a pool they are cheap messages,
   * not spawns.
   */
  private async keywordSearchPooled(
    tenantId: string,
    query: string,
    limit: number,
    opts?: SearchOptions,
  ): Promise<ReadonlyArray<KeywordNeighbor>> {
    const pool = this.readPool!;
    const wsIds = opts?.workstreamIds;
    const terms = [...new Set(tokenize(query))];
    let picked: ReadonlyArray<string> = terms;
    if (terms.length > KEYWORD_MAX_TERMS) {
      const docFreq = new Map<string, number>();
      for (const term of terms) {
        const row = (
          await pool.query<{ doc: number }>("SELECT doc FROM sessions_fts_vocab WHERE term = ?", [term], {
            label: "fts vocab-docfreq pool",
          })
        )[0];
        if (row !== undefined) docFreq.set(term, row.doc);
      }
      picked = selectRarestKeywordTerms(terms, docFreq);
    }
    const matchExpr = toMatchExpression(picked);
    if (!matchExpr) return [];
    const tc = tenantClause(tenantId, "s.tenant_id");
    const { sql, params } = buildKeywordSearchQuery(
      {
        tenantId,
        limit,
        ...(wsIds !== undefined ? { workstreamIds: [...wsIds] } : {}),
        ...(opts?.includeSuperseded !== undefined ? { includeSuperseded: opts.includeSuperseded } : {}),
        ...(opts?.property !== undefined ? { property: opts.property } : {}),
      },
      matchExpr,
      tc,
    );
    const rows = await pool.query<KeywordRow>(sql, params, { label: "fts keyword-search pool" });
    return rows.map((r) => ({ sessionId: r.session_id, score: r.score }));
  }

  /**
   * The terms of `query` that go into the MATCH expression: deduplicated as
   * always, and capped at KEYWORD_MAX_TERMS by document frequency above the
   * cap. Reads sessions_fts_vocab with one `WHERE term = ?` per term — a
   * single `IN (...)` read measured 4-15x slower on the live corpus (T1770k).
   */
  private keywordTerms(query: string): ReadonlyArray<string> {
    const terms = [...new Set(tokenize(query))];
    if (terms.length <= KEYWORD_MAX_TERMS) return terms;
    return selectRarestKeywordTerms(terms, this.vocabDocFreq(terms));
  }

  private vocabDocFreq(terms: ReadonlyArray<string>): Map<string, number> {
    return timeSyncSlice("fts", "vocab-docfreq", () => {
      const stmt = (this.vocabStmt ??= this.db.prepare<[string], { doc: number }>(
        "SELECT doc FROM sessions_fts_vocab WHERE term = ?",
      ));
      const docFreq = new Map<string, number>();
      for (const term of terms) {
        const row = stmt.get(term);
        if (row !== undefined) docFreq.set(term, row.doc);
      }
      return docFreq;
    });
  }

  async resolveSuccessors(
    tenantId: string,
    ids: ReadonlyArray<string>,
    timing?: SyncSliceTimingOptions,
  ): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    // T3361: pooled workers first; same query as the inline path.
    if (this.readPool) {
      const tc = tenantClause(tenantId, "s.tenant_id");
      const placeholders = ids.map(() => "?").join(",");
      const rows = await this.readPool.query<{ from_session: string; to_session: string }>(
        `SELECT se.from_session, se.to_session
         FROM session_edges se
         JOIN sessions s ON s.id = se.to_session
         WHERE se.kind = 'supersedes'
           AND se.to_session IN (${placeholders})
           AND ${tc.sql}`,
        [...ids, tc.param],
        { label: "recall successors pool" },
      );
      const out = new Map<string, string>();
      for (const r of rows) out.set(r.to_session, r.from_session);
      return out;
    }
    return timeSyncSlice("recall", "successors", () => {
      const placeholders = ids.map(() => "?").join(",");
      const tc = tenantClause(tenantId, "s.tenant_id");
      const rows = this.db
        .prepare<unknown[], { from_session: string; to_session: string }>(`
          SELECT se.from_session, se.to_session
          FROM session_edges se
          JOIN sessions s ON s.id = se.to_session
          WHERE se.kind = 'supersedes'
            AND se.to_session IN (${placeholders})
            AND ${tc.sql}
        `)
        .all(...ids, tc.param);
      const out = new Map<string, string>();
      for (const r of rows) out.set(r.to_session, r.from_session);
      return out;
    }, timing ?? {});
  }

  async updateStatus(tenantId: string, sessionId: string, status: SessionStatus): Promise<void> {
    if (status === "idle") {
      throw new Error("Cannot persist derived status 'idle' — only active/closed/superseded");
    }
    const tc = tenantClause(tenantId);
    this.db
      .prepare(
        `UPDATE sessions SET status = ?, updated_at = datetime('now') WHERE id = ? AND ${tc.sql}`,
      )
      .run(status, sessionId, tc.param);
  }

  async markSuperseded(
    tenantId: string,
    predecessorId: string,
    successorId: string,
  ): Promise<void> {
    // T3401 follow-up: user-facing write — run on the writer worker so a
    // concurrent large insert cannot BUSY-fail it. Whole-method routing
    // keeps the check-then-act txn atomic.
    if (this.writeWorker) {
      await this.writeWorker.call<void>("sessions", "markSuperseded", [tenantId, predecessorId, successorId]);
      return;
    }
    if (predecessorId === successorId) {
      throw new Error("A session cannot supersede itself");
    }
    const existsTc = tenantClause(tenantId);
    const existsStmt = this.db.prepare<unknown[], { c: number }>(
      `SELECT COUNT(*) AS c FROM sessions WHERE id = ? AND ${existsTc.sql}`,
    );
    const txn = this.db.transaction(() => {
      const predExists = (existsStmt.get(predecessorId, tenantId)?.c ?? 0) > 0;
      if (!predExists) {
        throw new Error(`predecessor session ${predecessorId} not found`);
      }
      const succExists = (existsStmt.get(successorId, tenantId)?.c ?? 0) > 0;
      if (!succExists) {
        throw new Error(`successor session ${successorId} not found`);
      }
      // Cycle guard. Edges read (from, to) = "from supersedes/replaces to". We
      // are about to insert (successor, predecessor). A cycle closes if the
      // predecessor can already reach the successor by following either edge
      // kind — then the new edge would loop back. Walk from→to over the union
      // of both supersedence relations starting at the predecessor.
      const childrenStmt = this.db.prepare<[string], { to_session: string }>(
        "SELECT to_session FROM session_edges WHERE from_session = ? AND kind IN ('supersedes', 'replaces')",
      );
      const seen = new Set<string>([predecessorId]);
      let frontier = [predecessorId];
      for (let depth = 0; depth < 100 && frontier.length > 0; depth++) {
        const next: string[] = [];
        for (const node of frontier) {
          for (const { to_session } of childrenStmt.all(node)) {
            if (to_session === successorId) {
              throw new Error(
                `supersedence cycle: ${successorId} is already (transitively) superseded by ${predecessorId}`,
              );
            }
            if (!seen.has(to_session)) {
              seen.add(to_session);
              next.push(to_session);
            }
          }
        }
        frontier = next;
      }
      // Remove any prior `supersedes` edges pointing at this predecessor
      // *except* the one we're about to assert. Without this, an overwrite
      // (predecessor was previously marked superseded by some other session)
      // leaves orphan edges — the predecessor reports the new successor in
      // `supersededBy`, but the old successor still claims it superseded
      // this predecessor in its `supersedes` list. The audit trail (the
      // supersedence-log + the prior session itself) preserves the prior
      // decision; the current edge graph should reflect current state.
      this.db
        .prepare(
          `DELETE FROM session_edges
           WHERE to_session = ?
             AND kind = 'supersedes'
             AND from_session != ?`,
        )
        .run(predecessorId, successorId);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO session_edges (from_session, to_session, kind)
           VALUES (?, ?, 'supersedes')`,
        )
        .run(successorId, predecessorId);
      const statusTc = tenantClause(tenantId);
      this.db
        .prepare(
          `UPDATE sessions SET status = 'superseded', updated_at = datetime('now') WHERE id = ? AND ${statusTc.sql}`,
        )
        .run(predecessorId, statusTc.param);

      // Cascade supersedence to facts: link predecessor facts to their successors
      const predFactsTc = tenantClause(tenantId);
      const selectPredFacts = this.db.prepare<unknown[], { id: string; subject: string; predicate: string; property_slug: string | null }>(
        `SELECT id, subject, predicate, property_slug FROM facts WHERE source_session_id = ? AND ${predFactsTc.sql}`
      );
      const succFactTc = tenantClause(tenantId);
      const selectSuccFact = this.db.prepare<unknown[], { id: string }>(
        `SELECT id FROM facts WHERE source_session_id = ? AND subject = ? AND predicate = ? AND property_slug IS ? AND superseded_by IS NULL AND ${succFactTc.sql} LIMIT 1`
      );
      const updateFactTc = tenantClause(tenantId);
      const updateFactSuperseded = this.db.prepare(
        `UPDATE facts SET superseded_by = ? WHERE id = ? AND ${updateFactTc.sql}`
      );
      const delFactEmbedding = this.db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?");

      const predecessorFacts = selectPredFacts.all(predecessorId, predFactsTc.param);
      for (const pFact of predecessorFacts) {
        const successor = selectSuccFact.get(successorId, pFact.subject, pFact.predicate, pFact.property_slug, succFactTc.param);
        if (successor) {
          updateFactSuperseded.run(successor.id, pFact.id, updateFactTc.param);
          delFactEmbedding.run(pFact.id);
          this.db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(pFact.id);
        }
      }
    });
    txn();
  }

  /** Every stored session of one runtime with the transcript it was read from. */
  async sessionSources(tenantId: string, runtime: string): Promise<ReadonlyArray<{ id: string; path: string }>> {
    const tc = tenantClause(tenantId);
    return this.db.prepare<unknown[], { id: string; path: string }>(
      `SELECT id, transcript_path AS path FROM sessions WHERE runtime = ? AND transcript_path IS NOT NULL AND ${tc.sql}`,
    ).all(runtime, tc.param);
  }

  /**
   * Erase a session and everything learned from it. The vector tables have no
   * foreign keys and entities point back without a cascade, so both are cleared
   * by hand. A fact this session had superseded becomes current again.
   */
  async deleteSession(tenantId: string, id: string): Promise<boolean> {
    if (this.writeWorker) return this.writeWorker.call<boolean>("sessions", "deleteSession", [tenantId, id]);
    const db = this.db;
    const tc = tenantClause(tenantId);
    return db.transaction((): boolean => {
      if (!db.prepare(`SELECT 1 FROM sessions WHERE id = ? AND ${tc.sql}`).get(id, tc.param)) return false;
      db.prepare("DELETE FROM session_embedding_chunks WHERE chunk_id IN (SELECT chunk_id FROM session_chunk_map WHERE session_id = ?)").run(id);
      for (const [vectors, key, rows, owner] of [
        ["fact_embeddings", "fact_id", "facts", "source_session_id"],
        ["code_exemplars_vec", "exemplar_id", "code_exemplars", "session_id"],
        ["writing_samples_vec", "sample_id", "writing_samples", "session_id"],
      ] as const) {
        const ids = db.prepare<unknown[], { id: string | number }>(
          `SELECT id FROM ${rows} WHERE ${owner} = ? AND ${tc.sql}`,
        ).all(id, tc.param);
        const dropVector = db.prepare(`DELETE FROM ${vectors} WHERE ${key} = ?`);
        for (const row of ids) dropVector.run(row.id);
        db.prepare(`DELETE FROM ${rows} WHERE ${owner} = ? AND ${tc.sql}`).run(id, tc.param);
      }
      db.prepare(`DELETE FROM signals WHERE session_id = ? AND ${tc.sql}`).run(id, tc.param);
      db.prepare("UPDATE entity_variants SET source_session_id = NULL WHERE source_session_id = ?").run(id);
      db.prepare("UPDATE entities SET first_seen_session = NULL WHERE first_seen_session = ?").run(id);
      db.prepare("UPDATE entities SET last_seen_session = NULL WHERE last_seen_session = ?").run(id);
      const entities = db.prepare<unknown[], { name: string }>(
        `SELECT entity_canonical AS name FROM session_entities WHERE session_id = ? AND ${tc.sql}`,
      ).all(id, tc.param);
      db.prepare(`DELETE FROM sessions WHERE id = ? AND ${tc.sql}`).run(id, tc.param);
      const recount = db.prepare(
        `UPDATE entities SET session_count = (SELECT COUNT(*) FROM session_entities s WHERE s.tenant_id = entities.tenant_id AND s.entity_canonical = entities.canonical) WHERE canonical = ? AND ${tc.sql}`,
      );
      // A name only this session mentioned, and nobody curated, goes with it.
      const dropUnused = db.prepare(
        `DELETE FROM entities WHERE canonical = ? AND ${tc.sql} AND status = 'candidate' AND session_count = 0
           AND NOT EXISTS (SELECT 1 FROM workstream_entities w WHERE w.tenant_id = entities.tenant_id AND w.entity_canonical = entities.canonical)`,
      );
      for (const { name } of entities) {
        recount.run(name, tc.param);
        dropUnused.run(name, tc.param);
      }
      db.prepare("DELETE FROM adapter_state WHERE session_id = ?").run(id);
      return true;
    })();
  }

  async getSessionScopeById(tenantId: string, id: string): Promise<string | null> {
    const tc = tenantClause(tenantId);
    const row = this.db.prepare<[string, string], { scope: string | null }>(
      `SELECT scope FROM sessions WHERE id = ? AND ${tc.sql}`,
    ).get(id, tc.param);
    return row?.scope ?? null;
  }

  async setWorkstreamBinding(tenantId: string, sessionId: string, workstreamId: string | null, source: import("@core/workstream/model.js").BindingSource | null, confidence: number | null): Promise<void> {
    // T3401 follow-up: user-facing write (MCP rebind_session) — writer worker.
    if (this.writeWorker) {
      await this.writeWorker.call<void>("sessions", "setWorkstreamBinding", [tenantId, sessionId, workstreamId, source, confidence]);
      return;
    }
    const tc = tenantClause(tenantId);
    this.db.prepare(
      `UPDATE sessions SET workstream_id = ?, binding_source = ?, binding_confidence = ?, updated_at = datetime('now') WHERE id = ? AND ${tc.sql}`,
    ).run(workstreamId, source, confidence, sessionId, tc.param);
  }

  async listSessionIdsByWorkstreams(tenantId: string, workstreamIds: ReadonlyArray<string>): Promise<ReadonlyArray<string>> {
    if (workstreamIds.length === 0) return [];
    const ph = workstreamIds.map(() => "?").join(",");
    const tc = tenantClause(tenantId);
    return this.db.prepare<unknown[], { id: string }>(
      `SELECT id FROM sessions WHERE workstream_id IN (${ph}) AND ${tc.sql} ORDER BY started_at ASC`,
    ).all(...workstreamIds, tc.param).map((r) => r.id);
  }

  async getEntities(tenantId: string, sessionId: string): Promise<ReadonlyArray<string>> {
    return this.loadEntities(tenantId, [sessionId]).get(sessionId) ?? [];
  }

  async getWorkstreamIds(tenantId: string, sessionIds: ReadonlyArray<string>): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (sessionIds.length === 0) return out;
    const ph = sessionIds.map(() => "?").join(",");
    const tc = tenantClause(tenantId);
    for (const r of this.db.prepare<unknown[], { id: string; workstream_id: string | null }>(
      `SELECT id, workstream_id FROM sessions WHERE id IN (${ph}) AND ${tc.sql}`).all(...sessionIds, tc.param)) out.set(r.id, r.workstream_id);
    return out;
  }

  // ── insert helpers used by tests / future ingest path ─────────────────
  /** @internal test-only helper; production callers use insertSession(). */
  insertSessionForTest(session: Session, tenantId: string = DEFAULT_TEAM_ID): void {
    const stmt = this.db.prepare(`
      INSERT INTO sessions (
        id, runtime, runtime_session_id, started_at, ended_at, duration_min,
        label, summary, body, body_version, status, transcript_kind, transcript_path, tenant_id
      ) VALUES (
        @id, @runtime, @runtimeSessionId, @startedAt, @endedAt, @durationMin,
        @label, @summary, @body, @bodyVersion, @status, @transcriptKind, @transcriptPath, @tenantId
      )
    `);
    const status: SessionStatus = session.status === "idle" ? "active" : session.status;
    stmt.run({
      id: session.id,
      runtime: session.runtime,
      runtimeSessionId: session.runtimeSessionId,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      durationMin: session.durationMin,
      label: session.label,
      summary: session.summary,
      body: persistedText(session.body),
      bodyVersion: bodyVersion(session.body),
      status,
      transcriptKind: session.transcriptKind,
      transcriptPath: session.transcriptPath,
      tenantId,
    });

    const entStmt = this.db.prepare(`
      INSERT OR IGNORE INTO entities (tenant_id, canonical, type, status)
      VALUES (?, ?, 'candidate', 'active')
    `);
    const linkStmt = this.db.prepare(
      "INSERT OR IGNORE INTO session_entities (tenant_id, session_id, entity_canonical) VALUES (?, ?, ?)",
    );
    for (const e of session.entities) {
      entStmt.run(tenantId, e);
      linkStmt.run(tenantId, session.id, e);
    }

    const markerStmt = this.db.prepare(
      "INSERT INTO markers (session_id, kind, text, position) VALUES (?, ?, ?, ?)",
    );
    session.decisions.forEach((d, i) => markerStmt.run(session.id, "decision", d, i));
    session.open.forEach((q, i) => markerStmt.run(session.id, "open", q, i));
  }

  insertEdgeForTest(
    fromSession: string,
    toSession: string,
    kind: "supersedes" | "continues" = "supersedes",
  ): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO session_edges (from_session, to_session, kind) VALUES (?, ?, ?)",
      )
      .run(fromSession, toSession, kind);
  }

  insertEmbeddingForTest(sessionId: string, vector: Float32Array): void {
    this.insertChunkEmbeddingForTest(sessionId, 0, vector);
  }

  insertChunkEmbeddingForTest(
    sessionId: string,
    chunkIdx: number,
    vector: Float32Array,
  ): void {
    const worker = this.writeWorker;
    this.writeWorker = undefined;
    try {
      this.insertChunkEmbedding(sessionId, chunkIdx, vector);
    } finally {
      this.writeWorker = worker;
    }
  }

  // ── internal ──────────────────────────────────────────────────────────
  private loadEntities(tenantId: string, ids: ReadonlyArray<string>): Map<string, string[]> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map(() => "?").join(",");
    const tc = tenantClause(tenantId);
    const rows = this.db
      .prepare<unknown[], EntityRow>(`
        SELECT session_id, entity_canonical
        FROM session_entities
        WHERE session_id IN (${placeholders}) AND ${tc.sql}
        ORDER BY session_id
      `)
      .all(...ids, tc.param);

    return groupEntityRows(rows);
  }

  private loadSessionEdges(
    ids: ReadonlyArray<string>,
  ): Map<string, { supersededBy: string | null; supersedes: string[] }> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare<string[], { from_session: string; to_session: string }>(`
        SELECT from_session, to_session
        FROM session_edges
        WHERE kind = 'supersedes'
          AND (from_session IN (${placeholders}) OR to_session IN (${placeholders}))
      `)
      .all(...ids, ...ids);

    const out = new Map<string, { supersededBy: string | null; supersedes: string[] }>();
    for (const id of ids) {
      out.set(id, { supersededBy: null, supersedes: [] });
    }
    for (const r of rows) {
      const fromEntry = out.get(r.from_session);
      if (fromEntry) fromEntry.supersedes.push(r.to_session);
      const toEntry = out.get(r.to_session);
      if (toEntry) toEntry.supersededBy = r.from_session;
    }
    return out;
  }

  private loadMarkers(
    ids: ReadonlyArray<string>,
  ): Map<string, { decisions: string[]; open: string[] }> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare<string[], MarkerRow>(`
        SELECT session_id, kind, text
        FROM markers
        WHERE session_id IN (${placeholders})
        ORDER BY session_id, position
      `)
      .all(...ids);

    return groupMarkerRows(rows);
  }

  private rowToSession(
    row: SessionRow,
    entitiesById: Map<string, string[]>,
    markersById: Map<string, { decisions: string[]; open: string[] }>,
    overlay: ActionOverlay,
    edgesById?: Map<string, { supersededBy: string | null; supersedes: string[] }>,
  ): Session {
    const m = markersById.get(row.id);
    const rawDecisions = m?.decisions ?? [];
    const rawOpen = m?.open ?? [];
    const activeOpen: string[] = [];
    const promotedDecisions: string[] = [];
    for (const text of rawOpen) {
      const id = openQuestionId(row.id, text);
      if (overlay.resolvedOpens.has(id)) continue;
      const resolution = overlay.promotedOpens.get(id);
      if (resolution !== undefined) {
        promotedDecisions.push(resolution);
        continue;
      }
      activeOpen.push(text);
    }
    const edges = edgesById?.get(row.id);
    return {
      id: row.id,
      runtime: row.runtime,
      runtimeSessionId: row.runtime_session_id ?? "",
      startedAt: row.started_at,
      endedAt: row.ended_at,
      durationMin: row.duration_min,
      label: row.label,
      summary: row.summary,
      status: liveSessionStatus(row.transcript_path, row.status),
      transcriptKind: row.transcript_kind ?? "",
      transcriptPath: row.transcript_path,
      body: row.body ?? "",
      bodyVersion: row.body_version ?? null,
      entities: entitiesById.get(row.id) ?? [],
      decisions: [...rawDecisions, ...promotedDecisions],
      open: activeOpen,
      ...(edges !== undefined
        ? { supersededBy: edges.supersededBy, supersedes: edges.supersedes }
        : {}),
      workstreamId: row.workstream_id ?? null,
      classifierProvider: row.classifier_provider ?? null,
      classifierModel: row.classifier_model ?? null,
      classifierConfidence: row.classifier_confidence ?? null,
      agentPersona: row.agent_persona ?? null,
      parentSessionId: row.parent_session_id ?? null,
      primaryModel: row.primary_model ?? null,
      totalTokens: row.total_tokens ?? null,
      skill: row.skill ?? null,
    };
  }
}

/**
 * T3358: the pure keyword helpers live in `@core/recall/fts-keyword.js` so
 * the off-loop FTS worker can import them without compiling this store
 * module. Re-exported here so existing importers keep working.
 */
export { KEYWORD_MAX_TERMS, selectRarestKeywordTerms } from "@core/recall/fts-keyword.js";
import {
  KEYWORD_MAX_TERMS,
  buildKeywordSearchQuery,
  selectRarestKeywordTerms,
  toMatchExpression,
} from "@core/recall/fts-keyword.js";
