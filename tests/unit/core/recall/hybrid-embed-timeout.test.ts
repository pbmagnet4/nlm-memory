import { describe, expect, it, beforeEach } from "vitest";
import { RecallService } from "../../../../src/core/recall/recall-service.js";
import { normalizeModeUnavailable } from "../../../../src/shared/types.js";
import { resetLaneHealthForTests } from "../../../../src/core/health/embedding-lane-state.js";
import { recallEmbedBreaker } from "../../../../src/core/health/embed-breaker.js";
import type { Session } from "../../../../src/shared/types.js";
import { makeSession } from "../../../fixtures/sessions.js";
import type { KeywordNeighbor, SemanticNeighbor, SessionStore } from "../../../../src/ports/session-store.js";

const corpus: Session[] = [
  makeSession({ id: "a", label: "Hono router setup", entities: ["NLM"], decisions: ["chose Hono"] }),
];

class Store implements SessionStore {
  constructor(private readonly kw: KeywordNeighbor[]) {}
  async getByIds(_t: string, ids: ReadonlyArray<string>) { return corpus.filter((s) => ids.includes(s.id)); }
  async keywordSearch() { return this.kw; }
  async semanticSearch(): Promise<ReadonlyArray<SemanticNeighbor>> { return []; }
  async list(): Promise<ReadonlyArray<Session>> { return corpus; }
  async getById(_t: string, id: string) { return corpus.find((s) => s.id === id) ?? null; }
  async resolveSuccessors() { return new Map(); }
  async listByDateRange(): Promise<ReadonlyArray<Session>> { return []; }
  async updateStatus(): Promise<void> {}
  async markSuperseded(): Promise<void> {}
  async setWorkstreamBinding(): Promise<void> {}
  async listSessionIdsByWorkstreams(): Promise<ReadonlyArray<string>> { return []; }
  async getEntities(): Promise<ReadonlyArray<string>> { return []; }
  async getWorkstreamIds() { return new Map(); }
}

describe("T3333 hybrid embed timeout + label compat", () => {
  beforeEach(() => {
    resetLaneHealthForTests();
    recallEmbedBreaker.reset();
  });

  it("a hung query embedder falls back to keyword with a provider-neutral reason", async () => {
    const hanging = {
      embed: (_t: string, _k: string, opts?: { signal?: AbortSignal }) =>
        new Promise<never>((_, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
      classify: async () => { throw new Error("unused"); },
      rewriteForRecall: async () => { throw new Error("unused"); },
    };
    const svc = new RecallService({
      store: new Store([{ sessionId: "a", score: 5 }]),
      llm: hanging as never,
    });
    const t0 = Date.now();
    const result = await svc.search("team_local", { query: "router", mode: "hybrid" });
    const ms = Date.now() - t0;
    expect(result.results.map((r) => r.id)).toEqual(["a"]);
    expect(result.modeUnavailable).toBe("semantic_unavailable");
    // Bounded by the query-embedding deadline (~2s), never the 26s tail.
    expect(ms).toBeLessThan(4000);
  });

  it("old persisted ollama_unreachable reads as semantic_unavailable", () => {
    expect(normalizeModeUnavailable("ollama_unreachable")).toBe("semantic_unavailable");
    expect(normalizeModeUnavailable("semantic_unavailable")).toBe("semantic_unavailable");
    expect(normalizeModeUnavailable("keyword")).toBeUndefined();
  });
});
