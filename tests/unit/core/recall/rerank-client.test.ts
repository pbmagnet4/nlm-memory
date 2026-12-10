import { describe, expect, it, vi } from "vitest";
import {
  createRerankClient,
  isLoopbackEndpoint,
  rerankDocumentText,
} from "../../../../src/core/recall/rerank-client.js";

const endpoint = "http://localhost:9000";
const model = "test-reranker";
const query = "query";
const documents = ["first", "second", "third", "fourth", "fifth"];
const options = { endpoint, model, timeoutMs: 1000 };

describe("createRerankClient", () => {
  it("posts the model and inputs and sorts by score, breaking ties by index", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      results: [
        { index: 4, relevance_score: 0.5 },
        { index: 3, relevance_score: 1 },
        { index: 1, relevance_score: 1 },
      ],
    }));
    const client = createRerankClient({ ...options, endpoint: endpoint + "/", fetchImpl });
    const result = await client.rerank(query, documents);

    expect(result?.order).toEqual([1, 3, 4, 0, 2]);
    expect(result?.ms).toBeGreaterThanOrEqual(0);
    expect(fetchImpl).toHaveBeenCalledWith(endpoint + "/v1/rerank", expect.objectContaining({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, query, documents }),
      redirect: "error",
    }));
  });

  it("sends the bearer key and preserves input order when there are no scores", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ results: [] }));
    const client = createRerankClient({ ...options, apiKey: "test-key", fetchImpl });

    expect((await client.rerank(query, documents))?.order).toEqual([0, 1, 2, 3, 4]);
    expect(fetchImpl).toHaveBeenCalledWith(endpoint + "/v1/rerank", expect.objectContaining({
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-key" },
    }));
  });

  it.each([
    ["null answer", "null"],
    ["missing results", "{}"],
    ["non-array results", '{"results":{}}'],
    ["null row", '{"results":[null]}'],
    ["primitive row", '{"results":[1]}'],
    ["missing index", '{"results":[{"relevance_score":0}] }'],
    ["boolean index", '{"results":[{"index":true,"relevance_score":0}]}'],
    ["string index", '{"results":[{"index":"0","relevance_score":0}]}'],
    ["fractional index", '{"results":[{"index":0.5,"relevance_score":0}]}'],
    ["negative index", '{"results":[{"index":-1,"relevance_score":0}]}'],
    ["out-of-range index", '{"results":[{"index":5,"relevance_score":0}]}'],
    ["duplicate index", '{"results":[{"index":0,"relevance_score":0},{"index":0,"relevance_score":1}]}'],
    ["missing score", '{"results":[{"index":0}]}'],
    ["boolean score", '{"results":[{"index":0,"relevance_score":true}]}'],
    ["string score", '{"results":[{"index":0,"relevance_score":"0"}]}'],
    ["null score", '{"results":[{"index":0,"relevance_score":null}]}'],
    ["infinite score", '{"results":[{"index":0,"relevance_score":1e309}]}'],
    ["invalid JSON", "oops"],
  ])("returns null for %s", async (_name, body) => {
    const client = createRerankClient({ ...options, fetchImpl: async () => new Response(body) });
    expect(await client.rerank(query, documents)).toBeNull();
  });

  it("returns null on HTTP errors", async () => {
    const client = createRerankClient({
      ...options,
      fetchImpl: async () => Response.json({ results: [] }, { status: 503 }),
    });
    expect(await client.rerank(query, documents)).toBeNull();
  });

  it("returns null on network errors", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed"));
    const client = createRerankClient({ ...options, fetchImpl });
    expect(await client.rerank(query, documents)).toBeNull();
  });

  it("aborts and returns null when the response body stalls", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
        new Response(new ReadableStream()),
      );
      const client = createRerankClient({ ...options, timeoutMs: 25, fetchImpl });
      const result = client.rerank(query, documents);
      const signal = fetchImpl.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(25);
      expect(signal?.aborted).toBe(true);
      expect(await result).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("isLoopbackEndpoint", () => {
  it.each([
    "http://127.0.0.0", "http://127.255.255.255", "http://[::1]:9000", "http://LOCALHOST",
  ])("accepts %s", (url) => expect(isLoopbackEndpoint(url)).toBe(true));

  it.each([
    "http://128.0.0.1", "http://[::2]", "http://127.example.com",
    "http://localhost.example.com", "http://localhost@example.com", "invalid",
  ])("rejects %s", (url) => expect(isLoopbackEndpoint(url)).toBe(false));
});

describe("rerankDocumentText", () => {
  const hit = { label: "Label", summary: "Summary", decisions: ["One", "  ", "Two"], body: "Body" };

  it("joins the relevant fields for each mode", () => {
    expect(rerankDocumentText(hit, "summary")).toBe("Label\nSummary\nOne\nTwo");
    expect(rerankDocumentText(hit, "body")).toBe("Label\nBody");
  });

  it.each(["summary", "body"] as const)("caps %s text at 2,000 characters", (mode) => {
    const longText = "a".repeat(2100);
    expect(rerankDocumentText({ ...hit, summary: longText, body: longText }, mode))
      .toBe("Label\n" + "a".repeat(1994));
  });

  it.each(["summary", "body"] as const)("returns null with empty %s text", (mode) => {
    expect(rerankDocumentText({ label: "", summary: " ", decisions: ["\n"] }, mode)).toBeNull();
  });
});
