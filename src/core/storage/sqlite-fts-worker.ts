/**
 * T3358 FTS keyword-search worker: same SQL and ranking as
 * SqliteSessionStore.keywordSearch, on a separate read-only connection so the
 * 277-476ms `fts:keyword-search` sync slices leave the daemon's loop.
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { tenantClause } from "@core/tenancy/tenant-clause.js";
import { tokenize } from "@core/recall/tokenize.js";
import { KEYWORD_MAX_TERMS, buildKeywordSearchQuery, selectRarestKeywordTerms, toMatchExpression } from "@core/recall/fts-keyword.js";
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
      // Non-empty `picked` always builds an expression (null only for no terms).
      const matchExpr = toMatchExpression(picked) ?? "";
      const tc = tenantClause(data.tenantId, "s.tenant_id");
      const { sql, params } = buildKeywordSearchQuery(
        {
          tenantId: data.tenantId,
          limit: data.limit,
          ...(wsIds !== undefined ? { workstreamIds: [...wsIds] } : {}),
          ...(data.includeSuperseded !== undefined ? { includeSuperseded: data.includeSuperseded } : {}),
          ...(data.property !== undefined ? { property: data.property } : {}),
        },
        matchExpr,
        tc,
      );
      const rows = opened
        .prepare<unknown[], { session_id: string; score: number }>(sql)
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
