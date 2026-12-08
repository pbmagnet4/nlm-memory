import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recallContext, type ContextDeps } from "../../../../src/core/context/recall-context.js";

/**
 * T3332: one slow lane must degrade its own coverage instead of the whole call.
 *
 * Failure shape from the Dec-7 incident (C-perf C3): the facts lane does heavy
 * synchronous SQLite work plus a capped embed. Under loop pressure the shared
 * 1500ms budget expires *after* the search resolved but *before* the final
 * publish hydrates — and the retrieved evidence is discarded, reporting
 * `facts: unavailable` while sessions stay complete. Retrieved evidence must
 * be preserved as `partial`, never dropped.
 */
const delay = <T>(value: T, ms = 100) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

const BODY = "# session\n\nfact body\n";
const V1 = "aaaaaaaaaaaaaaaa";

function sessionRow() {
  return {
    id: "s1", runtime: "pi", runtimeSessionId: "r1", startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: null, durationMin: 1, label: "L", summary: "S", status: "closed",
    transcriptKind: "md", transcriptPath: null, body: "", bodyVersion: V1,
    entities: [], decisions: [], open: [],
  };
}

function factHit() {
  return {
    id: "f1", kind: "attribute", subject: "alpha", predicate: "uses", value: "duckdb",
    sourceSessionId: "s1", sourceQuote: "fact body", sourceAnchor: { status: "missing" },
    confidence: 0.9, matchScore: 1, matchedIn: [],
  };
}

function sessionHit() {
  return { id: "s1", matchScore: 1, matchedIn: [] as string[] };
}

function fixture() {
  const store = {
    // Metadata reads each take 20ms of loop time (stalled-loop shape).
    getByIds: vi.fn(async () => [sessionRow()]),
    getById: vi.fn(async () => ({ ...sessionRow(), body: BODY })),
    resolveSuccessors: vi.fn(async () => new Map<string, string>()),
  };
  (store.getByIds as ReturnType<typeof vi.fn>).mockImplementation(
    () => delay([sessionRow()], 20),
  );
  const deps = {
    // Keyword mode: no progressive partial publish (the service only fires
    // onPartialFacts for hybrid), so the final publish is the only publish.
    recall: { search: vi.fn(() => delay({ query: "alpha", mode: "keyword", results: [sessionHit()], total: 1 }, 100)) },
    factRecall: { search: vi.fn(() => delay({ query: "alpha", mode: "keyword", results: [factHit()], total: 1 }, 140)) },
    store,
    now: () => Date.now(),
  };
  return { deps, run: () => recallContext("tenant-a", { query: "alpha", mode: "keyword", timeoutMs: 150 }, deps as unknown as ContextDeps) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); });

describe("T3332 lane timeouts", () => {
  it("keeps retrieved facts evidence when the budget expires during publish", async () => {
    const { run } = fixture();
    const pending = run();
    await vi.advanceTimersByTimeAsync(140);
    await vi.advanceTimersByTimeAsync(20);
    const result = await pending;
    // Sessions finished inside budget; facts arrived but hydration ran
    // over budget — the evidence stays, marked partial, not unavailable.
    expect(result.coverage).toMatchObject({ sessions: "complete" });
    expect(result.coverage.facts).toBe("partial");
    expect(result.facts.map((f) => f.id)).toEqual(["f1"]);
    expect(result.coverage.reasons).toContain("facts_deadline_or_cancelled");
  });

  it("a fast-failing facts lane does not cancel a slow sessions lane", async () => {
    const { deps, run } = fixture();
    (deps.factRecall.search as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("boom"));
    const pending = run();
    await vi.advanceTimersByTimeAsync(140);
    await vi.advanceTimersByTimeAsync(20);
    const result = await pending;
    expect(result.coverage).toMatchObject({ facts: "unavailable", sessions: "complete" });
    expect(result.sessions.map((s) => s.id)).toEqual(["s1"]);
  });

  it("caps lane budgets at the outer remaining budget after a slow scope phase (review 1)", async () => {
    // Workstream resolution burns 100 of the 150ms budget. The sessions lane
    // needs 100ms more: total wall must stay within timeoutMs, so the lane
    // aborts instead of running to scopeElapsed + laneTimeout.
    const ws = { id: "ws", label: "Ws", mergedInto: null, status: "active" };
    const store = {
      getByIds: vi.fn(async () => [sessionRow()]),
      getById: vi.fn(async () => ({ ...sessionRow(), body: BODY })),
      resolveSuccessors: vi.fn(async () => new Map<string, string>()),
    };
    const deps = {
      recall: { search: vi.fn(() => delay({ query: "alpha", mode: "keyword", results: [sessionHit()], total: 1 }, 100)) },
      factRecall: { search: vi.fn(() => delay({ query: "alpha", mode: "keyword", results: [], total: 0 }, 10)) },
      workstreams: { store: { listAll: vi.fn(() => delay([ws], 100)) } },
      store,
      now: () => Date.now(),
    };
    const pending = recallContext("tenant-a",
      { query: "alpha", mode: "keyword", workstream: "ws", timeoutMs: 150 }, deps as unknown as ContextDeps);
    await vi.advanceTimersByTimeAsync(160);
    const result = await pending;
    expect(result.coverage).toMatchObject({ facts: "complete", sessions: "unavailable" });
    expect(result.coverage.reasons).toContain("sessions_deadline_or_cancelled");
    // Flush the orphaned sessions search (it hangs past the lane abort, which
    // is exactly the shape the lane timeout exists for).
    await vi.advanceTimersByTimeAsync(100);
  });

  it("a failed shared embedding is retried by the sibling lane (review 2)", async () => {
    // Both lanes share one client and one query embedding. The first attempt
    // fails (facts lane touches the getter first); the memo must not doom the
    // sessions lane — it retries with its own budget and completes.
    const vector = new Float32Array(8);
    const llm = {
      embed: vi.fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValue({ vector, model: "stub" }),
    };
    const store = {
      getByIds: vi.fn(async () => [sessionRow()]),
      getById: vi.fn(async () => ({ ...sessionRow(), body: BODY })),
      resolveSuccessors: vi.fn(async () => new Map<string, string>()),
    };
    const factHitResult = { query: "alpha", mode: "hybrid", results: [factHit()], total: 1 };
    const deps = {
      recall: {
        embeddingClient: llm,
        embeddingTimeoutMs: 2000,
        search: vi.fn(async (_t: string, _q: unknown, o: { queryEmbedding?: Promise<unknown> }) => {
          await delay(null, 50);
          try {
            await o.queryEmbedding;
          } catch {
            return { query: "alpha", mode: "hybrid", results: [], total: 0, modeUnavailable: "semantic_unavailable" };
          }
          return { query: "alpha", mode: "hybrid", results: [sessionHit()], total: 1 };
        }),
      },
      factRecall: {
        embeddingClient: llm,
        search: vi.fn(async (_t: string, _q: unknown, o: { queryEmbedding?: Promise<unknown> }) => {
          try {
            await o.queryEmbedding;
          } catch {
            return { query: "alpha", mode: "hybrid", results: [], total: 0, modeUnavailable: "semantic_unavailable" };
          }
          return factHitResult;
        }),
      },
      store,
      now: () => Date.now(),
    };
    const pending = recallContext("tenant-a",
      { query: "alpha", mode: "hybrid", timeoutMs: 1500 }, deps as unknown as ContextDeps);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(llm.embed).toHaveBeenCalledTimes(2);
    expect(result.coverage).toMatchObject({ facts: "partial", sessions: "complete" });
  });
});
