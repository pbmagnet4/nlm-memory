/**
 * T3358 FTS keyword-search worker: same SQL and ranking as
 * SqliteSessionStore.keywordSearch, on a separate read-only connection so the
 * 277-476ms `fts:keyword-search` sync slices leave the daemon's loop.
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { tenantClause } from "@core/tenancy/tenant-clause.js";
import { tokenize } from "@core/recall/tokenize.js";
import { KEYWORD_MAX_TERMS, selectRarestKeywordTerms } from "./sqlite-session-store.js";
import type { KeywordSearchWorkerData } from "./sqlite-fts-offloop.js";
import type { KeywordNeighbor } from "@ports/session-store.js";

type KeywordSearchOffLoopReply = { readonly neighbors: ReadonlyArray<KeywordNeighbor> } | { readonly error: string };

let db: Database.Database | null = null;
let reply: KeywordSearchOffLoopReply;
try {
  const data = workerData as KeywordSearchWorkerData;
  const opened = new Database(data.dbPath, { readonly: true, fileMustExist: true });
  db = opened;
  opened.pragma("query_only = ON");

  const wsIds = data.workstreamIds;
  if (wsIds !== undefined && wsIds.length === 0) {
    reply = { neighbors: [] };
  } else {
    const terms = [...new Set(tokenize(data.query))];
    let picked: ReadonlyArray<string> = terms;
    if (terms.length > KEYWORD_MAX_TERMS) {
      const stmt = opened.prepare<[string], { doc: number }>(
        "SELECT doc FROM sessions_fts_vocab WHERE term = ?",
      );
      const docFreq = new Map<string, number>();
      for (const term of terms) {
        const row = stmt.get(term);
        if (row !== undefined) docFreq.set(term, row.doc);
      }
      picked = selectRarestKeywordTerms(terms, docFreq);
    }
    if (picked.length === 0) {
      reply = { neighbors: [] };
    } else {
      const matchExpr = picked.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
      const k = Math.max(1, Math.trunc(data.limit));
      const statusFilter =
        data.includeSuperseded === true
          ? "AND s.status != 'replaced'"
          : "AND s.status NOT IN ('superseded', 'replaced')";
      const tc = tenantClause(data.tenantId, "s.tenant_id");
      let wsFilter = "";
      const params: unknown[] = [matchExpr];
      if (wsIds?.length) {
        wsFilter = `AND s.workstream_id IN (${wsIds.map(() => "?").join(",")})`;
        params.push(...wsIds);
      }
      if (data.property !== undefined) {
        wsFilter +=
          " AND (EXISTS (SELECT 1 FROM facts pf WHERE pf.source_session_id = s.id AND pf.tenant_id = s.tenant_id AND pf.property_slug = ?) OR EXISTS (SELECT 1 FROM session_properties sp WHERE sp.session_id = s.id AND sp.tenant_id = s.tenant_id AND sp.property_slug = ?))";
        params.push(data.property, data.property);
      }
      params.push(tc.param);
      params.push(k);
      const rows = opened
        .prepare<unknown[], { session_id: string; score: number }>(
          `SELECT s.id AS session_id,
                -rank AS score
           FROM sessions_fts
           JOIN sessions s ON s.rowid = sessions_fts.rowid
           WHERE sessions_fts MATCH ?
             AND rank MATCH 'bm25(10.0, 4.0, 1.0)'
             ${statusFilter}
             ${wsFilter}
             AND ${tc.sql}
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(...params);
      reply = { neighbors: rows.map((r) => ({ sessionId: r.session_id, score: r.score })) };
    }
  }
} catch (e) {
  reply = { error: e instanceof Error ? e.message : String(e) };
} finally {
  try {
    db?.close();
  } catch {
    // Close is best-effort: the reply below already carries the outcome.
  }
}
parentPort!.postMessage(reply);
