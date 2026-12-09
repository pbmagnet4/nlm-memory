import { corroborationKey } from "@ports/fact-store.js";
import { SqlitePropertyStore } from "./sqlite-property-store.js";
import { PROPERTY_COLUMNS, propertyFromRow, type PropertyRow } from "./property-attribution.js";
/**
 * SqliteFactStore — the canonical FactStore implementation, sharing the same
 * better-sqlite3 connection as SqliteSessionStore so session+facts ingest can
 * commit in one transaction (Section 5 of factstore-design.md).
 *
 * Constructor takes an already-opened, already-migrated Database handle from
 * SqliteSessionStore.rawDb(). It does not open its own connection. This is
 * the only way to get a single-writer SQLite to behave atomically across
 * both stores without WAL ordering surprises.
 *
 * Surface evolution:
 *   B.1 — insert, getById, findCurrent, list, listBySession, markSuperseded
 *   B.2: ingestSessionFacts (atomic session+facts ingest), embedding write helper
 *   B.3 — listForRecall (pre-filter for FactRecallService), semanticSearch,
 *         getHistory (supersedence chain inspection)
 *   B.4 — auto-supersedence on (subject, predicate) collision (deferred)
 *
 * Tenancy (program spec §4, M2 plan Wave B): every method takes `tenantId`
 * as its non-optional first parameter. `facts` is a STAMP table; every
 * SELECT/UPDATE/DELETE routes its WHERE fragment through `tenantClause`,
 * and INSERTs stamp `tenant_id` explicitly. `fact_embeddings` carries no
 * tenant_id (DERIVE-VIA-FK, keyed by fact_id). Semantic recall joins both
 * tenant-owned facts and their source sessions before distance ranking.
 */


import { queryDbReadonly, type ReadOnlyParams } from "./sqlite-read-offloop.js";
import type { SqliteReadPool } from "./sqlite-read-pool.js";
import type { SqliteWriteWorker } from "./sqlite-write-worker.js";
import { SOURCE_ANCHOR_COLUMNS, anchorColumns, anchorFromRow, type SourceAnchorRow } from "./fact-source-anchor.js";
import { persistedText } from "@core/context/source-version.js";
import type Database from "better-sqlite3";
import { readSemanticFacts } from "./sqlite-semantic-facts.js";
import type { SqliteSemanticReader } from "./sqlite-semantic-reader.js";
import { tokenize } from "@core/recall/tokenize.js";
import { timeSyncSlice, type SyncSliceTimingOptions } from "@core/scheduler/loop-monitor.js";
import type {
  CurrentValueQuery,
  CurrentValueSummary,
  FactEligibility,
  FactListFilter,
  FactQuery,
  FactSemanticNeighbor,
  FactStore,
  SubjectStat,
} from "@ports/fact-store.js";
import type { Fact, FactHistoryChain, FactKind } from "@shared/types.js";
import { collapseWinners, collapses, newestFact } from "./fact-batch.js";
import { tenantClause } from "@core/tenancy/tenant-clause.js";

// Alias every source column so existing fact predicates/orderings remain unambiguous.
const SOURCE_ANCHOR_JOIN = `LEFT JOIN (
  SELECT id AS anchor_source_id, tenant_id AS anchor_source_tenant, body_version AS current_source_body_version
  FROM sessions
) anchor_source ON anchor_source_id = facts.source_session_id AND anchor_source_tenant = facts.tenant_id`;

type FactRow = SourceAnchorRow & PropertyRow & {
  id: string;
  kind: FactKind;
  subject: string;
  predicate: string;
  value: string;
  source_session_id: string;
  source_quote: string | null;
  created_at: string;
  superseded_by: string | null;
  confidence: number;
  retired_at?: string | null;
  scope: string | null;
  tenant_id?: string;
};

export class SqliteFactStore implements FactStore {
  /**
   * @internal. Construct via SqliteStorage.create(...) instead. Direct
   * construction is preserved for the SqliteStorage adapter only; all
   * other callers should reach FactStore via storage.facts.
   */
  constructor(private readonly db: Database.Database, private readonly semanticReader?: SqliteSemanticReader) {}

  /** T3358 pooled read-only workers for the recall SQL reads. Wired by
   *  SqliteStorage.create for file-backed handles; unset keeps the one-shot
   *  worker (`:memory:`/anonymous keep the inline read). */
  readPool?: SqliteReadPool | undefined;

