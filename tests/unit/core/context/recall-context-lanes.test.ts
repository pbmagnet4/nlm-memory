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
});
