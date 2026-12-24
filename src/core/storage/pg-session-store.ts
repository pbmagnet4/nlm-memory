import { PgPropertyStore } from "./pg-property-store.js";
/**
 * PgSessionStore — SessionStore implementation over pg.Pool + pgvector.
 *
 * Constructor takes the Pool from PgStorage. Also exposes recentWrites()
 * and recentMarkers() for the /live HTTP endpoints, and insertSession() +
 * insertSessionForTest() for ingest and test seeding.
 *
 * Tenancy: mirrors SqliteSessionStore — every method takes `tenantId` as its
 * non-optional first parameter and routes STAMP-table WHERE fragments
 * through `tenantClausePg`. See that file's header comment for the full
 * per-table rationale.
 */

import { bodyVersion, persistedText } from "@core/context/source-version.js";
import type { Pool, PoolClient } from "pg";
import type {
  KeywordNeighbor,
  SearchOptions,
  SemanticNeighbor,
  SessionStore,
} from "@ports/session-store.js";
import type { Fact, Session, SessionStatus } from "@shared/types.js";
import type { BackfillCandidate, BackfillCandidateFilter, IngestRecord, RecentMarker, RecentWrite, Supersedes } from "./sqlite-session-store.js";
import { tokenize } from "@core/recall/tokenize.js";
import type { PgFactStore } from "./pg-fact-store.js";
import { ingestSessionFactsOnClient } from "./pg-fact-ingest.js";
import { chunkSessionText } from "@core/embedding/chunk-body.js";
import { MAX_CHUNK_EMBED_ATTEMPTS, type ChunkRef, type StuckChunk } from "@core/embedding/chunk-retry.js";
import { storedBatchWinners } from "./fact-batch.js";
import { loadActionOverlayPg, openQuestionId } from "@core/actions/overlay.js";
import type { ActionOverlay } from "@core/actions/overlay.js";
import { liveSessionStatus } from "./live-status.js";
import { tenantClausePg } from "@core/tenancy/tenant-clause.js";
import { DEFAULT_TEAM_ID } from "@core/tenancy/default-team.js";
import { recordEmbedFailure } from "@core/health/embed-failure-state.js";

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
  agent_persona?: string | null;
  parent_session_id?: string | null;
  primary_model?: string | null;
  total_tokens?: number | null;
  skill?: string | null;
};

/**
 * PG mirror of SQLite findContinuesPredecessor: the most recent prior session
 * whose distinct entity-set is identical to the new session's. Runs on the
 * ingest transaction's own client. Returns null when there is no entity-set or
 * no exact-set match, leaving the pair unlinked for the re_derivation_rate metric.
 * Scoped to the same tenant as the new session.
 */
async function findContinuesPredecessorPg(
  client: PoolClient,
  tenantId: string,
  newId: string,
  startedAt: string,
  rawEntities: ReadonlyArray<string>,
): Promise<string | null> {
  const entities = [...new Set(rawEntities.map((e) => e.trim()).filter(Boolean))];
  if (entities.length === 0) return null;
  const placeholders = entities.map((_, i) => `$${i + 3}`).join(",");
  // session_entities rows are always written with the same tenant_id as their
  // owning session (every write site stamps both together), so scoping the
  // outer `sessions` row by tenant is already sufficient. The `se.tenant_id =
  // s.tenant_id` join condition below is defense in depth (guard test C4
  // explicitly permits column-to-column tenant equality as a join form).
  const tc = tenantClausePg(tenantId, 2, "s.tenant_id");
  const res = await client.query<{ id: string }>(
    `SELECT s.id AS id
       FROM sessions s
       JOIN session_entities se ON se.session_id = s.id AND se.tenant_id = s.tenant_id
      WHERE s.id != $1
        AND ${tc.sql}
        AND (s.started_at < $${entities.length + 4} OR (s.started_at = $${entities.length + 4} AND s.id < $1))
        AND se.entity_canonical IN (${placeholders})
      GROUP BY s.id
     HAVING COUNT(DISTINCT se.entity_canonical) = $${entities.length + 3}
        AND COUNT(DISTINCT se.entity_canonical)
          = (SELECT COUNT(*) FROM session_entities x WHERE x.session_id = s.id)
      ORDER BY s.started_at DESC, s.id DESC
      LIMIT 1`,
    [newId, tc.param, ...entities, entities.length, startedAt],
  );
  return res.rows[0]?.id ?? null;
}

export class PgSessionStore implements SessionStore {
  // `pool` is public-readonly so PG-native sibling helpers (actions-log Pg
  // functions) can share the same connection pool. See docs/plans/2026-05-31-pg-adapter.md.
  constructor(readonly pool: Pool) {}

  // Keyed by tenantId — see SqliteSessionStore's identical cache for the
  // tenancy rationale (program spec §4.6 hardening 1).
  private overlayCache = new Map<string, { overlay: ActionOverlay; at: number }>();

  invalidateOverlayCache(): void {
    this.overlayCache.clear();
  }

  private async overlay(tenantId: string): Promise<ActionOverlay> {
    // TTL backstop: explicit invalidation covers the daemon's own writers; the
    // 30s expiry bounds staleness if another process ever writes actions to
    // this database.
    const cached = this.overlayCache.get(tenantId);
    if (cached !== undefined && Date.now() - cached.at < 30_000) {
      return cached.overlay;
    }
    const overlay = await loadActionOverlayPg(this.pool, tenantId);
    this.overlayCache.set(tenantId, { overlay, at: Date.now() });
    return overlay;
  }

  async getById(tenantId: string, sessionId: string): Promise<Session | null> {
    const tc = tenantClausePg(tenantId, 2);
    const result = await this.pool.query<SessionRow>(
      `SELECT id, runtime, runtime_session_id, started_at, ended_at, duration_min,
              label, summary, status, transcript_kind, transcript_path, body, body_version, workstream_id,
              classifier_provider, classifier_model, classifier_confidence,
              agent_persona, parent_session_id,
              primary_model, total_tokens, skill
       FROM sessions WHERE id = $1 AND ${tc.sql}`,
      [sessionId, tc.param],
    );
    if (!result.rows[0]) return null;
    const [entitiesMap, markersMap, edgesMap, overlay] = await Promise.all([
      this.loadEntities(tenantId, [sessionId]),
      this.loadMarkers([sessionId]),
      this.loadEdges([sessionId]),
      this.overlay(tenantId),
    ]);
    const edges = edgesMap.get(sessionId);
    return rowToSession(result.rows[0], entitiesMap, markersMap, overlay, edges);
  }