  /** T3401 follow-up: writer worker for user-facing writes (MCP retire_fact).
   *  Wired by SqliteStorage.create for file-backed handles; unset keeps the
   *  inline txn. The loop must never block on disk, so production wires it. */
  writeWorker?: SqliteWriteWorker | undefined;

  private cachedInsertStmt: Database.Statement<FactRow> | undefined;

  /** Pooled query when a pool is wired, else the one-shot worker (same SQL, same rows). */
  private queryReadonly<T>(sql: string, params: ReadOnlyParams, label: string): Promise<ReadonlyArray<T>> {
    if (this.readPool) return this.readPool.query<T>(sql, params, { label });
    return queryDbReadonly<T>(this.db, sql, params, { label });
  }

  async insert(tenantId: string, fact: Fact): Promise<void> {
    if (this.writeWorker) return this.writeWorker.call<void>("facts", "insert", [tenantId, fact]);
    this.insertStmt().run(this.toRow(fact, null, tenantId));
  }

  async insertMany(tenantId: string, facts: ReadonlyArray<Fact>): Promise<void> {
    if (facts.length === 0) return;
    if (this.writeWorker) return this.writeWorker.call<void>("facts", "insertMany", [tenantId, facts]);
    const stmt = this.insertStmt();
    const txn = this.db.transaction((rows: ReadonlyArray<FactRow>) => {
      for (const row of rows) stmt.run(row);
    });
    txn(facts.map((f) => this.toRow(f, null, tenantId)));
  }

  async getById(tenantId: string, id: string): Promise<Fact | null> {
    const tc = tenantClause(tenantId);
    const row = this.db
      .prepare<[string, string], FactRow>(
        `SELECT id, kind, subject, predicate, value, source_session_id,
                source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
         FROM facts ${SOURCE_ANCHOR_JOIN} WHERE id = ? AND ${tc.sql}`,
      )
      .get(id, tc.param);
    return row ? this.rowToFact(row) : null;
  }

