import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendShadowLine, gatedClassification, makeClefIngestGate, parseIngestGateMode } from "@core/classifier/ingest-gate.js";

// T3333: Clef is retired, so the Clef-backed gate is retired with it. The
// factory stays (same signature) but never places a call: fail-open always.

describe("ingest gate", () => {
  it("parses the mode and defaults to off", () => {
    expect(parseIngestGateMode({})).toBe("off");
    expect(parseIngestGateMode({ NLM_INGEST_GATE: "shadow" })).toBe("shadow");
    expect(parseIngestGateMode({ NLM_INGEST_GATE: "live" })).toBe("live");
    expect(parseIngestGateMode({ NLM_INGEST_GATE: "yes" })).toBe("off");
  });

  it("is retired: never calls, always fails open with a retired error", async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const v = await makeClefIngestGate({ baseUrl: "http://gw", apiKey: "k", fetchImpl })("hi");
    expect(called).toBe(0);
    expect(v).toMatchObject({ score: null, kind: null, skip: false, error: "clef retired" });
  });

  it("builds an empty classification that keeps the label", () => {
    const c = gatedClassification("quick lookup");
    expect(c).toEqual({ label: "quick lookup", summary: "", entities: [], decisions: [], open: [], confidence: 1, facts: [] });
  });

  it("writes shadow lines in the clef-shadow report shape", () => {
    const path = join(mkdtempSync(join(tmpdir(), "gate-")), "shadow.jsonl");
    appendShadowLine(path, { id: "s1", runtime: "claude-code", chars: 10, threshold: 0.22, score: 0.1, kind: "trivial", skip: true, ms: 5 });
    const line = JSON.parse(readFileSync(path, "utf8").trim());
    expect(line).toMatchObject({ id: "s1", runtime: "claude-code", chars: 10, score: 0.1, kind: "trivial", wouldSkip: true, threshold: 0.22, ms: 5 });
    expect(typeof line.ts).toBe("string");
  });
});
