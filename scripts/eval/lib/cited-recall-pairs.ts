interface CitationRow {
  ts: string;
  cited_id: string;
  backfill?: boolean;
}

interface QueryRow {
  ts: string;
  source: string;
  query: string;
  returned_ids: readonly string[];
}

const WINDOW_MS = 30 * 60 * 1000;

export function buildCitedRecallPairs(citations: readonly CitationRow[], queries: readonly QueryRow[]) {
  const eligibleQueries = queries
    .filter((row) => row?.source === "mcp" && typeof row.query === "string" &&
      row.query.trim() && Array.isArray(row.returned_ids))
    .map((row) => ({ row, time: Date.parse(row.ts) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => a.time - b.time);
  const eligibleCitations = citations
    .filter((row) => row && !row.backfill && typeof row.cited_id === "string" && row.cited_id)
    .map((row) => ({ id: row.cited_id, time: Date.parse(row.ts) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => a.time - b.time);

  const pairs: { query: string; citedId: string }[] = [];
  const seen = new Set<string>();
  const latestById = new Map<string, { query: string; time: number }>();
  let cursor = 0;
  for (const citation of eligibleCitations) {
    while (cursor < eligibleQueries.length && eligibleQueries[cursor]!.time <= citation.time) {
      const { row, time } = eligibleQueries[cursor++]!;
      const match = { query: row.query, time };
      for (const id of row.returned_ids) latestById.set(id, match);
    }
    const match = latestById.get(citation.id);
    if (!match || citation.time - match.time > WINDOW_MS) continue;
    const key = JSON.stringify([match.query, citation.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ query: match.query, citedId: citation.id });
  }
  return pairs;
}