  async getByIds(tenantId: string, ids: ReadonlyArray<string>): Promise<ReadonlyArray<Fact>> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const tc = tenantClause(tenantId);
    const rows = await this.queryReadonly<FactRow>(
        `SELECT id, kind, subject, predicate, value, source_session_id,
                source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
         FROM facts ${SOURCE_ANCHOR_JOIN} WHERE id IN (${placeholders}) AND ${tc.sql}`,
      [...ids, tc.param], "fact getByIds worker");
    return rows.map((r) => this.rowToFact(r));
  }

  async findCurrent(tenantId: string, subject: string, predicate: string, property?: string): Promise<Fact | null> {
    const tc = tenantClause(tenantId);
    const row = this.db
      .prepare<unknown[], FactRow>(
        `SELECT id, kind, subject, predicate, value, source_session_id,
                source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
         FROM facts ${SOURCE_ANCHOR_JOIN}
         WHERE subject = ? AND predicate = ? ${property !== undefined ? "AND property_slug = ?" : ""} AND superseded_by IS NULL AND retired_at IS NULL AND ${tc.sql}
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(subject, predicate, ...(property !== undefined ? [property] : []), tc.param);
    return row ? this.rowToFact(row) : null;
  }

  async list(tenantId: string, query: FactQuery): Promise<ReadonlyArray<Fact>> {
    const limit = Math.max(1, Math.trunc(query.limit ?? 50));
    const includeSuperseded = query.includeSuperseded === true;

    const tc = tenantClause(tenantId);
    const where: string[] = ["subject = ?", tc.sql];
    const params: Array<string | number> = [query.subject, tc.param];
    if (query.property !== undefined) { where.push("property_slug = ?"); params.push(query.property); }
    if (query.predicate !== undefined) {
      where.push("predicate = ?");
      params.push(query.predicate);
    }
    if (!includeSuperseded) {
      where.push("superseded_by IS NULL");
      where.push("retired_at IS NULL");
    }
    params.push(limit);

    const rows = this.db
      .prepare<Array<string | number>, FactRow>(
        `SELECT id, kind, subject, predicate, value, source_session_id,
                source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
         FROM facts ${SOURCE_ANCHOR_JOIN}
         WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map((r) => this.rowToFact(r));
  }

  async listBySession(tenantId: string, sessionId: string): Promise<ReadonlyArray<Fact>> {
    const tc = tenantClause(tenantId);
    const rows = this.db
      .prepare<[string, string], FactRow>(
        `SELECT id, kind, subject, predicate, value, source_session_id,
                source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
         FROM facts ${SOURCE_ANCHOR_JOIN}
         WHERE source_session_id = ? AND ${tc.sql}
         ORDER BY created_at ASC`,
      )
      .all(sessionId, tc.param);
    return rows.map((r) => this.rowToFact(r));
  }

  async listBySessions(tenantId: string, sessionIds: ReadonlyArray<string>, opts?: { includeSuperseded?: boolean }): Promise<ReadonlyArray<Fact>> {
    if (sessionIds.length === 0) return [];
    const ph = sessionIds.map(() => "?").join(",");
    const filter = opts?.includeSuperseded === true ? "" : " AND superseded_by IS NULL AND retired_at IS NULL";
    const tc = tenantClause(tenantId);
    // T3358: recall-hydration read leaves the loop via a read-only worker.
    const rows = await this.queryReadonly<FactRow>(
      `SELECT id, kind, subject, predicate, value, source_session_id,
              source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
       FROM facts ${SOURCE_ANCHOR_JOIN} WHERE source_session_id IN (${ph}) AND ${tc.sql}${filter} ORDER BY created_at ASC`,
      [...sessionIds, tc.param],
      "fact listBySessions worker",
    );
    return rows.map((r) => this.rowToFact(r));
  }

  async listForRecall(tenantId: string, filter: FactListFilter): Promise<ReadonlyArray<Fact>> {
    const tc = tenantClause(tenantId);
    const where: string[] = [tc.sql];
    const params: Array<string | number> = [tc.param];
    if (filter.property !== undefined) { where.push("property_slug = ?"); params.push(filter.property); }
    if (filter.subject !== undefined) {
      where.push("subject = ?");
      params.push(filter.subject);
    }
    if (filter.predicate !== undefined) {
      where.push("predicate = ?");
      params.push(filter.predicate);
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.minConfidence !== undefined) {
      where.push("confidence >= ?");
      params.push(filter.minConfidence);
    }
    if (filter.includeSuperseded !== true) {
      where.push("superseded_by IS NULL");
      where.push("retired_at IS NULL");
    }
    const sourceTenant = tenantClause(tenantId);
    const sourceWhere = [sourceTenant.sql];
    params.push(sourceTenant.param);
    if (filter.workstreamIds !== undefined) {
      if (filter.workstreamIds.length === 0) return [];
      sourceWhere.push(`workstream_id IN (${filter.workstreamIds.map(() => "?").join(",")})`);
      params.push(...filter.workstreamIds);
    }
    where.push(`source_session_id IN (SELECT id FROM sessions WHERE ${sourceWhere.join(" AND ")})`);
    const tokens = [...new Set(tokenize(filter.query))];
    if (filter.query && tokens.length === 0) return [];
    const lexical = tokens.length > 0;
    const prefix = lexical
      ? "WITH lexical AS (SELECT rowid, bm25(facts_fts, 1, 1, 3) AS rank FROM facts_fts WHERE facts_fts MATCH ?)"
      : "";
    if (lexical) params.unshift(tokens.map((t) => `"${t}"`).join(" OR "));
    const order = lexical ? "lexical.rank ASC, created_at DESC, id ASC" : "created_at DESC";
    const limit = Math.max(1, Math.trunc(filter.limit ?? 500));
    params.push(limit);
    const sql = `${prefix}
      SELECT id, kind, subject, predicate, value, source_session_id,
             source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
      FROM facts ${SOURCE_ANCHOR_JOIN} ${lexical ? "JOIN lexical ON lexical.rowid = facts.rowid" : ""}
      WHERE ${where.join(" AND ")}
      ORDER BY ${order}
      LIMIT ?
    `;
    // T3358: the recall pre-filter (facts_fts MATCH + filters) leaves the
    // loop via a read-only worker; same SQL, same rows.
    const rows = await this.queryReadonly<FactRow>(sql, params, "fact listForRecall worker");
    return rows.map((r) => this.rowToFact(r));
  }

  async summarizeCurrentValues(tenantId: string, query: CurrentValueQuery): Promise<CurrentValueSummary> {
    if (query.workstreamIds?.length === 0) return { distinctValueCount: 0, sourceSessionCount: 0, examples: [] };
    const factTenant = tenantClause(tenantId, "f.tenant_id");
    const sourceTenant = tenantClause(tenantId, "s.tenant_id");
    const where = [factTenant.sql, sourceTenant.sql, "f.subject = ?", "f.predicate = ?",
      "f.superseded_by IS NULL", "f.retired_at IS NULL"];
    const params: (string | number)[] = [factTenant.param, sourceTenant.param, query.subject, query.predicate];
    if (query.property !== undefined) { where.push("f.property_slug = ?"); params.push(query.property); }
    if (query.kind !== undefined) { where.push("f.kind = ?"); params.push(query.kind); }
    if (query.minConfidence !== undefined) { where.push("f.confidence >= ?"); params.push(query.minConfidence); }
    if (query.workstreamIds !== undefined) {
      where.push(`s.workstream_id IN (${query.workstreamIds.map(() => "?").join(",")})`);
      params.push(...query.workstreamIds);
    }
    // T3358: exact-lookup aggregate leaves the loop via a read-only worker.
    const rows = await this.queryReadonly<{
      distinct_count: number; source_count: number; value: string | null; source_session_id: string | null;
    }>(`
      WITH eligible AS MATERIALIZED (
        SELECT f.value, f.source_session_id FROM facts f JOIN sessions s ON s.id = f.source_session_id
        WHERE ${where.join(" AND ")}
      ), totals AS (
        SELECT COUNT(DISTINCT value) AS distinct_count, COUNT(DISTINCT source_session_id) AS source_count FROM eligible
      ), examples AS (
        SELECT value, MIN(source_session_id) AS source_session_id FROM eligible
        GROUP BY value ORDER BY value COLLATE BINARY LIMIT 2
      )
      SELECT totals.*, examples.* FROM totals LEFT JOIN examples ON TRUE ORDER BY value COLLATE BINARY
    `, params, "fact summarizeCurrentValues worker");
    return { distinctValueCount: rows[0]!.distinct_count, sourceSessionCount: rows[0]!.source_count,
      examples: rows.flatMap((r) => r.value === null ? [] : [{ value: r.value, sourceSessionId: r.source_session_id! }]) };
  }

  async semanticSearch(
    tenantId: string,
    queryVector: Float32Array,
    limit: number,
    eligibility?: FactEligibility,
    execution?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyArray<FactSemanticNeighbor>> {
    // T1770: always off the main loop when a reader exists; a caller without a
    // signal (MCP tools, the write judge) used to run the scan inline.
    if (this.semanticReader) {
      return this.semanticReader.read({ lane: "facts", tenantId, queryVector, limit, ...(eligibility ? { options: eligibility } : {}) }, execution?.signal) as Promise<ReadonlyArray<FactSemanticNeighbor>>;
    }
    execution?.signal?.throwIfAborted();
    return readSemanticFacts(this.db, tenantId, queryVector, limit, eligibility);
  }

  async getHistory(
    tenantId: string,
    subject: string,
    predicate?: string,
    property?: string,
    timing?: SyncSliceTimingOptions,
  ): Promise<ReadonlyArray<FactHistoryChain>> {
    const tc = tenantClause(tenantId);
    const sql = predicate
      ? `SELECT id, kind, subject, predicate, value, source_session_id,
                source_quote, created_at, superseded_by, confidence, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
         FROM facts ${SOURCE_ANCHOR_JOIN}
         WHERE subject = ? AND predicate = ? AND ${tc.sql}
         ORDER BY predicate ASC, created_at DESC`
      : `SELECT id, kind, subject, predicate, value, source_session_id,
                source_quote, created_at, superseded_by, confidence, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
         FROM facts ${SOURCE_ANCHOR_JOIN}
         WHERE subject = ? AND ${tc.sql}
         ORDER BY predicate ASC, created_at DESC`;
    // T3361: pooled workers first; same query, bucketing shared below.
    // Otherwise a fully synchronous history read — instrumented so a stall
    // inside names the segment.
    const rows = this.readPool
      ? await this.readPool.query<FactRow>(
        sql,
        predicate ? [subject, predicate, tc.param] : [subject, tc.param],
        { label: "recall facts-history pool" },
      )
      : timeSyncSlice("recall", "facts-history", () => predicate
        ? this.db.prepare<[string, string, string], FactRow>(sql).all(subject, predicate, tc.param)
        : this.db.prepare<[string, string], FactRow>(sql).all(subject, tc.param), timing ?? {});

    const byPred = new Map<string, Fact[]>();
    for (const r of rows) {
      const fact = this.rowToFact(r);
      if (property !== undefined && fact.property?.slug !== property) continue;
      const bucket = byPred.get(JSON.stringify([fact.property?.slug ?? null, fact.predicate]));
      if (bucket) bucket.push(fact);
      else byPred.set(JSON.stringify([fact.property?.slug ?? null, fact.predicate]), [fact]);
    }
    const chains: FactHistoryChain[] = [];
    for (const history of byPred.values()) {
      chains.push({ subject, predicate: history[0]!.predicate, ...(history[0]!.property?.slug ? { property: history[0]!.property.slug } : {}), history });
    }
    return chains;
  }

  async corroborationCounts(
    tenantId: string,
    triples: ReadonlyArray<{
      readonly subject: string;
      readonly predicate: string;
      readonly value: string;
      readonly property?: string | null;
    }>,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (triples.length === 0) return out;

    // Batched query: COUNT(DISTINCT source_session_id) for each triple.
    // Uses a CTE join over a VALUES table — SQLite supports this since 3.8.3.
    // Each row counts how many sessions across the full fact history asserted
    // the same (subject, predicate, value), including superseded predecessors.
    const placeholders = triples.map(() => "(?, ?, ?, ?)").join(", ");
    const args: (string | null)[] = [];
    for (const t of triples) {
      args.push(t.subject, t.predicate, t.value, t.property ?? null);
    }
    const corrTc = tenantClause(tenantId, "f.tenant_id");
    const sql = `
      WITH q(subject, predicate, value, property) AS (VALUES ${placeholders})
      SELECT q.subject, q.predicate, q.value, q.property,
             COUNT(DISTINCT f.source_session_id) AS session_count
      FROM q
      LEFT JOIN facts f
        ON f.subject = q.subject
       AND f.predicate = q.predicate
       AND f.value = q.value
       AND f.property_slug IS q.property
       AND ${corrTc.sql}
      GROUP BY q.subject, q.predicate, q.value, q.property
    `;
    type Row = {
      subject: string;
      predicate: string;
      value: string;
      property: string | null;
      session_count: number;
    };
    // T3358: corroboration aggregate leaves the loop via a read-only worker.
    const rows = await this.queryReadonly<Row>(sql, [...args, corrTc.param], "fact corroborationCounts worker");
    for (const r of rows) {
      out.set(corroborationKey(r.subject, r.predicate, r.value, r.property), r.session_count);
    }
    return out;
  }

  /**
   * Aggregate current (non-superseded, non-retired) facts by subject.
   * Covered by idx_facts_subject_current.
   */
  async listSubjectStats(tenantId: string): Promise<ReadonlyArray<SubjectStat>> {
    const tc = tenantClause(tenantId);
    const rows = this.db
      .prepare<unknown[], { subject: string; fact_count: number; session_count: number }>(
        `SELECT subject,
                COUNT(*) AS fact_count,
                COUNT(DISTINCT source_session_id) AS session_count
         FROM facts
         WHERE superseded_by IS NULL AND retired_at IS NULL AND ${tc.sql}
         GROUP BY subject
         ORDER BY fact_count DESC, subject ASC`,
      )
      .all(tc.param);
    return rows.map((r) => ({
      subject: r.subject,
      factCount: r.fact_count,
      sessionCount: r.session_count,
    }));
  }

  /**
   * Every non-retired fact for the given subjects, current and superseded,
   * in one query — the wiki projection's rollup stage calls this once for
   * all selected subjects instead of fanning out one listForRecall call per
   * subject. Chunked at 500 subjects per query because SQLite's default
   * host-parameter limit is 999 and the tenant param takes one slot. No SQL
   * ORDER BY: chunk boundaries don't align with the requested subject/date
   * order, so the concatenated rows are sorted once in JS afterward instead.
   */
  async listBySubjects(tenantId: string, subjects: ReadonlyArray<string>): Promise<ReadonlyArray<Fact>> {
    if (subjects.length === 0) return [];
    const tc = tenantClause(tenantId);
    const CHUNK_SIZE = 500;
    const rows: FactRow[] = [];
    for (let i = 0; i < subjects.length; i += CHUNK_SIZE) {
      const chunk = subjects.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      const chunkRows = this.db
        .prepare<unknown[], FactRow>(
          `SELECT id, kind, subject, predicate, value, source_session_id,
                  source_quote, created_at, superseded_by, confidence, retired_at, ${SOURCE_ANCHOR_COLUMNS}, ${PROPERTY_COLUMNS}
           FROM facts ${SOURCE_ANCHOR_JOIN}
           WHERE subject IN (${placeholders}) AND retired_at IS NULL AND ${tc.sql}`,
        )
        .all(...chunk, tc.param);
      rows.push(...chunkRows);
    }
    rows.sort(
      (a, b) =>
        a.subject.localeCompare(b.subject) ||
        a.created_at.localeCompare(b.created_at) ||
        a.id.localeCompare(b.id),
    );
    return rows.map((r) => this.rowToFact(r));
  }

  /**
   * Insert (or replace) the embedding row for a fact. Best-effort: callers
   * trap embedder errors so an unreachable Ollama doesn't roll back ingest.
   * vec0 doesn't UPDATE, so this is a DELETE+INSERT pair. Guarded by a
   * tenant-scoped existence check — writing an embedding for a fact outside
   * the caller's tenant is a no-op, not a fallthrough write.
   */
  async upsertEmbedding(tenantId: string, factId: string, vector: Float32Array): Promise<void> {
    if (this.writeWorker) return this.writeWorker.call<void>("facts", "upsertEmbedding", [tenantId, factId, vector]);
    const tc = tenantClause(tenantId);
    const owned = this.db
      .prepare<[string, string], { id: string }>(`SELECT id FROM facts WHERE id = ? AND ${tc.sql}`)
      .get(factId, tc.param);
    if (!owned) return;
    const blob = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?").run(factId);
      this.db.prepare("INSERT INTO fact_embeddings (fact_id, embedding) VALUES (?, ?)").run(factId, blob);
      this.db.prepare("UPDATE facts SET embedded_at = ? WHERE id = ?").run(new Date().toISOString(), factId);
      this.db.prepare("DELETE FROM fact_embed_pending WHERE fact_id = ?").run(factId);
    })();
  }

  /**
   * Record that a fact's vector could not be computed (embedder error, or shed
   * at the in-flight cap) so the sweep retries it with exponential backoff
   * (1 min doubling to a 6 h cap). Never throws on a missing fact: the FK
   * cascade means a deleted fact has nothing left to embed.
   */
  markEmbedPending(factId: string, error: string, now: Date = new Date()): void {
    const prior = this.db
      .prepare<[string], { attempts: number }>("SELECT attempts FROM fact_embed_pending WHERE fact_id = ?")
      .get(factId)?.attempts ?? 0;
    const attempts = prior + 1;
    const delayMs = Math.min(60_000 * 2 ** (attempts - 1), 6 * 3_600_000);
    const next = new Date(now.getTime() + delayMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO fact_embed_pending (fact_id, attempts, last_error, next_attempt_at)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM facts WHERE id = ?)
         ON CONFLICT(fact_id) DO UPDATE SET
           attempts = excluded.attempts, last_error = excluded.last_error,
           next_attempt_at = excluded.next_attempt_at`,
      )
      .run(factId, attempts, error.slice(0, 300), next, factId);
  }

  /**
   * Recall-eligible facts with no vector that are due for (re)embedding: never
   * recorded as pending (a crash between commit and embed, or a pre-T732 drop)
   * or whose backoff has elapsed. Oldest first.
   */
  async listFactsDueForEmbedding(
    tenantId: string,
    limit: number,
    now: Date = new Date(),
  ): Promise<ReadonlyArray<{ id: string; subject: string; predicate: string; value: string }>> {
    const tc = tenantClause(tenantId, "f.tenant_id");
    return this.queryReadonly<{ id: string; subject: string; predicate: string; value: string }>(
        `SELECT f.id, f.subject, f.predicate, f.value FROM facts f
         LEFT JOIN fact_embed_pending p ON p.fact_id = f.id
         WHERE f.superseded_by IS NULL AND f.retired_at IS NULL AND ${tc.sql}
           AND f.embedded_at IS NULL
           AND (p.fact_id IS NULL OR p.next_attempt_at <= ?)
         ORDER BY f.created_at LIMIT ?`,
      [tc.param, now.toISOString(), limit], "fact listFactsDueForEmbedding worker");
  }

  async markSuperseded(tenantId: string, oldId: string, newId: string | null): Promise<void> {
    if (this.writeWorker) return this.writeWorker.call<void>("facts", "markSuperseded", [tenantId, oldId, newId]);
    if (newId !== null && oldId === newId) {
      throw new Error("A fact cannot supersede itself");
    }
    const txn = this.db.transaction(() => {
      const oldTc = tenantClause(tenantId);
      const old = this.db
        .prepare<unknown[], { id: string }>(`SELECT id FROM facts WHERE id = ? AND ${oldTc.sql}`)
        .get(oldId, oldTc.param);
      if (!old) throw new Error(`Fact ${oldId} not found`);
      if (newId !== null) {
        const newTc = tenantClause(tenantId);
        const next = this.db
          .prepare<unknown[], { id: string }>(`SELECT id FROM facts WHERE id = ? AND ${newTc.sql}`)
          .get(newId, newTc.param);
        if (!next) throw new Error(`Fact ${newId} not found`);
      }
      const updateTc = tenantClause(tenantId);
      this.db
        .prepare(`UPDATE facts SET superseded_by = ? WHERE id = ? AND ${updateTc.sql}`)
        .run(newId, oldId, updateTc.param);
      // A superseded fact is recall-ineligible, so its embedding must leave the
      // ANN index (matching retire()'s behavior) — otherwise it consumes
      // k-nearest slots and silently reduces effective recall (NLM #351).
      if (newId !== null) {
        this.db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?").run(oldId);
        this.db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(oldId);
      }
    });
    txn();
  }

  async retire(tenantId: string, factId: string): Promise<void> {
    // T3401 follow-up: user-facing write (MCP retire_fact) — writer worker.
    if (this.writeWorker) {
      await this.writeWorker.call<void>("facts", "retire", [tenantId, factId]);
      return;
    }
    const txn = this.db.transaction(() => {
      const rowTc = tenantClause(tenantId);
      const row = this.db
        .prepare<unknown[], { id: string }>(`SELECT id FROM facts WHERE id = ? AND ${rowTc.sql}`)
        .get(factId, rowTc.param);
      if (!row) throw new Error(`Fact ${factId} not found`);
      const updateTc = tenantClause(tenantId);
      this.db
        .prepare(`UPDATE facts SET retired_at = ? WHERE id = ? AND ${updateTc.sql}`)
        .run(new Date().toISOString(), factId, updateTc.param);
      this.db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?").run(factId);
      this.db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(factId);
    });
    txn();
  }

  async ingestSessionFacts(
    tenantId: string,
    sessionId: string,
    facts: ReadonlyArray<Fact>,
  ): Promise<void> {
    this.ingestSessionFactsInTxn(tenantId, sessionId, facts);
  }

  /**
   * Sync core of ingestSessionFacts, callable from inside an existing
   * better-sqlite3 transaction. SINGLE SOURCE OF TRUTH for the replace +
   * deterministic-collapse + embedding-cleanup logic. The live ingest path
   * (SqliteSessionStore.insertSession / insertFactsForSession) runs inside its
   * own sync txn and delegates here, so it can no longer drift from this method.
   * NLM #351's embedding-ghost (bug 1) and supersedence-cycle (bug 2) fixes
   * originally landed only here and silently skipped the inlined copies — the
   * path production actually uses — leaving both bugs live in production.
   */
  ingestSessionFactsInTxn(tenantId: string, sessionId: string, facts: ReadonlyArray<Fact>, scope: string | null = null): void {
    facts = new SqlitePropertyStore(this.db).prepareFacts(tenantId, sessionId, facts);
    // Re-ingesting a session replaces its facts; drop the old facts' embeddings
    // too, or they orphan in the ANN index as ghosts (NLM #351).
    const staleTc = tenantClause(tenantId);
    const stale = this.db
      .prepare<unknown[], { id: string }>(`SELECT id FROM facts WHERE source_session_id = ? AND ${staleTc.sql}`)
      .all(sessionId, staleTc.param);
    // Facts of other sessions that a stale fact superseded would dangle (I5b).
    // Release them now; they are re-evaluated below against the new facts.
    const orphanTc = tenantClause(tenantId);
    const orphans = this.db
      .prepare<unknown[], { id: string; subject: string; predicate: string; property_slug: string | null; property_source: string | null }>(
        `SELECT id, subject, predicate, property_slug, property_source FROM facts
         WHERE superseded_by IN (SELECT id FROM facts WHERE source_session_id = ?) AND source_session_id != ? AND ${orphanTc.sql}`,
      )
      .all(sessionId, sessionId, orphanTc.param);
    const release = this.db.prepare("UPDATE facts SET superseded_by = NULL WHERE id = ?");
    for (const o of orphans) release.run(o.id);
    const deleteStaleTc = tenantClause(tenantId);
    this.db.prepare(`DELETE FROM facts WHERE source_session_id = ? AND ${deleteStaleTc.sql}`).run(sessionId, deleteStaleTc.param);
    const delStaleEmb = this.db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?");
    for (const row of stale) delStaleEmb.run(row.id);

    const insertStmt = this.insertStmt();
    for (const f of facts) insertStmt.run(this.toRow(f, scope, tenantId));

    // Per (slug, subject, predicate) the newest active fact stays; every other
    // active one collapses under it (NLM #301: all priors, not just one). The
    // newest is decided by created_at, so re-ingesting an old session cannot
    // displace a newer fact: the new fact is then itself superseded. One winner
    // per key also avoids the batch-duplicate supersedence cycle (NLM #351 bug 2).
    // Superseded facts leave the ANN index (NLM #351).
    const findTc = tenantClause(tenantId);
    const activeStmt = this.db.prepare<unknown[], { id: string; created_at: string }>(
      `SELECT id, created_at FROM facts WHERE subject = ? AND predicate = ? AND superseded_by IS NULL AND retired_at IS NULL AND property_slug IS ? AND ${findTc.sql}`,
    );
    const markStmt = this.db.prepare("UPDATE facts SET superseded_by = ? WHERE id = ?");
    const delEmbeddingStmt = this.db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?");
    const collapseKey = (subject: string, predicate: string, slug: string | null, incomingId?: string): void => {
      const active = activeStmt.all(subject, predicate, slug, findTc.param);
      if (active.length < 2) return;
      const winner = newestFact(active, incomingId);
      for (const row of active) {
        if (row.id === winner.id) continue;
        markStmt.run(winner.id, row.id);
        delEmbeddingStmt.run(row.id);
        this.db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(row.id);
      }
    };
    for (const f of collapseWinners(facts)) collapseKey(f.subject, f.predicate, f.property?.slug ?? null, f.id);
    for (const o of orphans) {
      if (collapses(o.predicate, o.property_slug, o.property_source)) {
        collapseKey(o.subject, o.predicate, o.property_slug);
      }
    }
  }

  private insertStmt(): Database.Statement<FactRow> {
    if (!this.cachedInsertStmt) {
      this.cachedInsertStmt = this.db.prepare<FactRow>(`
        INSERT INTO facts (
          id, kind, subject, predicate, value, source_session_id,
          source_quote, created_at, superseded_by, confidence, retired_at,
          scope, tenant_id, property_slug, property_source, property_evidence, source_start, source_end, source_body_version, source_quote_status
        ) VALUES (
          @id, @kind, @subject, @predicate, @value, @source_session_id,
          @source_quote, @created_at, @superseded_by, @confidence, @retired_at,
          @scope, @tenant_id, @property_slug, @property_source, @property_evidence, @source_start, @source_end, @source_body_version, @source_quote_status
        )
      `);
    }
    return this.cachedInsertStmt;
  }

  private toRow(fact: Fact, scope: string | null, tenantId: string): FactRow {
    return {
      id: fact.id,
      kind: fact.kind,
      subject: fact.subject,
      predicate: fact.predicate,
      value: fact.value,
      source_session_id: fact.sourceSessionId,
      source_quote: fact.sourceQuote === null ? null : persistedText(fact.sourceQuote),
      ...anchorColumns(fact.sourceAnchor),
      created_at: fact.createdAt,
      superseded_by: fact.supersededBy,
      confidence: fact.confidence,
      retired_at: fact.retiredAt ?? null,
      property_slug: fact.property?.slug ?? null,
      property_source: fact.property?.source ?? null,
      property_evidence: fact.property?.evidence ?? null,
      scope,
      tenant_id: tenantId,
    };
  }

  private rowToFact(row: FactRow): Fact {
    return {
      ...(propertyFromRow(row) ? { property: propertyFromRow(row) } : {}),
      id: row.id,
      kind: row.kind,
      subject: row.subject,
      predicate: row.predicate,
      value: row.value,
      sourceSessionId: row.source_session_id,
      sourceQuote: row.source_quote,
      sourceAnchor: anchorFromRow(row, row.source_quote),
      createdAt: row.created_at,
      supersededBy: row.superseded_by,
      confidence: row.confidence,
      retiredAt: row.retired_at ?? null,
    };
  }
}
