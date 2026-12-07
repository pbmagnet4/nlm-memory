import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSloMetricsStore,
  computeSloActual,
  buildSloResponse,
  pruneSloState,
  type SloState,
} from "../../../../src/core/health/slo-metrics.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 1, 5, 12, 0, 0, 0);

describe("recordRecall (T3332: MCP recall_* SLO)", () => {
  let tmp: string;
  let statePath: string;
  let logPath: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-slo-mcp-"));
    statePath = join(tmp, "slo-metrics.json");
    logPath = join(tmp, "hook-log.jsonl");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function store() {
    return createSloMetricsStore({ hookLogPath: logPath, statePath, now: () => NOW });
  }

  it("records tool-labelled MCP outcomes with latency", () => {
    const s = store();
    s.recordRecall("recall_sessions", "ok", 120);
    s.recordRecall("recall_context", "degraded", 900, { reason: "facts_semantic_unavailable" });
    s.recordRecall("recall_facts", "timeout", 1500);
    const snap = s.snapshot();
    expect(snap.mcpRecall).toHaveLength(3);
    expect(snap.mcpRecall[0]).toMatchObject({ tool: "recall_sessions", source: "mcp", outcome: "ok", latencyMs: 120 });
    expect(snap.mcpRecall[1]).toMatchObject({ tool: "recall_context", outcome: "degraded", reason: "facts_semantic_unavailable" });
  });

  it("ignores junk without throwing (telemetry never breaks callers)", () => {
    const s = store();
    expect(() => {
      s.recordRecall("", "ok", 10);
      s.recordRecall("recall_sessions", "bogus" as never, 10);
      s.recordRecall("recall_sessions", "ok", Number.NaN);
      s.recordRecall("recall_sessions", "ok", -5);
    }).not.toThrow();
    expect(s.snapshot().mcpRecall).toEqual([]);
  });

  it("persists mcpRecall and loads files written before T3332", () => {
    const s = store();
    s.recordRecall("recall_sessions", "ok", 120, { source: "http" });
    s.recordRecall("recall_context", "error", 45);
    s.persist();

    const s2 = store();
    s2.load();
    expect(s2.snapshot().mcpRecall).toHaveLength(2);
    expect(s2.snapshot().mcpRecall[0]).toMatchObject({ tool: "recall_sessions", source: "http", outcome: "ok" });

    // A pre-T3332 file carries no mcpRecall array: counters survive, section reads empty.
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    delete raw.mcpRecall;
    writeFileSync(statePath, JSON.stringify(raw));
    const s3 = store();
    s3.load();
    expect(s3.snapshot().mcpRecall).toEqual([]);
    expect(s3.snapshot().stalls).toEqual([]);
  });

  it("pruneSloState drops mcpRecall past the 7d horizon", () => {
    const s = store();
    s.recordRecall("recall_sessions", "ok", 100, { ts: NOW - 8 * DAY });
    s.recordRecall("recall_sessions", "ok", 100, { ts: NOW - HOUR });
    const pruned = pruneSloState(s.snapshot(), NOW);
    expect(pruned.mcpRecall).toHaveLength(1);
  });
});

describe("SloActual.mcpRecall (hook stats stay separate)", () => {
  const base: SloState = {
    savedAt: NOW,
    stageSamples: [],
    recall: [{ ts: NOW - HOUR, outcome: "timeout" }],
    stalls: [],
    ingest: null,
    relevance: null,
    mcpRecall: [
      { ts: NOW - HOUR, tool: "recall_sessions", source: "mcp", outcome: "ok", latencyMs: 100 },
      { ts: NOW - HOUR, tool: "recall_sessions", source: "mcp", outcome: "ok", latencyMs: 300 },
      { ts: NOW - HOUR, tool: "recall_context", source: "mcp", outcome: "degraded", latencyMs: 900, reason: "facts_unavailable" },
      { ts: NOW - HOUR, tool: "recall_facts", source: "mcp", outcome: "timeout", latencyMs: 1500 },
      { ts: NOW - HOUR, tool: "recall_sessions", source: "http", outcome: "ok", latencyMs: 50 },
      { ts: NOW - 3 * DAY, tool: "recall_sessions", source: "mcp", outcome: "ok", latencyMs: 1200 },
    ],
  };

  it("reports p50/p95/timeoutRate over the MCP path only", () => {
    const a = computeSloActual(base, "24h", NOW);
    expect(a.mcpRecall.samples).toBe(4);
    expect(a.mcpRecall.p50Ms).toBe(300);
    expect(a.mcpRecall.p95Ms).toBe(1500);
    expect(a.mcpRecall.timeoutRate).toBe(0.25);
    // Hook-sourced events are untouched: the old timeout window is not diluted.
    expect(a.outcomes).toMatchObject({ total: 1, timeoutRate: 1 });
    expect(a.recallLatency).toMatchObject({ samples: 0, p95Ms: null });
  });

  it("breaks down by tool", () => {
    const a = computeSloActual(base, "24h", NOW);
    expect(a.mcpRecall.byTool["recall_context"]).toMatchObject({ samples: 1, timeoutRate: 0 });
    expect(a.mcpRecall.byTool["recall_facts"]?.timeoutRate).toBe(1);
    expect(a.mcpRecall.byTool["recall_sessions"]).toMatchObject({ samples: 2, p50Ms: 100, p95Ms: 300 });
  });

  it("24h excludes older MCP samples; 7d keeps them", () => {
    expect(computeSloActual(base, "24h", NOW).mcpRecall.samples).toBe(4);
    expect(computeSloActual(base, "7d", NOW).mcpRecall.samples).toBe(5);
  });

  it("empty MCP section reads null, never breaches", () => {
    const empty: SloState = { ...base, mcpRecall: [] };
    const res = buildSloResponse(empty, "24h", NOW);
    expect(res.actual.mcpRecall).toMatchObject({ samples: 0, p50Ms: null, p95Ms: null, timeoutRate: null });
    expect(res.breaches).not.toContain("recallP95Ms");
  });
});
