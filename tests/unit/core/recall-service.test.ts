import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecallService } from "../../../src/core/recall/recall-service.js";
import { StubEmbedder } from "../../fixtures/llm-stubs.js";
import type {
  KeywordNeighbor,
  SearchOptions,
  SessionStore,
  SemanticNeighbor,
} from "../../../src/ports/session-store.js";
import type { Session } from "../../../src/shared/types.js";
import { makeSession } from "../../fixtures/sessions.js";
import {
  resetLaneHealthForTests,
  setLaneHealth,
} from "../../../src/core/health/embedding-lane-state.js";
import {
  inflightSnapshot,
  release,
  resetForTests,
  tryAcquire,
} from "../../../src/core/health/embed-inflight.js";

// Fake store: keyword and semantic hits are pre-baked. Unit tests here cover
// RecallService orchestration (filter, merge, limit, error handling) — not
// keyword ranking quality, which is covered by the FTS integration tests.
class InMemoryStore implements SessionStore {
  listCalls = 0;
  getByIdsCalls = 0;
  lastKeywordOpts: SearchOptions | undefined = undefined;
  constructor(
    private readonly sessions: Session[],
    private readonly neighbors: SemanticNeighbor[] = [],
    private readonly keywordHits: KeywordNeighbor[] = [],
  ) {}
  async list(): Promise<ReadonlyArray<Session>> {
    this.listCalls += 1;
    return this.sessions;
  }
  async getById(_tenantId: string, id: string): Promise<Session | null> {
    return this.sessions.find((s) => s.id === id) ?? null;
  }
  async getByIds(_tenantId: string, ids: ReadonlyArray<string>): Promise<ReadonlyArray<Session>> {
    this.getByIdsCalls += 1;
    return this.sessions.filter((s) => ids.includes(s.id));
  }
  async semanticSearch(): Promise<ReadonlyArray<SemanticNeighbor>> {
    return this.neighbors;
  }
  async keywordSearch(_tenantId: string, _q: string, _l: number, opts?: SearchOptions): Promise<ReadonlyArray<KeywordNeighbor>> {
    this.lastKeywordOpts = opts;
    return this.keywordHits;
  }
  async resolveSuccessors(_tenantId: string, ids: ReadonlyArray<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const id of ids) {
      const s = this.sessions.find((x) => x.id === id);
      if (s?.supersededBy) out.set(id, s.supersededBy);
    }
    return out;
  }
  async listByDateRange(): Promise<ReadonlyArray<Session>> { return []; }
  async updateStatus(): Promise<void> {}
  async markSuperseded(): Promise<void> {}
  async setWorkstreamBinding(): Promise<void> {}
  async listSessionIdsByWorkstreams(): Promise<ReadonlyArray<string>> { return []; }
  async getEntities(): Promise<ReadonlyArray<string>> { return []; }
  async getWorkstreamIds(): Promise<Map<string, string | null>> { return new Map(); }
}


const corpus: Session[] = [
  makeSession({
    id: "a",
    label: "Hono router setup",
    entities: ["NLM"],
    decisions: ["chose Hono over Express"],
  }),
  makeSession({
    id: "b",
    label: "pgvector migration plan",
    entities: ["NLM", "Postgres"],
    open: ["timing of cutover"],
  }),
  makeSession({
    id: "c",
    label: "unrelated session",
    entities: ["Other"],
  }),
];

