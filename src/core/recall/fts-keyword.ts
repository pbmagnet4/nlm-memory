/**
 * Pure FTS5 keyword helpers shared by the inline path
 * (SqliteSessionStore.keywordSearch) and the T3358 off-loop worker
 * (sqlite-fts-worker). No storage imports: the worker that imports this file
 * must stay light so one-shot spawns do not compile the store module graph.
 */

/**
 * Upper bound on the OR-terms of a single keyword MATCH. Hook recalls send
 * whole prompts as the query, and each term is another FTS5 phrase: 128-256
 * terms cost seconds. A measured constant, so no env knob.
 */
export const KEYWORD_MAX_TERMS = 24;

/**
 * Picks the terms of a deduplicated query for the MATCH expression. At or
 * below the cap the query is passed through untouched; above it the terms in
 * the fewest documents win, ties keeping their query order. A term with no
 * `docFreq` entry has no vocabulary row, so it could not match any document
 * and does not get to spend part of the cap.
 *
 * `terms` must already be lowercased and deduplicated (see `tokenize`).
 */
export function selectRarestKeywordTerms(
  terms: ReadonlyArray<string>,
  docFreq: ReadonlyMap<string, number>,
): string[] {
  if (terms.length <= KEYWORD_MAX_TERMS) return [...terms];
  return terms
    .map((term) => ({ term, doc: docFreq.get(term) }))
    .filter((t): t is { term: string; doc: number } => t.doc !== undefined)
    // Array#sort is stable (ES2019), so equally frequent terms stay in order.
    .sort((a, b) => a.doc - b.doc)
    .slice(0, KEYWORD_MAX_TERMS)
    .map((t) => t.term);
}

/**
 * Builds a safe FTS5 MATCH expression from already-tokenized terms. Each term
 * becomes a double-quoted string literal; literals are OR-joined. Quoting
 * neutralizes FTS5 operators (AND, OR, NEAR, *, parentheses, colon), so raw
 * user input never reaches the MATCH parser. Returns null with no terms.
 */
export function toMatchExpression(terms: ReadonlyArray<string>): string | null {
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

export interface KeywordSearchShape {
  readonly tenantId: string;
  readonly limit: number;
  readonly workstreamIds?: ReadonlyArray<string>;
  readonly includeSuperseded?: boolean;
  readonly property?: string;
}

/**
 * The sessions_fts MATCH statement both the inline store path and the
 * off-loop worker run: BM25 column weights favour label over summary over
 * body, `rank MATCH 'bm25(...)'` configures ranking inside FTS5, and
 * `ORDER BY rank ASC` lets the index return the best matches first. One
 * builder so the two paths can never drift.
 */
export function buildKeywordSearchQuery(
  shape: KeywordSearchShape,
  matchExpr: string,
  tenant: { readonly sql: string; readonly param: string },
): { readonly sql: string; readonly params: ReadonlyArray<string | number> } {
  const k = Math.max(1, Math.trunc(shape.limit));
  const statusFilter =
    shape.includeSuperseded === true
      ? "AND s.status != 'replaced'"
      : "AND s.status NOT IN ('superseded', 'replaced')";
  let wsFilter = "";
  const params: Array<string | number> = [matchExpr];
  if (shape.workstreamIds?.length) {
    wsFilter = `AND s.workstream_id IN (${shape.workstreamIds.map(() => "?").join(",")})`;
    params.push(...shape.workstreamIds);
  }
  if (shape.property !== undefined) {
    wsFilter +=
      " AND (EXISTS (SELECT 1 FROM facts pf WHERE pf.source_session_id = s.id AND pf.tenant_id = s.tenant_id AND pf.property_slug = ?) OR EXISTS (SELECT 1 FROM session_properties sp WHERE sp.session_id = s.id AND sp.tenant_id = s.tenant_id AND sp.property_slug = ?))";
    params.push(shape.property, shape.property);
  }
  params.push(tenant.param);
  params.push(k);
  return {
    sql: `SELECT s.id AS session_id,
                -rank AS score
           FROM sessions_fts
           JOIN sessions s ON s.rowid = sessions_fts.rowid
           WHERE sessions_fts MATCH ?
             AND rank MATCH 'bm25(10.0, 4.0, 1.0)'
             ${statusFilter}
             ${wsFilter}
             AND ${tenant.sql}
           ORDER BY rank ASC
           LIMIT ?`,
    params,
  };
}
