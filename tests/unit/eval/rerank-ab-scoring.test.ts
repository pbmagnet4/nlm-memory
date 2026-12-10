import { describe, expect, it } from "vitest";
import { pairedRank, recallAtCutoffs, rerankedIds } from "../../../scripts/eval/lib/rerank-ab-scoring.js";

describe("rerank A/B scoring", () => {
  const baseline = ["a", "b", "c", "d", "gold", "f"];

  it("scores the reranked prefix and retains candidates beyond K", () => {
    const reranked = rerankedIds(baseline, [4, 0, 1, 2, 3]);
    expect(reranked).toEqual(["gold", "a", "b", "c", "d", "f"]);
    expect(recallAtCutoffs(baseline, ["gold"])).toEqual({ r1: 0, r3: 0, r5: 1 });
    expect(recallAtCutoffs(reranked, ["gold"])).toEqual({ r1: 1, r3: 1, r5: 1 });
    expect(recallAtCutoffs(reranked, ["f"])).toEqual({ r1: 0, r3: 0, r5: 0 });
  });

  it("compares the first matching gold rank and treats missing gold as last", () => {
    expect(pairedRank(baseline, ["gold", "a"], ["gold"])).toBe("win");
    expect(pairedRank(["gold"], baseline, ["gold"])).toBe("loss");
    expect(pairedRank(baseline, ["a", "b", "c", "d", "gold"], ["gold"])).toBe("tie");
    expect(pairedRank(["a"], ["b"], ["gold"])).toBe("tie");
    expect(pairedRank(["a"], baseline, ["gold"])).toBe("win");
    expect(pairedRank(baseline, ["a"], ["gold"])).toBe("loss");
    expect(pairedRank(baseline, ["gold"], ["gold", "a"])).toBe("tie");
  });
});
