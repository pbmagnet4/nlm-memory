import { describe, it, expect, vi } from "vitest";
import {
  recallSessionsHandler,
  recallFactsHandler,
  recallContextHandler,
} from "../../../src/mcp/server.js";

function sink() {
  const events: { tool: string; outcome: string; latencyMs: number; source?: string; reason?: string }[] = [];
  return {
    events,
    slo: {
      recordRecall: vi.fn((tool: string, outcome: string, latencyMs: number, opts?: { source?: string; reason?: string }) => {
        events.push({ tool, outcome, latencyMs, ...(opts?.source ? { source: opts.source } : {}), ...(opts?.reason ? { reason: opts.reason } : {}) });
      }),
    },
  };
}

describe("T3332 MCP recall_* SLO recording", () => {
  it("recall_sessions records ok with tool and source labels", async () => {
    const { events, slo } = sink();
    const search = vi.fn().mockResolvedValue({ total: 0, results: [] });
    const res = await recallSessionsHandler({ recall: { search }, slo } as never, "team_local", { query: "x" });
    expect(res.isError).not.toBe(true);
    expect(slo.recordRecall).toHaveBeenCalledOnce();
    expect(events[0]).toMatchObject({ tool: "recall_sessions", source: "mcp", outcome: "ok" });
    expect((events[0] as { latencyMs: number }).latencyMs).toEqual(expect.any(Number));
  });

  it("recall_sessions records degraded with reason when the semantic lane is down", async () => {
    const { events, slo } = sink();
    const search = vi.fn().mockResolvedValue({ total: 0, results: [], modeUnavailable: "ollama_unreachable" });
    await recallSessionsHandler({ recall: { search }, slo } as never, "team_local", { query: "x", mode: "hybrid" });
    expect(events[0]).toMatchObject({
      tool: "recall_sessions", source: "mcp", outcome: "degraded", reason: "ollama_unreachable",
    });
  });

  it("recall_sessions records timeout on abort, error on failure", async () => {
    const abortSink = sink();
    const aborting = vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError"));
    const res = await recallSessionsHandler({ recall: { search: aborting }, slo: abortSink.slo } as never, "team_local", { query: "x" });
    expect(res.isError).toBe(true);
    expect(abortSink.events[0]).toMatchObject({ tool: "recall_sessions", outcome: "timeout" });

    const errSink = sink();
    const failing = vi.fn().mockRejectedValue(new Error("db gone"));
    await recallSessionsHandler({ recall: { search: failing }, slo: errSink.slo } as never, "team_local", { query: "x" });
    expect(errSink.events[0]).toMatchObject({ tool: "recall_sessions", outcome: "error" });
  });

  it("recall_facts records ok and degraded", async () => {
    const { events, slo } = sink();
    const search = vi.fn().mockResolvedValue({ total: 0, results: [] });
    await recallFactsHandler({ factRecall: { search }, slo } as never, "team_local", { query: "x" });
    expect(events[0]).toMatchObject({ tool: "recall_facts", source: "mcp", outcome: "ok" });

    const d = sink();
    const degraded = vi.fn().mockResolvedValue({ total: 0, results: [], modeUnavailable: "ollama_unreachable" });
    await recallFactsHandler({ factRecall: { search: degraded }, slo: d.slo } as never, "team_local", { query: "x" });
    expect(d.events[0]).toMatchObject({ tool: "recall_facts", outcome: "degraded" });
  });

  it("recall_context records ok, and degraded when a lane degrades", async () => {
    const store = {
      getByIds: vi.fn(async () => []),
      getById: vi.fn(async () => null),
      resolveSuccessors: vi.fn(async () => new Map()),
    };
    const { events, slo } = sink();
    const deps = {
      recall: { search: vi.fn(async () => ({ query: "x", mode: "keyword", results: [], total: 0 })) },
      factRecall: { search: vi.fn(async () => ({ query: "x", mode: "hybrid", results: [], total: 0 })) },
      store, slo,
    };
    const res = await recallContextHandler(deps as never, "team_local", { query: "x", mode: "keyword" });
    expect(res.isError).not.toBe(true);
    expect(events[0]).toMatchObject({ tool: "recall_context", source: "mcp", outcome: "ok" });

    const d = sink();
    const degradedDeps = {
      ...deps,
      factRecall: { search: vi.fn(async () => ({ query: "x", mode: "hybrid", results: [], total: 0, modeUnavailable: "ollama_unreachable" })) },
      slo: d.slo,
    };
    await recallContextHandler(degradedDeps as never, "team_local", { query: "x", mode: "keyword" });
    expect(d.events[0]).toMatchObject({ tool: "recall_context", outcome: "degraded" });
  });

  it("records nothing when no slo sink is wired", async () => {
    const search = vi.fn().mockResolvedValue({ total: 0, results: [] });
    const res = await recallSessionsHandler({ recall: { search } } as never, "team_local", { query: "x" });
    expect(res.isError).not.toBe(true);
  });
});