describe("RecallService.search", () => {
  beforeEach(resetLaneHealthForTests);

  it("returns empty result when query and filters are all blank", async () => {
    const svc = new RecallService({
      store: new InMemoryStore(corpus),
      llm: new StubEmbedder(),
    });
    const result = await svc.search("team_local", { query: "" });
    expect(result.total).toBe(0);
    expect(result.results).toEqual([]);
  });

  it("keyword mode surfaces store keyword hits ranked by raw store score", async () => {
    const store = new InMemoryStore(corpus, [], [
      { sessionId: "b", score: 9.2 },
      { sessionId: "a", score: 2.1 },
    ]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "pgvector", mode: "keyword" });
    expect(result.results.map((r) => r.id)).toEqual(["b", "a"]);
    expect(result.results[0]?.matchScore).toBe(9.2);
  });

  it("metadata tiebreaker (#308) reorders a BM25 near-tie toward decision overlap", async () => {
    // Two sessions essentially tied on BM25; the lower-scored one ("dec") has
    // both query tokens in its decision marker, the higher-scored one has
    // none. The capped decision bonus lifts "dec" above "raw".
    const sessions: Session[] = [
      makeSession({ id: "raw", label: "pgvector qdrant pgvector", decisions: [] }),
      makeSession({ id: "dec", label: "pgvector qdrant", decisions: ["chose pgvector over qdrant"] }),
    ];
    const store = new InMemoryStore(sessions, [], [
      { sessionId: "raw", score: 10.0 },
      { sessionId: "dec", score: 9.2 }, // 9.2 * 1.13 = 10.396 > 10.0
    ]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "pgvector qdrant", mode: "keyword" });
    expect(result.results.map((r) => r.id)).toEqual(["dec", "raw"]);
  });

  it("metadata tiebreaker cannot invert a clearly stronger BM25 match", async () => {
    // The bonus is capped at +15%; a 2x-stronger raw hit keeps its lead even
    // when the weaker hit has full decision overlap.
    const sessions: Session[] = [
      makeSession({ id: "strong", label: "pgvector qdrant pgvector qdrant", decisions: [] }),
      makeSession({ id: "weak", label: "pgvector", decisions: ["chose pgvector over qdrant"] }),
    ];
    const store = new InMemoryStore(sessions, [], [
      { sessionId: "strong", score: 20.0 },
      { sessionId: "weak", score: 10.0 }, // 10 * 1.15 = 11.5 < 20.0
    ]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "pgvector qdrant", mode: "keyword" });
    expect(result.results.map((r) => r.id)).toEqual(["strong", "weak"]);
  });

  it("metadata tiebreaker (#308) reorders a hybrid near-tie toward decision overlap", async () => {
    // Same shape as the keyword-mode tiebreaker test above, but run through
    // hybrid mode: both sessions are keyword-only hits (no semantic overlap),
    // so mergeHybrid bands them both into [0.5, 1.0] by normalized BM25.
    // "dec" ranks below "raw" on the banded score alone; the capped decision
    // bonus must still lift it above "raw" after finalize()'s tiebreak step.
    const sessions: Session[] = [
      makeSession({ id: "raw", label: "pgvector qdrant pgvector", decisions: [] }),
      makeSession({ id: "dec", label: "pgvector qdrant", decisions: ["chose pgvector over qdrant"] }),
    ];
    const store = new InMemoryStore(sessions, [], [
      { sessionId: "raw", score: 10.0 }, // banded: 0.5 + 0.5*(10/10) = 1.0
      { sessionId: "dec", score: 9.2 },  // banded: 0.5 + 0.5*(9.2/10) = 0.96; 0.96*1.13 = 1.0848 > 1.0
    ]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "pgvector qdrant", mode: "hybrid" });
    expect(result.results.map((r) => r.id)).toEqual(["dec", "raw"]);
  });

  it("keyword mode populates matchedIn from the resolved session", async () => {
    const store = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 5 }]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "pgvector", mode: "keyword" });
    expect(result.results[0]?.matchedIn).toEqual(["label"]);
  });

  it("entity filter restricts the keyword corpus", async () => {
    const store = new InMemoryStore(corpus, [], [
      { sessionId: "b", score: 5 },
      { sessionId: "c", score: 4 },
    ]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "session", mode: "keyword", entity: "NLM" });
    expect(result.results.every((r) => r.entities.includes("NLM"))).toBe(true);
    expect(result.results.map((r) => r.id)).not.toContain("c");
  });

  it("semantic mode returns semantic_unavailable when the embedder fails", async () => {
    const svc = new RecallService({
      store: new InMemoryStore(corpus),
      llm: new StubEmbedder(true),
    });
    const result = await svc.search("team_local", { query: "anything", mode: "semantic" });
    expect(result.modeUnavailable).toBe("semantic_unavailable");
    expect(result.results).toEqual([]);
  });

  it("hybrid mode degrades to keyword scores when semantic is unavailable", async () => {
    const store = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 7 }]);
    const svc = new RecallService({ store, llm: new StubEmbedder(true) });
    const result = await svc.search("team_local", { query: "pgvector", mode: "hybrid" });
    expect(result.modeUnavailable).toBe("semantic_unavailable");
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.id).toBe("b");
  });

  it("semantic mode reports cosine similarity computed from L2 distance of unit vectors", async () => {
    const store = new InMemoryStore(corpus, [{ sessionId: "a", distance: 0 }]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "anything", mode: "semantic" });
    expect(result.results[0]?.matchScore).toBe(1);
  });

  it("hybrid keyword-primary banding: a keyword hit lands in the upper band [0.5, 1.0]", async () => {
    const store = new InMemoryStore(
      corpus,
      [{ sessionId: "b", distance: 0 }],
      [{ sessionId: "b", score: 9.2 }],
    );
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "pgvector", mode: "hybrid" });
    const top = result.results[0];
    expect(top?.id).toBe("b");
    // Sole keyword hit normalizes to 1.0 → upper-band score 0.5 + 0.5 = 1.0
    // (recency multiplier ≈ 1.0 for now-dated fixtures).
    expect(top?.matchScore).toBeCloseTo(1, 2);
    // Informational normalized scores preserved for UI display.
    expect(top?.keywordScore).toBe(1);
    expect(top?.semanticScore).toBe(1);
  });

  it("hybrid keyword-primary banding: the keyword winner outranks a weaker hit also seen by semantic", async () => {
    // Session "a" wins the keyword leg outright (raw score 100); session "b"
    // appears in BOTH legs but with a tiny keyword score. Keyword-primary
    // banding ranks "a" first — the inverse of the old RRF fusion, which let
    // co-occurrence demote a strong keyword winner.
    const store = new InMemoryStore(
      corpus,
      [{ sessionId: "b", distance: 0 }],
      [
        { sessionId: "a", score: 100 }, // huge raw score, keyword only
        { sessionId: "b", score: 1 },   // tiny raw score, but in both legs
      ],
    );
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "pgvector", mode: "hybrid" });
    expect(result.results[0]?.id).toBe("a"); // keyword winner leads
    expect(result.results[0]?.matchScore).toBeCloseTo(1, 2); // norm 1.0 → 0.5 + 0.5
    expect(result.results[1]?.id).toBe("b");
    // "b" is a keyword hit too, so it stays in the upper band (>= 0.5) but well
    // below "a" because its normalized keyword score is ~0.01.
    expect(result.results[1]?.matchScore).toBeGreaterThanOrEqual(0.5);
    expect(result.results[1]?.matchScore).toBeLessThan(result.results[0]!.matchScore);
  });

  it("clamps limit to MAX_LIMIT (100) and at least 1", async () => {
    const store = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 5 }]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const big = await svc.search("team_local", { query: "session", mode: "keyword", limit: 9999 });
    expect(big.limit).toBe(100);
    const small = await svc.search("team_local", { query: "session", mode: "keyword", limit: 0 });
    expect(small.limit).toBe(1);
  });

  it("recency: newer session ranks ahead of equally-scored older session", async () => {
    // Two sessions with the same FTS5 score; one is fresh (multiplier ~1.0),
    // one is two half-lives old (360d → multiplier ~0.25). The newer one
    // must sort first after the recency post-pass in finalize().
    const now = new Date();
    const fresh = makeSession({ id: "fresh", label: "fresh session", startedAt: now.toISOString() });
    const old = makeSession({
      id: "old",
      label: "old session",
      startedAt: new Date(now.getTime() - 360 * 86_400_000).toISOString(),
    });
    const store = new InMemoryStore(
      [fresh, old],
      [],
      // Store returns old first (higher raw score) — finalize must flip them.
      [{ sessionId: "old", score: 10 }, { sessionId: "fresh", score: 10 }],
    );
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "session", mode: "keyword" });
    expect(result.results.map((r) => r.id)).toEqual(["fresh", "old"]);
    expect(result.results[0]!.matchScore).toBeGreaterThan(result.results[1]!.matchScore);
  });

  it("resolves only the hit sessions and never loads the full corpus", async () => {
    const big: Session[] = Array.from({ length: 100 }, (_, i) =>
      makeSession({ id: `s${i}`, label: `session ${i}` }),
    );
    const store = new InMemoryStore(big, [], [
      { sessionId: "s7", score: 9 },
      { sessionId: "s42", score: 8 },
    ]);
    const svc = new RecallService({ store, llm: new StubEmbedder() });
    const result = await svc.search("team_local", { query: "anything", mode: "keyword" });
    expect(result.results.map((r) => r.id)).toEqual(["s7", "s42"]);
    expect(store.listCalls).toBe(0);
    expect(store.getByIdsCalls).toBe(1);
  });

  describe("supersedence surfacing (#303)", () => {
    const now = new Date().toISOString();

    it("down-ranks a superseded hit below an equally-matching active one", async () => {
      // Same age, same store score; only difference is status. The superseded
      // hit must sort below the active one after the 0.7 multiplier.
      const sessions: Session[] = [
        makeSession({ id: "sup", label: "pgvector decision", startedAt: now, status: "superseded", supersededBy: "act" }),
        makeSession({ id: "act", label: "pgvector decision", startedAt: now, status: "active" }),
      ];
      const store = new InMemoryStore(sessions, [], [
        { sessionId: "sup", score: 5 },
        { sessionId: "act", score: 5 },
      ]);
      const svc = new RecallService({ store, llm: new StubEmbedder() });
      const result = await svc.search("team_local", { query: "pgvector", mode: "keyword", includeSuperseded: true });
      expect(result.results.map((r) => r.id)).toEqual(["act", "sup"]);
      const sup = result.results.find((r) => r.id === "sup")!;
      const act = result.results.find((r) => r.id === "act")!;
      expect(sup.matchScore).toBeLessThan(act.matchScore);
      expect(sup.matchScore).toBeCloseTo(5 * 0.7, 4);
    });

    it("resolves supersededBy to the successor id for superseded hits", async () => {
      const sessions: Session[] = [
        makeSession({ id: "sup", label: "pgvector decision", startedAt: now, status: "superseded", supersededBy: "act" }),
        makeSession({ id: "act", label: "pgvector decision", startedAt: now, status: "active" }),
      ];
      const store = new InMemoryStore(sessions, [], [
        { sessionId: "sup", score: 5 },
        { sessionId: "act", score: 5 },
      ]);
      const svc = new RecallService({ store, llm: new StubEmbedder() });
      const result = await svc.search("team_local", { query: "pgvector", mode: "keyword", includeSuperseded: true });
      const sup = result.results.find((r) => r.id === "sup")!;
      const act = result.results.find((r) => r.id === "act")!;
      expect(sup.supersededBy).toBe("act");
      expect(act.supersededBy).toBe(null);
    });

    it("acceptance: the best-matching session is superseded by a weaker successor — surfaced, badged, down-ranked (stranger scenario)", async () => {
      // s2 is the decision session (strongest keyword match) but was overturned
      // by s5 (weaker match). With includeSuperseded, s2 must appear carrying a
      // supersededBy pointer to s5, ranked below s5 despite its stronger raw score.
      const sessions: Session[] = [
        makeSession({
          id: "s2",
          label: "chose pgvector over qdrant pgvector pgvector",
          startedAt: now,
          status: "superseded",
          supersededBy: "s5",
          decisions: ["pgvector over qdrant"],
        }),
        makeSession({
          id: "s5",
          label: "reconsidered: qdrant",
          startedAt: now,
          status: "active",
          decisions: ["moved to qdrant"],
        }),
      ];
      const store = new InMemoryStore(sessions, [], [
        { sessionId: "s2", score: 12 }, // strongest raw match
        { sessionId: "s5", score: 4 },  // weaker successor
      ]);
      const svc = new RecallService({ store, llm: new StubEmbedder() });
      const result = await svc.search("team_local", { query: "pgvector qdrant", mode: "keyword", includeSuperseded: true });
      const ids = result.results.map((r) => r.id);
      expect(ids).toContain("s2");
      const s2 = result.results.find((r) => r.id === "s2")!;
      expect(s2.status).toBe("superseded");
      expect(s2.supersededBy).toBe("s5");
      // Score composition: raw BM25 12, superseded down-rank ×0.7, and the
      // #308 metadata tiebreaker. Both query tokens ("pgvector", "qdrant")
      // appear in s2's decision marker ("pgvector over qdrant"), so the
      // decision-overlap fraction is 1.0 → tiebreak ×(1 + 0.13). The
      // down-rank still does not flip this pair (s2 ≫ s5's 4); the badge +
      // successor pointer is what the stranger needed.
      expect(s2.matchScore).toBeCloseTo(12 * 0.7 * 1.13, 4);
    });
  });

  describe("workstream SQL push (O-7)", () => {
    it("passes resolved member workstream ids into the keyword search leg opts", async () => {
      const store = new InMemoryStore(corpus, [], [{ sessionId: "a", score: 5 }]);
      const svc = new RecallService({
        store,
        llm: new StubEmbedder(),
        resolveWorkstreamMembers: async () => ["ws_a"],
      });
      await svc.search("team_local", { query: "hono", mode: "keyword", workstream: "Project A" });
      expect(store.lastKeywordOpts?.workstreamIds).toEqual(["ws_a"]);
    });

    it("returns empty immediately when the workstream resolves to no members", async () => {
      const store = new InMemoryStore(corpus, [], [{ sessionId: "a", score: 5 }]);
      const svc = new RecallService({
        store,
        llm: new StubEmbedder(),
        resolveWorkstreamMembers: async () => [],
      });
      const result = await svc.search("team_local", { query: "hono", mode: "keyword", workstream: "Ghost" });
      expect(result.results).toEqual([]);
      expect(store.lastKeywordOpts).toBeUndefined();
    });

    it("unfiltered query does not set workstreamIds on the search leg", async () => {
      const store = new InMemoryStore(corpus, [], [{ sessionId: "a", score: 5 }]);
      const svc = new RecallService({ store, llm: new StubEmbedder() });
      await svc.search("team_local", { query: "hono", mode: "keyword" });
      expect(store.lastKeywordOpts?.workstreamIds).toBeUndefined();
    });
  });

  describe("stale prose lane gating", () => {
    beforeEach(() => resetLaneHealthForTests());

    it("semantic mode skips embed and returns modeUnavailable when prose lane is stale", async () => {
      setLaneHealth("prose", "stale");
      const svc = new RecallService({
        store: new InMemoryStore(corpus),
        llm: new StubEmbedder(),
      });
      const result = await svc.search("team_local", { query: "anything", mode: "semantic" });
      expect(result.modeUnavailable).toBe("semantic_unavailable");
      expect(result.results).toEqual([]);
    });

    it("hybrid mode degrades to keyword-only when prose lane is stale", async () => {
      setLaneHealth("prose", "stale");
      const store = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 7 }]);
      const svc = new RecallService({ store, llm: new StubEmbedder() });
      const result = await svc.search("team_local", { query: "pgvector", mode: "hybrid" });
      expect(result.modeUnavailable).toBe("semantic_unavailable");
      expect(result.results).toHaveLength(1);
      expect(result.results[0]?.id).toBe("b");
    });

    it("ok prose lane proceeds normally through semantic embed", async () => {
      setLaneHealth("prose", "ok");
      const store = new InMemoryStore(corpus, [{ sessionId: "a", distance: 0 }]);
      const svc = new RecallService({ store, llm: new StubEmbedder() });
      const result = await svc.search("team_local", { query: "anything", mode: "semantic" });
      expect(result.modeUnavailable).toBeUndefined();
      expect(result.results).toHaveLength(1);
    });

    it("unknown prose lane proceeds normally through semantic embed", async () => {
      const store = new InMemoryStore(corpus, [{ sessionId: "a", distance: 0 }]);
      const svc = new RecallService({ store, llm: new StubEmbedder() });
      const result = await svc.search("team_local", { query: "anything", mode: "semantic" });
      expect(result.modeUnavailable).toBeUndefined();
      expect(result.results).toHaveLength(1);
    });
  });

  describe("embed deadline and in-flight cap", () => {
    beforeEach(() => resetForTests());
    afterEach(() => {
      vi.useRealTimers();
      resetForTests();
    });

    it("embed deadline timeout degrades hybrid to keyword", async () => {
      vi.useFakeTimers();
      const stub = new StubEmbedder({ hang: true });
      const store = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 7 }]);
      const svc = new RecallService({ store, llm: stub });

      const searchPromise = svc.search("team_local", { query: "pgvector", mode: "hybrid" });
      await vi.advanceTimersByTimeAsync(2001);
      const result = await searchPromise;

      expect(result.modeUnavailable).toBe("semantic_unavailable");
      expect(result.results).toHaveLength(1);
      expect(result.results[0]?.id).toBe("b");
    });

    it("embed deadline fires and the abort signal reaches the client", async () => {
      vi.useFakeTimers();
      let capturedSignal: AbortSignal | undefined;
      const hangingClient = {
        async embed(_t: string, _k: string, opts?: { signal?: AbortSignal }): Promise<never> {
          capturedSignal = opts?.signal;
          await new Promise<never>(() => {});
          throw new Error("unreachable");
        },
        async classify(): Promise<never> { throw new Error("stub"); },
        async rewriteForRecall(): Promise<never> { throw new Error("stub"); },
        nameWorkstream(): never { throw new Error("stub"); },
      };

      const store = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 7 }]);
      const svc = new RecallService({ store, llm: hangingClient });

      const searchPromise = svc.search("team_local", { query: "test", mode: "hybrid" });
      await vi.advanceTimersByTimeAsync(2001);
      await searchPromise;

      expect(capturedSignal?.aborted).toBe(true);
    });

    it("N+1 embed sheds to keyword without calling the embedder when cap is full", async () => {
      const { cap } = inflightSnapshot();
      for (let i = 0; i < cap; i++) expect(tryAcquire()).toBe(true);

      const stub = new StubEmbedder();
      const store = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 7 }]);
      const svc = new RecallService({ store, llm: stub });
      const result = await svc.search("team_local", { query: "pgvector", mode: "hybrid" });

      expect(result.modeUnavailable).toBe("semantic_unavailable");
      expect(stub.calls).toBe(0);
      expect(inflightSnapshot().shedTotal).toBe(1);

      for (let i = 0; i < cap; i++) release();
    });

    it("release restores embed capacity so the next request goes through", async () => {
      const { cap } = inflightSnapshot();
      for (let i = 0; i < cap; i++) tryAcquire();

      const stub = new StubEmbedder();
      const store1 = new InMemoryStore(corpus, [], [{ sessionId: "b", score: 7 }]);
      const shed = await new RecallService({ store: store1, llm: stub }).search("team_local", { query: "x", mode: "semantic" });
      expect(shed.modeUnavailable).toBe("semantic_unavailable");
      expect(stub.calls).toBe(0);

      release();

      const store2 = new InMemoryStore(corpus, [{ sessionId: "a", distance: 0 }]);
      const ok = await new RecallService({ store: store2, llm: new StubEmbedder() }).search("team_local", { query: "x", mode: "semantic" });
      expect(ok.modeUnavailable).toBeUndefined();
      expect(ok.results).toHaveLength(1);

      for (let i = 0; i < cap - 1; i++) release();
    });
  });
});

it("lexical progress uses the same hybrid fallback scores and ordering as a failed semantic lane", async () => {
  resetLaneHealthForTests(); resetForTests();
  const sessions = [makeSession({ id: "older", startedAt: "2026-01-01T00:00:00Z" }), makeSession({ id: "newer", startedAt: "2026-10-01T00:00:00Z" })];
  const store = new InMemoryStore(sessions, [], [{ sessionId: "older", score: 50 }, { sessionId: "newer", score: 20 }]);
  const service = new RecallService({ store, llm: new StubEmbedder(true) });
  let progress: unknown;
  const final = await service.search("team_local", { query: "alpha", mode: "hybrid" }, {
    onPartialSessions: async (result) => { progress = result.results; },
  });
  expect(progress).toEqual(final.results);
});