  async getByIds(tenantId: string, ids: ReadonlyArray<string>): Promise<ReadonlyArray<Session>> {
    if (ids.length === 0) return [];
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(",");
    const tc = tenantClausePg(tenantId, ids.length + 1);
    const result = await this.pool.query<Omit<SessionRow, "body">>(
      `SELECT id, runtime, runtime_session_id, started_at, ended_at, duration_min,
              label, summary, status, transcript_kind, transcript_path, body_version
       FROM sessions WHERE id IN (${placeholders}) AND ${tc.sql}`,
      [...ids, tc.param],
    );
    if (result.rows.length === 0) return [];
    const foundIds = result.rows.map((r) => r.id);
    const [entitiesMap, markersMap, overlay] = await Promise.all([
      this.loadEntities(tenantId, foundIds),
      this.loadMarkers(foundIds),
      this.overlay(tenantId),
    ]);
    return result.rows.map((r) => rowToSession({ ...r, body: null }, entitiesMap, markersMap, overlay));
  }

  async listByDateRange(tenantId: string, fromIso: string, toIso: string): Promise<ReadonlyArray<Session>> {
    const tc = tenantClausePg(tenantId, 3);
    const result = await this.pool.query<Omit<SessionRow, "body">>(
      `SELECT id, runtime, runtime_session_id, started_at, ended_at, duration_min,
              label, summary, status, transcript_kind, transcript_path, workstream_id
       FROM sessions
       WHERE started_at < $1 AND (ended_at IS NULL OR ended_at >= $2) AND ${tc.sql}
       ORDER BY started_at ASC`,
      [toIso, fromIso, tc.param],
    );
    if (result.rows.length === 0) return [];
    const ids = result.rows.map((r) => r.id);
    const [entitiesMap, markersMap, overlay] = await Promise.all([
      this.loadEntities(tenantId, ids),
      this.loadMarkers(ids),
      this.overlay(tenantId),
    ]);
    return result.rows.map((r) => rowToSession({ ...r, body: null }, entitiesMap, markersMap, overlay));
  }

  async semanticSearch(
    tenantId: string,
    queryVector: Float32Array,
    limit: number,
    opts?: SearchOptions,
  ): Promise<ReadonlyArray<SemanticNeighbor>> {
    const wsIds = opts?.workstreamIds;
    if (wsIds !== undefined && wsIds.length === 0) return [];
    const k = Math.max(1, Math.trunc(limit));
    const vecStr = `[${Array.from(queryVector).join(",")}]`;
    const statusFilter =
      opts?.includeSuperseded === true
        ? "s.status != 'replaced'"
        : "s.status NOT IN ('superseded', 'replaced')";
    const params: unknown[] = [vecStr];
    let wsClause = "";
    if (wsIds?.length) {
      params.push(wsIds);
      wsClause = `AND s.workstream_id = ANY($${params.length}::text[])`;
    }
    // Tenant filter is applied in the id-resolution join against `sessions`
    // (program spec §4.3, vector-path rule) — the `<->` KNN scan over
    // session_embedding_chunks has no tenant column of its own.
    if (opts?.property !== undefined) {
      params.push(opts.property);
      wsClause += ` AND (EXISTS (SELECT 1 FROM facts pf WHERE pf.source_session_id = s.id AND pf.tenant_id = s.tenant_id AND pf.property_slug = $${params.length}) OR EXISTS (SELECT 1 FROM session_properties sp WHERE sp.session_id = s.id AND sp.tenant_id = s.tenant_id AND sp.property_slug = $${params.length}))`;
    }
    const tc = tenantClausePg(tenantId, params.length + 1, "s.tenant_id");
    params.push(tc.param);
    const limitParam = `$${params.length + 1}`;
    params.push(k);
    const result = await this.pool.query<{
      session_id: string;
      distance: number;
      chunk_idx: number;
      status: string;
    }>(
      `SELECT * FROM (SELECT DISTINCT ON (sec.session_id) sec.session_id, sec.embedding <-> $1::vector AS distance, sec.chunk_idx, s.status
       FROM session_embedding_chunks sec
       JOIN sessions s ON s.id = sec.session_id
       WHERE ${tc.sql} ${wsClause}
       AND ${statusFilter}
       ORDER BY sec.session_id, distance, sec.chunk_idx, sec.chunk_id) nearest
       ORDER BY distance, session_id COLLATE "C"
       LIMIT ${limitParam}`,
      params,
    );
    return result.rows.map((r) => ({ sessionId: r.session_id, distance: r.distance, chunkIndex: r.chunk_idx }));
  }

  async keywordSearch(
    tenantId: string,
    query: string,
    limit: number,
    opts?: SearchOptions,
  ): Promise<ReadonlyArray<KeywordNeighbor>> {
    const wsIds = opts?.workstreamIds;
    if (wsIds !== undefined && wsIds.length === 0) return [];
    const terms = tokenize(query).map(sanitizeTsToken).filter(Boolean);
    if (terms.length === 0) return [];
    const tsQuery = terms.join(" OR ");
    const k = Math.max(1, Math.trunc(limit));
    const statusFilter =
      opts?.includeSuperseded === true
        ? "status != 'replaced'"
        : "status NOT IN ('superseded', 'replaced')";
    const params: unknown[] = [tsQuery];
    let wsClause = "";
    if (wsIds?.length) {
      params.push(wsIds);
      wsClause = `AND workstream_id = ANY($${params.length}::text[])`;
    }
    if (opts?.property !== undefined) {
      params.push(opts.property);
      wsClause += ` AND (EXISTS (SELECT 1 FROM facts pf WHERE pf.source_session_id = sessions.id AND pf.tenant_id = sessions.tenant_id AND pf.property_slug = $${params.length}) OR EXISTS (SELECT 1 FROM session_properties sp WHERE sp.session_id = sessions.id AND sp.tenant_id = sessions.tenant_id AND sp.property_slug = $${params.length}))`;
    }
    const tc = tenantClausePg(tenantId, params.length + 1);
    params.push(tc.param);
    params.push(k);
    const limitParam = `$${params.length}`;
    const result = await this.pool.query<{ session_id: string; score: number }>(
      `SELECT id AS session_id,
              ts_rank_cd(fts_vector, websearch_to_tsquery('english', $1)) AS score
       FROM sessions
       WHERE fts_vector @@ websearch_to_tsquery('english', $1)
         AND ${statusFilter}
         ${wsClause}
         AND ${tc.sql}
       ORDER BY score DESC
       LIMIT ${limitParam}`,
      params,
    );
    return result.rows.map((r) => ({ sessionId: r.session_id, score: r.score }));
  }

