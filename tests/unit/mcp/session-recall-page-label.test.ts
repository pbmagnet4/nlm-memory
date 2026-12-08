import { describe, expect, it } from "vitest";
import { sessionRecallPage, sessionRecallInput } from "../../../src/mcp/session-recall-page.js";
import type { RecallHit, RecallResult } from "../../../src/shared/types.js";

const hit: RecallHit = {
  id: "a",
  label: "Hono router setup",
  summary: "chose Hono",
  startedAt: new Date().toISOString(),
  status: "closed",
  supersededBy: null,
  entities: [],
  decisions: ["chose Hono"],
  open: [],
  matchScore: 1,
  matchedIn: ["label"],
  keywordScore: 1,
  semanticScore: 0,
};

function pageFor(modeUnavailable: string) {
  const result = {
    query: "router",
    entity: null,
    kind: null,
    mode: "hybrid",
    limit: 5,
    total: 1,
    results: [hit],
    modeUnavailable,
  } as unknown as RecallResult;
  const input = sessionRecallInput.parse({ query: "router", mode: "hybrid", rewrite: false });
  const out = sessionRecallPage(result, input, { offset: 0, request: "r".repeat(16), ranking: null }, JSON.stringify);
  return JSON.parse(out.text) as { modeUnavailable?: string };
}

describe("sessionRecallPage legacy labels (review T3333-3)", () => {
  it("normalizes a legacy ollama_unreachable in the MCP envelope", () => {
    expect(pageFor("ollama_unreachable").modeUnavailable).toBe("semantic_unavailable");
    expect(pageFor("semantic_unavailable").modeUnavailable).toBe("semantic_unavailable");
  });
});
