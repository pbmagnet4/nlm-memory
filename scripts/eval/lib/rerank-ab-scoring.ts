import { scoreOne } from "../../longmemeval/scorer.js";

export function rerankedIds(ids: readonly string[], order: readonly number[]): string[] {
  return [...order.map((index) => ids[index]!), ...ids.slice(order.length)];
}

export function recallAtCutoffs(ids: readonly string[], goldIds: readonly string[]) {
  const score = scoreOne({ returnedIds: ids, goldIds, returnedBodies: [], answer: "", k: 5 });
  return { r1: score.recallAt1, r3: score.recallAt3, r5: score.recallAtK };
}

export function pairedRank(
  baseline: readonly string[],
  reranked: readonly string[],
  goldIds: readonly string[],
): "win" | "loss" | "tie" {
  const gold = new Set(goldIds);
  const rank = (ids: readonly string[]) => {
    const index = ids.findIndex((id) => gold.has(id));
    return index < 0 ? Infinity : index;
  };
  const before = rank(baseline);
  const after = rank(reranked);
  return after < before ? "win" : after > before ? "loss" : "tie";
}
