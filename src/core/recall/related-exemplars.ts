/**
 * Passive code-exemplar recall: embed the user's task in CodeRankEmbed space
 * and return the nearest captured exemplars as lean pointers for the recall
 * block. Best-effort — any failure yields []. Precision-biased: only matches
 * within maxDistance are returned, capped at k, so the injected block stays
 * relevant and small (the full code is pulled on demand via recall_code).
 */
import type { CodeExemplarStore } from "@ports/code-exemplar-store.js";
import type { CodeEmbedder } from "@ports/code-embedder.js";
import type { RelatedExemplar } from "@shared/types.js";
import { laneHealth } from "@core/health/embedding-lane-state.js";

const DEFAULT_K = 2;
const defaultMaxDistance = () => {
  const value = Number(process.env["NLM_EXEMPLAR_RECALL_MAX_DISTANCE"] ?? "1.0");
  return Number.isFinite(value) && value >= 0 ? value : 1.0;
};

export async function pickRelatedExemplars(
  tenantId: string,
  query: string,
  store: CodeExemplarStore,
  codeEmbedder: CodeEmbedder,
  installScope: string,
  opts: { k?: number; maxDistance?: number; signal?: AbortSignal } = {},
): Promise<RelatedExemplar[]> {
  const k = opts.k ?? DEFAULT_K;
  const maxDistance = opts.maxDistance ?? defaultMaxDistance();
  if (laneHealth("code") === "stale") return [];
  try {
    const { vector } = await codeEmbedder.embed(query, "query", opts.signal);
    const hits = await store.searchByVector(tenantId, vector, { installScope, k });
    return hits
      .filter((h) => h.distance <= maxDistance)
      .slice(0, k)
      .map((h) => ({
        id: h.id,
        outcome: h.outcome,
        lang: h.lang,
        repo: h.repo,
        taskContext: h.taskContext,
        distance: h.distance,
      }));
  } catch {
    return [];
  }
}