  async resolveSuccessors(tenantId: string, ids: ReadonlyArray<string>): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(",");
    const tc = tenantClausePg(tenantId, ids.length + 1, "s.tenant_id");
    const result = await this.pool.query<{ from_session: string; to_session: string }>(
      `SELECT se.from_session, se.to_session
       FROM session_edges se
       JOIN sessions s ON s.id = se.to_session
       WHERE se.kind = 'supersedes' AND se.to_session IN (${placeholders}) AND ${tc.sql}`,
      [...ids, tc.param],
    );
    const out = new Map<string, string>();
    for (const r of result.rows) out.set(r.to_session, r.from_session);
    return out;
  }

  async updateStatus(tenantId: string, sessionId: string, status: SessionStatus): Promise<void> {
    if (status === "idle") {
      throw new Error("Cannot persist derived status 'idle' — only active/closed/superseded");
    }
    const tc = tenantClausePg(tenantId, 3);
    await this.pool.query(
      `UPDATE sessions SET status = $1, updated_at = NOW() WHERE id = $2 AND ${tc.sql}`,
      [status, sessionId, tc.param],
    );
  }

  async markSuperseded(tenantId: string, predecessorId: string, successorId: string): Promise<void> {
    if (predecessorId === successorId) {
      throw new Error("A session cannot supersede itself");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const predExistsTc = tenantClausePg(tenantId, 2);
      const predExists = await client.query<{ c: string }>(
        `SELECT COUNT(*) AS c FROM sessions WHERE id = $1 AND ${predExistsTc.sql}`, [predecessorId, predExistsTc.param],
      );
      if (Number(predExists.rows[0]?.c) === 0) {
        throw new Error(`predecessor session ${predecessorId} not found`);
      }
      const succExistsTc = tenantClausePg(tenantId, 2);
      const succExists = await client.query<{ c: string }>(
        `SELECT COUNT(*) AS c FROM sessions WHERE id = $1 AND ${succExistsTc.sql}`, [successorId, succExistsTc.param],
      );
      if (Number(succExists.rows[0]?.c) === 0) {
        throw new Error(`successor session ${successorId} not found`);
      }
      // Cycle guard. Edges read (from, to) = "from supersedes/replaces to". We
      // are about to insert (successor, predecessor). A cycle closes if the
      // predecessor can already reach the successor by following either edge
      // kind — then the new edge would loop back. Walk from→to over the union
      // of both supersedence relations starting at the predecessor.
      const seen = new Set<string>([predecessorId]);
      let frontier = [predecessorId];
      for (let depth = 0; depth < 100 && frontier.length > 0; depth++) {
        const children = await client.query<{ to_session: string }>(
          `SELECT to_session FROM session_edges WHERE from_session = ANY($1) AND kind IN ('supersedes', 'replaces')`,
          [frontier],
        );
        const next: string[] = [];
        for (const { to_session } of children.rows) {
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
        frontier = next;
      }
      await client.query(
        `DELETE FROM session_edges WHERE to_session = $1 AND kind = 'supersedes' AND from_session != $2`,
        [predecessorId, successorId],
      );
      await client.query(
        `INSERT INTO session_edges (from_session, to_session, kind)
         VALUES ($1, $2, 'supersedes')
         ON CONFLICT DO NOTHING`,
        [successorId, predecessorId],
      );
      const statusTc = tenantClausePg(tenantId, 2);
      await client.query(
        `UPDATE sessions SET status = 'superseded', updated_at = NOW() WHERE id = $1 AND ${statusTc.sql}`,
        [predecessorId, statusTc.param],
      );

      // Cascade supersedence to facts in a single correlated UPDATE, scoped to
      // the caller's tenant on both sides of the join.
      const sTc = tenantClausePg(tenantId, 3, "s.tenant_id");
      const pTc = tenantClausePg(tenantId, 3, "p.tenant_id");
      const cascadeSQL = `
        UPDATE facts AS p
        SET superseded_by = (
          SELECT s.id FROM facts s
          WHERE s.source_session_id = $2
            AND s.subject = p.subject
            AND s.predicate = p.predicate
            AND s.property_slug IS NOT DISTINCT FROM p.property_slug
            AND s.superseded_by IS NULL
            AND ${sTc.sql}
          LIMIT 1
        )
        WHERE p.source_session_id = $1
          AND ${pTc.sql}
          AND EXISTS (
            SELECT 1 FROM facts s
            WHERE s.source_session_id = $2
              AND s.subject = p.subject
              AND s.predicate = p.predicate
            AND s.property_slug IS NOT DISTINCT FROM p.property_slug
              AND s.superseded_by IS NULL
              AND ${sTc.sql}
          )
      `;
      const cascaded = await client.query<{ id: string }>(
        cascadeSQL + " RETURNING p.id",
        [predecessorId, successorId, sTc.param],
      );
      const cascadedIds = cascaded.rows.map((r) => r.id);
      if (cascadedIds.length > 0) {
        await client.query("DELETE FROM fact_embeddings WHERE fact_id = ANY($1)", [cascadedIds]);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Every stored session of one runtime with the transcript it was read from. */
  async sessionSources(tenantId: string, runtime: string): Promise<ReadonlyArray<{ id: string; path: string }>> {
    const tc = tenantClausePg(tenantId, 2);
    const result = await this.pool.query<{ id: string; path: string }>(
      `SELECT id, transcript_path AS path FROM sessions WHERE runtime = $1 AND transcript_path IS NOT NULL AND ${tc.sql}`,
      [runtime, tc.param],
    );
    return result.rows;
  }

  /** Erase a session and everything learned from it. Mirrors SqliteSessionStore.deleteSession. */
  async deleteSession(tenantId: string, id: string): Promise<boolean> {
    const tc = tenantClausePg(tenantId, 2);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(`SELECT 1 FROM sessions WHERE id = $1 AND ${tc.sql} FOR UPDATE`, [id, tc.param]);
      if (found.rowCount === 0) {
        await client.query("ROLLBACK");
        return false;
      }
      const entities = await client.query<{ name: string }>(
        `SELECT entity_canonical AS name FROM session_entities WHERE session_id = $1 AND ${tc.sql}`, [id, tc.param],
      );
      await client.query("UPDATE entity_variants SET source_session_id = NULL WHERE source_session_id = $1", [id]);
      await client.query("UPDATE entities SET first_seen_session = NULL WHERE first_seen_session = $1", [id]);
      await client.query("UPDATE entities SET last_seen_session = NULL WHERE last_seen_session = $1", [id]);
      // Every vector table cascades from its owner on this backend.
      for (const table of ["code_exemplars", "writing_samples", "signals", "sessions"] as const) {
        const owner = table === "sessions" ? "id" : "session_id";
        await client.query(`DELETE FROM ${table} WHERE ${owner} = $1 AND ${tc.sql}`, [id, tc.param]);
      }
      const names = entities.rows.map((r) => r.name);
      await client.query(
        `UPDATE entities SET session_count = (SELECT COUNT(*) FROM session_entities s WHERE s.tenant_id = entities.tenant_id AND s.entity_canonical = entities.canonical) WHERE canonical = ANY($1) AND ${tc.sql}`,
        [names, tc.param],
      );
      await client.query(
        `DELETE FROM entities WHERE canonical = ANY($1) AND ${tc.sql} AND status = 'candidate' AND session_count = 0
           AND NOT EXISTS (SELECT 1 FROM workstream_entities w WHERE w.tenant_id = entities.tenant_id AND w.entity_canonical = entities.canonical)`,
        [names, tc.param],
      );
      await client.query("DELETE FROM adapter_state WHERE session_id = $1", [id]);
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getSessionScopeById(tenantId: string, id: string): Promise<string | null> {
    const tc = tenantClausePg(tenantId, 2);
    const r = await this.pool.query<{ scope: string | null }>(
      `SELECT scope FROM sessions WHERE id = $1 AND ${tc.sql}`, [id, tc.param],
    );
    return r.rows[0]?.scope ?? null;
  }

  async setWorkstreamBinding(tenantId: string, sessionId: string, workstreamId: string | null, source: import("@core/workstream/model.js").BindingSource | null, confidence: number | null): Promise<void> {
    const tc = tenantClausePg(tenantId, 5);
    await this.pool.query(
      `UPDATE sessions SET workstream_id = $1, binding_source = $2, binding_confidence = $3, updated_at = NOW() WHERE id = $4 AND ${tc.sql}`,
      [workstreamId, source, confidence, sessionId, tc.param],
    );
  }

  async listSessionIdsByWorkstreams(tenantId: string, workstreamIds: ReadonlyArray<string>): Promise<ReadonlyArray<string>> {
    if (workstreamIds.length === 0) return [];
    const ph = workstreamIds.map((_, i) => `$${i + 1}`).join(",");
    const tc = tenantClausePg(tenantId, workstreamIds.length + 1);
    const r = await this.pool.query<{ id: string }>(
      `SELECT id FROM sessions WHERE workstream_id IN (${ph}) AND ${tc.sql} ORDER BY started_at ASC`, [...workstreamIds, tc.param],
    );
    return r.rows.map((row) => row.id);
  }

  async getEntities(tenantId: string, sessionId: string): Promise<ReadonlyArray<string>> {
    return (await this.loadEntities(tenantId, [sessionId])).get(sessionId) ?? [];
  }

  async getWorkstreamIds(tenantId: string, sessionIds: ReadonlyArray<string>): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (sessionIds.length === 0) return out;
    const ph = sessionIds.map((_, i) => `$${i + 1}`).join(",");
    const tc = tenantClausePg(tenantId, sessionIds.length + 1);
    const result = await this.pool.query<{ id: string; workstream_id: string | null }>(
      `SELECT id, workstream_id FROM sessions WHERE id IN (${ph}) AND ${tc.sql}`, [...sessionIds, tc.param],
    );
    for (const r of result.rows) out.set(r.id, r.workstream_id);
    return out;
  }

  async recentWrites(tenantId: string, limit: number): Promise<RecentWrite[]> {
    const tc = tenantClausePg(tenantId, 2);
    const result = await this.pool.query<Omit<RecentWrite, "entities">>(
      `SELECT id, runtime, label, summary, created_at AS "createdAt"
       FROM sessions WHERE ${tc.sql} ORDER BY created_at DESC LIMIT $1`,
      [limit, tc.param],
    );
    if (result.rows.length === 0) return [];
    const ids = result.rows.map((r) => r.id);
    const entTc = tenantClausePg(tenantId, 2);
    const entityResult = await this.pool.query<{ session_id: string; entity_canonical: string }>(
      `SELECT session_id, entity_canonical
       FROM session_entities
       WHERE session_id = ANY($1) AND ${entTc.sql}
       ORDER BY entity_canonical`,
      [ids, entTc.param],
    );
    const byId = new Map<string, string[]>();
    for (const e of entityResult.rows) {
      const list = byId.get(e.session_id);
      if (list) list.push(e.entity_canonical);
      else byId.set(e.session_id, [e.entity_canonical]);
    }
    return result.rows.map((r) => ({ ...r, entities: byId.get(r.id) ?? [] }));
  }

  async recentMarkers(tenantId: string, limit: number): Promise<RecentMarker[]> {
    const tc = tenantClausePg(tenantId, 2, "s.tenant_id");
    const result = await this.pool.query<RecentMarker>(
      `SELECT m.session_id AS "sessionId", m.kind, m.text, s.label, s.created_at AS "createdAt"
       FROM markers m
       JOIN sessions s ON s.id = m.session_id
       WHERE ${tc.sql}
       ORDER BY s.created_at DESC, m.position ASC
       LIMIT $1`,
      [limit, tc.param],
    );
    return result.rows;
  }

  async insertSession(
    tenantId: string,
    record: IngestRecord,
    embedder: import("@ports/llm-client.js").LLMClient | null = null,
    supersedes: Supersedes | null = null,
    factSink: { factStore: PgFactStore; facts: ReadonlyArray<Fact> } | null = null,
  ): Promise<void> {
    record = { ...record, body: record.body === null ? null : persistedText(record.body) };
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO sessions (
           id, runtime, runtime_session_id, started_at, ended_at, duration_min,
           label, summary, body, status, transcript_kind, transcript_path,
           transcript_offset, transcript_length,
           classifier_provider, classifier_model, classifier_confidence,
           scope, agent_persona, parent_session_id,
           primary_model, total_tokens, skill, tenant_id, body_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
         ON CONFLICT (id) DO UPDATE SET
           ended_at = EXCLUDED.ended_at,
           duration_min = EXCLUDED.duration_min,
           label = EXCLUDED.label,
           summary = EXCLUDED.summary,
           body = EXCLUDED.body,
           body_version = EXCLUDED.body_version,
           status = EXCLUDED.status,
           classifier_provider = EXCLUDED.classifier_provider,
           classifier_model = EXCLUDED.classifier_model,
           classifier_confidence = EXCLUDED.classifier_confidence,
           scope = COALESCE(EXCLUDED.scope, sessions.scope),
           agent_persona = COALESCE(EXCLUDED.agent_persona, sessions.agent_persona),
           parent_session_id = COALESCE(EXCLUDED.parent_session_id, sessions.parent_session_id),
           primary_model = COALESCE(EXCLUDED.primary_model, sessions.primary_model),
           total_tokens = COALESCE(EXCLUDED.total_tokens, sessions.total_tokens),
           skill = COALESCE(EXCLUDED.skill, sessions.skill),
           updated_at = NOW()`,
        [
          record.id, record.runtime, record.runtimeSessionId,
          record.startedAt, record.endedAt, record.durationMin,
          record.label, record.summary, record.body,
          record.status === "idle" ? "active" : record.status,
          record.transcriptKind, record.transcriptPath,
          record.transcriptOffset, record.transcriptLength,
          record.classifier?.provider ?? null,
          record.classifier?.model ?? null,
          record.classifier?.confidence ?? null,
          record.scope,
          record.agentPersona ?? null,
          record.parentSessionId ?? null,
          record.primaryModel ?? null,
          record.totalTokens ?? null,
          record.skill ?? null,
          tenantId,
          record.body === null ? null : bodyVersion(record.body),
        ],
      );
      await client.query("DELETE FROM markers WHERE session_id = $1", [record.id]);
      for (let i = 0; i < record.decisions.length; i++) {
        await client.query(
          "INSERT INTO markers (session_id, kind, text, position) VALUES ($1, 'decision', $2, $3)",
          [record.id, record.decisions[i]!.trim(), i],
        );
      }
      for (let i = 0; i < record.openQuestions.length; i++) {
        await client.query(
          "INSERT INTO markers (session_id, kind, text, position) VALUES ($1, 'open', $2, $3)",
          [record.id, record.openQuestions[i]!.trim(), i],
        );
      }
      // Replace entity-link semantics: delete the session's existing links, then
      // re-insert for the new entity list. Without this, nlm reprocess amplifies
      // stale links (ON CONFLICT DO NOTHING keeps dropped entities forever) and
      // double-counts session_count on every re-ingest pass.
      const rawNewEntities = [...new Set(record.entities.map((e) => e.trim()).filter(Boolean))];
      // Resolve each extracted entity through entity_variants so merged surface
      // forms bind to the canonical instead of resurrecting the retired source.
      const variantTc = tenantClausePg(tenantId, 1);
      const variantRes = await client.query<{ variant: string; canonical: string }>(
        `SELECT variant, canonical FROM entity_variants WHERE ${variantTc.sql} AND variant = ANY($2)`,
        [variantTc.param, rawNewEntities],
      );
      const variantMap = new Map(variantRes.rows.map((r) => [r.variant, r.canonical]));
      const newEntities = rawNewEntities.map((name) => variantMap.get(name) ?? name);
      const oldTc = tenantClausePg(tenantId, 1);
      const oldRes = await client.query<{ entity_canonical: string }>(
        `SELECT entity_canonical FROM session_entities WHERE ${oldTc.sql} AND session_id = $2`,
        [oldTc.param, record.id],
      );
      const oldEntities = new Set(oldRes.rows.map((r) => r.entity_canonical));

      const deleteTc = tenantClausePg(tenantId, 1);
      await client.query(`DELETE FROM session_entities WHERE ${deleteTc.sql} AND session_id = $2`, [deleteTc.param, record.id]);

      for (const name of newEntities) {
        const insertTc = tenantClausePg(tenantId, 1);
        await client.query(
          `INSERT INTO entities (tenant_id, canonical, type, status, source, first_seen_session, last_seen_session, session_count)
           VALUES ($1, $2, 'candidate', 'candidate', 'auto-detected', $3, $3, 0)
           ON CONFLICT (tenant_id, canonical) DO NOTHING`,
          [insertTc.param, name, record.id],
        );
        // Update last_seen for entities newly added to this session; matches prior touch semantics.
        if (!oldEntities.has(name)) {
          const touchTc = tenantClausePg(tenantId, 2);
          await client.query(
            `UPDATE entities SET last_seen_session = $1, updated_at = NOW() WHERE ${touchTc.sql} AND canonical = $3`,
            [record.id, touchTc.param, name],
          );
        }
        await client.query(
          "INSERT INTO session_entities (tenant_id, session_id, entity_canonical) VALUES ($1, $2, $3)",
          [tenantId, record.id, name],
        );
      }

      // Recompute session_count exactly for every entity in (old union new) so
      // counts reflect reality regardless of prior drift.
      const allTouched = [...new Set([...oldEntities, ...newEntities])];
      for (const name of allTouched) {
        const recomputeTc = tenantClausePg(tenantId, 2);
        await client.query(
          `UPDATE entities SET session_count = (SELECT COUNT(*) FROM session_entities WHERE ${recomputeTc.sql} AND entity_canonical = $1), updated_at = NOW() WHERE ${recomputeTc.sql} AND canonical = $1`,
          [name, recomputeTc.param],
        );
      }
      if (supersedes && supersedes.priorSessionId !== record.id) {
        const predecessorStatus = supersedes.kind === "replaces" ? "replaced" : "superseded";
        await client.query(
          `INSERT INTO session_edges (from_session, to_session, kind)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [record.id, supersedes.priorSessionId, supersedes.kind],
        );
        const predStatusTc = tenantClausePg(tenantId, 3);
        await client.query(
          `UPDATE sessions SET status = $1, updated_at = NOW() WHERE id = $2 AND ${predStatusTc.sql}`,
          [predecessorStatus, supersedes.priorSessionId, predStatusTc.param],
        );
      } else {
        const priorId = await findContinuesPredecessorPg(client, tenantId, record.id, record.startedAt, record.entities);
        if (priorId !== null) {
          await client.query(
            `INSERT INTO session_edges (from_session, to_session, kind)
             VALUES ($1, $2, 'continues') ON CONFLICT DO NOTHING`,
            [record.id, priorId],
          );
        }
      }

      // Atomic session+facts ingest on the session's own client. Single source of truth: pg-fact-ingest.ts.
      await new PgPropertyStore(client).attributeSession(tenantId, record);
      if (factSink !== null) {
        await ingestSessionFactsOnClient(client, tenantId, record.id, factSink.facts, record.scope);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    if (embedder) {
      const chunks = chunkSessionText({ label: record.label, summary: record.summary, body: record.body });
      await this.pool.query("DELETE FROM session_embedding_chunks WHERE session_id = $1", [record.id]);
      // A re-ingest re-attempts every chunk, so earlier failures are moot.
      await this.pool.query("DELETE FROM chunk_embed_pending WHERE session_id = $1", [record.id]);
      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const text = chunks[chunkIdx]!;
        if (!text) continue;
        try {
          const { vector } = await embedder.embed(text, "document");
          await this.insertChunkEmbedding(record.id, chunkIdx, vector);
        } catch (err) {
          recordEmbedFailure("chunk");
          await this.markChunkEmbedPending(record.id, chunkIdx, String(err));
          process.stderr.write(`[nlm] embedding chunk failed session=${record.id} chunk=${chunkIdx}: ${String(err)}\n`);
        }
      }

      // Fact embeddings are best-effort and live outside the txn, mirroring the
      // SQLite path. A per-fact embed failure leaves the fact current but
      // semantically unreachable until a future re-ingest.
      if (factSink !== null) {
        for (const fact of await storedBatchWinners(factSink.factStore, tenantId, factSink.facts)) {
          const factText = `${fact.subject} ${fact.predicate} ${fact.value}`.trim();
          if (!factText) continue;
          try {
            const { vector } = await embedder.embed(factText, "document");
            await factSink.factStore.upsertEmbedding(tenantId, fact.id, vector);
          } catch (err) {
            // Tolerated; the fact row stays current and is queued for the daemon
            // sweep (bookkeeping is best-effort: the sweep also finds drops by absence).
            recordEmbedFailure("fact");
            await factSink.factStore.markEmbedPending(fact.id, String(err)).catch(() => {});
            process.stderr.write(`[nlm] embedding fact failed fact=${fact.id}: ${String(err)}\n`);
          }
        }
      }
    }
  }

  async insertSessionForTest(session: Session, tenantId: string = DEFAULT_TEAM_ID): Promise<void> {
    const status: SessionStatus = session.status === "idle" ? "active" : session.status;
    await this.pool.query(
      `INSERT INTO sessions (id, runtime, runtime_session_id, started_at, ended_at,
         duration_min, label, summary, body, status, transcript_kind, transcript_path, tenant_id, body_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        session.id, session.runtime, session.runtimeSessionId, session.startedAt,
        session.endedAt, session.durationMin, session.label, session.summary,
        persistedText(session.body), status, session.transcriptKind, session.transcriptPath, tenantId, bodyVersion(session.body),
      ],
    );
    for (const e of session.entities) {
      await this.pool.query(
        "INSERT INTO entities (tenant_id, canonical, type, status) VALUES ($1, $2, 'candidate', 'active') ON CONFLICT DO NOTHING",
        [tenantId, e],
      );
      await this.pool.query(
        "INSERT INTO session_entities (tenant_id, session_id, entity_canonical) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [tenantId, session.id, e],
      );
    }
    for (let i = 0; i < session.decisions.length; i++) {
      await this.pool.query(
        "INSERT INTO markers (session_id, kind, text, position) VALUES ($1, 'decision', $2, $3)",
        [session.id, session.decisions[i], i],
      );
    }
    for (let i = 0; i < session.open.length; i++) {
      await this.pool.query(
        "INSERT INTO markers (session_id, kind, text, position) VALUES ($1, 'open', $2, $3)",
        [session.id, session.open[i], i],
      );
    }
  }

  /** PG counterpart of SqliteSessionStore.listBackfillCandidates. */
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
  async insertChunkEmbedding(sessionId: string, chunkIdx: number, vector: Float32Array, ifTextIs?: string): Promise<boolean> {
    const vecStr = `[${Array.from(vector).join(",")}]`;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (ifTextIs !== undefined) {
        // Row lock: a concurrent re-ingest's pending delete waits for this txn.
        const pending = await client.query(
          "SELECT 1 FROM chunk_embed_pending WHERE session_id = $1 AND chunk_idx = $2 FOR UPDATE",
          [sessionId, chunkIdx],
        );
        if (pending.rows.length === 0 || (await this.chunkText(sessionId, chunkIdx)) !== ifTextIs) {
          await client.query("ROLLBACK");
          return false;
        }
      }
      // A concurrent re-ingest may have mapped this chunk while the vector was
      // being computed; a second vector would be a stale duplicate.
      const mapped = await client.query("SELECT 1 FROM session_chunk_map WHERE session_id = $1 AND chunk_idx = $2", [sessionId, chunkIdx]);
      if (mapped.rows.length === 0) {
        const ins = await client.query<{ chunk_id: number }>(
          `INSERT INTO session_embedding_chunks (session_id, chunk_idx, embedding)
           VALUES ($1, $2, $3::vector) RETURNING chunk_id`,
          [sessionId, chunkIdx, vecStr],
        );
        await client.query(
          "INSERT INTO session_chunk_map (chunk_id, session_id, chunk_idx) VALUES ($1, $2, $3)",
          [ins.rows[0]!.chunk_id, sessionId, chunkIdx],
        );
      }
      await client.query("DELETE FROM chunk_embed_pending WHERE session_id = $1 AND chunk_idx = $2", [sessionId, chunkIdx]);
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** T3333 outage defer: reschedule without spending an attempt. */
  async deferChunkEmbedPending(sessionId: string, chunkIdx: number, error: string, now: Date = new Date()): Promise<void> {
    await this.pool.query(
      `UPDATE chunk_embed_pending SET last_error = $3,
         next_attempt_at = $4::timestamptz
           + LEAST(interval '1 minute' * power(2, attempts), interval '6 hours')
       WHERE session_id = $1 AND chunk_idx = $2`,
      [sessionId, chunkIdx, error.slice(0, 300), now.toISOString()],
    );
  }

  /** See SqliteSessionStore.markChunkEmbedPending: 1 min backoff doubling to a 6 h cap. */
  async markChunkEmbedPending(sessionId: string, chunkIdx: number, error: string, now: Date = new Date()): Promise<void> {
    // created_at is first-enqueue time: passed on insert, preserved by the
    // conflict clause (a retry never rejuvenates the row). Pre-migration
    // rows keep NULL and read as unknown (T1769).
    await this.pool.query(
      `INSERT INTO chunk_embed_pending (session_id, chunk_idx, attempts, last_error, next_attempt_at, created_at)
       SELECT $1, $2, 1, $3, $4::timestamptz + interval '1 minute', $4::timestamptz WHERE EXISTS (SELECT 1 FROM sessions WHERE id = $1)
       ON CONFLICT (session_id, chunk_idx) DO UPDATE SET
         attempts = chunk_embed_pending.attempts + 1,
         last_error = EXCLUDED.last_error,
         next_attempt_at = $4::timestamptz
           + LEAST(interval '1 minute' * power(2, chunk_embed_pending.attempts), interval '6 hours')`,
      [sessionId, chunkIdx, error.slice(0, 300), now.toISOString()],
    );
  }

  async listChunksDueForEmbedding(limit: number, now: Date = new Date()): Promise<ReadonlyArray<ChunkRef>> {
    const res = await this.pool.query<{ session_id: string; chunk_idx: number }>(
      `SELECT p.session_id, p.chunk_idx FROM chunk_embed_pending p
       WHERE p.attempts < $1 AND p.next_attempt_at <= $2
         AND NOT EXISTS (SELECT 1 FROM session_chunk_map m
                         WHERE m.session_id = p.session_id AND m.chunk_idx = p.chunk_idx)
       ORDER BY p.next_attempt_at LIMIT $3`,
      [MAX_CHUNK_EMBED_ATTEMPTS, now.toISOString(), limit],
    );
    return res.rows.map((r) => ({ sessionId: r.session_id, chunkIdx: r.chunk_idx }));
  }

  /** See SqliteSessionStore.listExhaustedChunkEmbeds — same shape on the PG store. */
  async listExhaustedChunkEmbeds(tenantId: string, limit: number, sessionId?: string): Promise<ReadonlyArray<StuckChunk>> {
    const tc = tenantClausePg(tenantId, 2, "s.tenant_id");
    const params: unknown[] = [MAX_CHUNK_EMBED_ATTEMPTS, tc.param];
    let sessionFilter = "";
    if (sessionId !== undefined) {
      params.push(sessionId);
      sessionFilter = `AND p.session_id = $${params.length}`;
    }
    params.push(limit);
    const res = await this.pool.query<{ session_id: string; chunk_idx: number; attempts: number; last_error: string | null }>(
      `SELECT p.session_id, p.chunk_idx, p.attempts, p.last_error
       FROM chunk_embed_pending p
       JOIN sessions s ON s.id = p.session_id
       WHERE p.attempts >= $1 AND ${tc.sql}
         AND NOT EXISTS (SELECT 1 FROM session_chunk_map m
                         WHERE m.session_id = p.session_id AND m.chunk_idx = p.chunk_idx)
         ${sessionFilter}
       ORDER BY p.attempts DESC, p.session_id, p.chunk_idx LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => ({ sessionId: r.session_id, chunkIdx: r.chunk_idx, attempts: r.attempts, lastError: r.last_error }));
  }

  /** See SqliteSessionStore.requeueExhaustedChunkEmbeds — one statement, so the bound holds. */
  async requeueExhaustedChunkEmbeds(tenantId: string, limit: number, now: Date, sessionId?: string): Promise<number> {
    const tc = tenantClausePg(tenantId, 3, "s.tenant_id");
    const params: unknown[] = [now.toISOString(), MAX_CHUNK_EMBED_ATTEMPTS, tc.param];
    let sessionFilter = "";
    if (sessionId !== undefined) {
      params.push(sessionId);
      // Inside the bounded subquery, never next to the outer join: after LIMIT
      // a session that sorts earlier fills the window and the scoped run
      // silently requeues nothing.
      sessionFilter = `AND p2.session_id = $${params.length}`;
    }
    params.push(limit);
    const res = await this.pool.query(
      `UPDATE chunk_embed_pending p SET attempts = 0, next_attempt_at = $1::timestamptz
       FROM (
         SELECT p2.session_id, p2.chunk_idx
         FROM chunk_embed_pending p2
         JOIN sessions s ON s.id = p2.session_id
         WHERE p2.attempts >= $2 AND ${tc.sql}
           AND NOT EXISTS (SELECT 1 FROM session_chunk_map m
                           WHERE m.session_id = p2.session_id AND m.chunk_idx = p2.chunk_idx)
           ${sessionFilter}
         ORDER BY p2.attempts DESC, p2.session_id, p2.chunk_idx LIMIT $${params.length}
       ) c
       WHERE p.session_id = c.session_id AND p.chunk_idx = c.chunk_idx AND p.attempts >= $2`,
      params,
    );
    return res.rowCount ?? 0;
  }

  /** The text of one chunk of a session as ingest would chunk it now; null when it no longer exists. */
  async chunkText(sessionId: string, chunkIdx: number): Promise<string | null> {
    const res = await this.pool.query<{ label: string | null; summary: string | null; body: string | null }>(
      "SELECT label, summary, body FROM sessions WHERE id = $1",
      [sessionId],
    );
    const row = res.rows[0];
    return row ? chunkSessionText(row)[chunkIdx] || null : null;
  }

  async clearChunkEmbedPending(sessionId: string, chunkIdx: number): Promise<void> {
    await this.pool.query("DELETE FROM chunk_embed_pending WHERE session_id = $1 AND chunk_idx = $2", [sessionId, chunkIdx]);
  }

  async listBackfillCandidates(tenantId: string, filter: BackfillCandidateFilter): Promise<BackfillCandidate[]> {
    const params: unknown[] = [filter.cutoff];
    let fromClause = "";
    if (filter.from) { params.push(filter.from); fromClause = `AND s.id > $${params.length}`; }
    // facts.tenant_id is always stamped to match its source_session_id's
    // session tenant (every write site stamps both together), so scoping by
    // source_session_id = s.id against an already tenant-filtered `s` is
    // already sufficient. The f.tenant_id = s.tenant_id condition below is
    // defense in depth (guard test C4 permits column-to-column tenant
    // equality as a join form).
    const existingFactsClause = filter.reprocess
      ? ""
      : "AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_session_id = s.id AND f.tenant_id = s.tenant_id)";
    const tc = tenantClausePg(tenantId, params.length + 1, "s.tenant_id");
    params.push(tc.param);
    const result = await this.pool.query<{ id: string; started_at: string; body: string | null }>(
      `SELECT s.id, s.started_at, s.body FROM sessions s
       WHERE s.started_at < $1 AND s.body IS NOT NULL AND length(s.body) > 0
         ${existingFactsClause}
         ${fromClause}
         AND ${tc.sql}
       ORDER BY s.started_at ASC, s.id ASC`,
      params,
    );
    return result.rows.map((r) => ({ id: r.id, startedAt: r.started_at, body: r.body }));
  }

  /** PG counterpart of SqliteSessionStore.insertFactsForSession — writes facts
   *  for an EXISTING session row (deterministic supersedence + best-effort
   *  embeddings) in one transaction. Used by the fact backfill. */
  async insertFactsForSession(
    tenantId: string,
    sessionId: string,
    factStore: PgFactStore,
    facts: ReadonlyArray<Fact>,
    embedder: import("@ports/llm-client.js").LLMClient | null = null,
  ): Promise<void> {
    const sessionScope = await this.getSessionScopeById(tenantId, sessionId);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const sourceTc = tenantClausePg(tenantId, 2);
      const source = (await client.query<{ body: string | null }>(
        `SELECT body FROM sessions WHERE id = $1 AND ${sourceTc.sql} FOR UPDATE`, [sessionId, sourceTc.param])).rows[0];
      if (!source) throw new Error(`Session ${sessionId} not found`);
      const updateTc = tenantClausePg(tenantId, 3);
      await client.query(`UPDATE sessions SET body_version = $1 WHERE id = $2 AND ${updateTc.sql}`,
        [source.body === null ? null : bodyVersion(source.body), sessionId, updateTc.param]);
      await ingestSessionFactsOnClient(client, tenantId, sessionId, facts, sessionScope);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    if (embedder) {
      for (const fact of await storedBatchWinners(factStore, tenantId, facts)) {
        const factText = `${fact.subject} ${fact.predicate} ${fact.value}`.trim();
        if (!factText) continue;
        try {
          const { vector } = await embedder.embed(factText, "document");
          await factStore.upsertEmbedding(tenantId, fact.id, vector);
        } catch (err) {
          // Best-effort; a per-fact embed failure leaves the fact current and
          // queued for the daemon sweep (bookkeeping is best-effort too).
          await factStore.markEmbedPending(fact.id, String(err)).catch(() => {});
        }
      }
    }
  }

  private async loadEntities(tenantId: string, ids: ReadonlyArray<string>): Promise<Map<string, string[]>> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(",");
    const tc = tenantClausePg(tenantId, ids.length + 1);
    const result = await this.pool.query<{ session_id: string; entity_canonical: string }>(
      `SELECT session_id, entity_canonical FROM session_entities
       WHERE session_id IN (${placeholders}) AND ${tc.sql} ORDER BY session_id`,
      [...ids, tc.param],
    );
    const out = new Map<string, string[]>();
    for (const r of result.rows) {
      const list = out.get(r.session_id);
      if (list) list.push(r.entity_canonical);
      else out.set(r.session_id, [r.entity_canonical]);
    }
    return out;
  }

  private async loadMarkers(
    ids: ReadonlyArray<string>,
  ): Promise<Map<string, { decisions: string[]; open: string[] }>> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(",");
    const result = await this.pool.query<{ session_id: string; kind: "decision" | "open"; text: string }>(
      `SELECT session_id, kind, text FROM markers
       WHERE session_id IN (${placeholders}) ORDER BY session_id, position`,
      [...ids],
    );
    const out = new Map<string, { decisions: string[]; open: string[] }>();
    for (const r of result.rows) {
      let bucket = out.get(r.session_id);
      if (!bucket) { bucket = { decisions: [], open: [] }; out.set(r.session_id, bucket); }
      if (r.kind === "decision") bucket.decisions.push(r.text);
      else bucket.open.push(r.text);
    }
    return out;
  }

  private async loadEdges(
    ids: ReadonlyArray<string>,
  ): Promise<Map<string, { supersededBy: string | null; supersedes: string[] }>> {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(",");
    // Both IN clauses reference the same $1..$n placeholders, so bind `ids`
    // once — not twice. (Passing [...ids, ...ids] over-supplies parameters and
    // PG rejects the bind: "supplies N parameters but requires M".)
    const result = await this.pool.query<{ from_session: string; to_session: string }>(
      `SELECT from_session, to_session FROM session_edges
       WHERE kind = 'supersedes'
         AND (from_session IN (${placeholders}) OR to_session IN (${placeholders}))`,
      [...ids],
    );
    const out = new Map<string, { supersededBy: string | null; supersedes: string[] }>();
    for (const id of ids) out.set(id, { supersededBy: null, supersedes: [] });
    for (const r of result.rows) {
      out.get(r.from_session)?.supersedes.push(r.to_session);
      const toEntry = out.get(r.to_session);
      if (toEntry) toEntry.supersededBy = r.from_session;
    }
    return out;
  }
}

function sanitizeTsToken(token: string): string {
  return token.replace(/[&|!():*'<]/g, "");
}

function rowToSession(
  row: SessionRow,
  entitiesById: Map<string, string[]>,
  markersById: Map<string, { decisions: string[]; open: string[] }>,
  overlay: ActionOverlay,
  edges?: { supersededBy: string | null; supersedes: string[] },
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
