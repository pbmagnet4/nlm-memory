import { describe, expect, it } from "vitest";
import { CHUNK_OUTAGE_COOLDOWN_MS, isOutageEmbedError, createChunkOutageBreaker } from "../../../../src/core/embedding/chunk-outage.js";
import { sweepChunkEmbeddings, type ChunkRetryStore } from "../../../../src/core/embedding/chunk-retry.js";
import { LLMUnreachableError } from "../../../../src/ports/llm-client.js";

function outage500() {
  return new LLMUnreachableError("openai-embedder", "status 500");
}

function badInput400() {
  return new LLMUnreachableError("openai-embedder", "status 400");
}

describe("isOutageEmbedError", () => {
  it("treats gateway 500s as outage", () => {
    expect(isOutageEmbedError(outage500())).toBe(true);
    expect(isOutageEmbedError(new Error("fetch failed"))).toBe(true);
    expect(isOutageEmbedError(new Error("ECONNREFUSED 127.0.0.1:4000"))).toBe(true);
    expect(isOutageEmbedError(new Error("UND_ERR_CONNECT_TIMEOUT"))).toBe(true);
    expect(isOutageEmbedError("status 503")).toBe(true);
  });
  it("treats bad input as chunk-specific, not outage", () => {
    expect(isOutageEmbedError(badInput400())).toBe(false);
    expect(isOutageEmbedError(new Error("status 400 bad input"))).toBe(false);
    expect(isOutageEmbedError(new Error("status 401 unauthorized"))).toBe(false);
    expect(isOutageEmbedError(new Error("empty embedding"))).toBe(false);
  });
});

function fakeStore(ids: string[], error: unknown): ChunkRetryStore & { attempts: Map<string, number>; deferred: string[] } {
  const attempts = new Map<string, number>(ids.map((id) => [id, 0]));
  const deferred: string[] = [];
  return {
    attempts,
    deferred,
    async listChunksDueForEmbedding() {
      return ids.map((id) => ({ sessionId: id, chunkIdx: 0 }));
    },
    async chunkText() {
      return "hello world chunk text";
    },
    async insertChunkEmbedding() {
      return true;
    },
    async markChunkEmbedPending(sessionId: string) {
      attempts.set(sessionId, (attempts.get(sessionId) ?? 0) + 1);
    },
    async deferChunkEmbedPending(sessionId: string) {
      deferred.push(sessionId);
    },
    async clearChunkEmbedPending() {},
  };
}

describe("outage-aware chunk sweep", () => {
  it("a 500 storm defers without spending per-chunk attempts", async () => {
    const store = fakeStore(["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"], outage500());
    const embedder = {
      embed: async () => {
        throw outage500();
      },
    };
    const breaker = createChunkOutageBreaker();
    const report = await sweepChunkEmbeddings({
      store,
      embedder: embedder as never,
      breaker: breaker as never,
      batchSize: 10,
    });
    // The storm must not burn all 5 attempts per chunk: no chunk spends more
    // than one attempt-equivalent, and most are deferred untouched.
    for (const [, n] of store.attempts) expect(n).toBeLessThanOrEqual(1);
    expect((report.deferred ?? 0)).toBeGreaterThan(0);
    expect(breaker.snapshot().state).not.toBe("closed");
  });

  it("a chunk-specific 400 still exhausts normally", async () => {
    const store = fakeStore(["s1"], badInput400());
    const embedder = {
      embed: async () => {
        throw badInput400();
      },
    };
    const breaker = createChunkOutageBreaker();
    const report = await sweepChunkEmbeddings({
      store,
      embedder: embedder as never,
      breaker: breaker as never,
      batchSize: 10,
    });
    expect(report.failed).toBe(1);
    expect(store.attempts.get("s1")).toBe(1);
    expect(store.deferred).toHaveLength(0);
    expect(breaker.snapshot().state).toBe("closed");
  });

  it("resumes after a probe succeeds", async () => {
    const store = fakeStore(["s1", "s2", "s3"], outage500());
    let failing = true;
    const embedder = {
      embed: async () => {
        if (failing) throw outage500();
        return { vector: new Float32Array([1, 2, 3]), model: "m" };
      },
    };
    const breaker = createChunkOutageBreaker();
    await sweepChunkEmbeddings({ store, embedder: embedder as never, breaker: breaker as never, batchSize: 10 });
    expect(breaker.snapshot().state).not.toBe("closed");
    failing = false;
    breaker.success();
    const report = await sweepChunkEmbeddings({ store, embedder: embedder as never, breaker: breaker as never, batchSize: 10 });
    expect(report.repaired).toBe(3);
  });
});

describe("consumed half-open probe with no outcome (review T3333-1)", () => {
  it("releases the probe so the next tick may probe again", async () => {
    let now = 1_000_000;
    const breaker = createChunkOutageBreaker(() => now);
    // Open the breaker with a storm, then advance past the cooldown.
    const storm = fakeStore(["a", "b", "c"], outage500());
    const failer = { embed: async () => { throw outage500(); } };
    await sweepChunkEmbeddings({ store: storm, embedder: failer as never, breaker: breaker as never, batchSize: 10 });
    expect(breaker.snapshot().state).toBe("open");
    now += CHUNK_OUTAGE_COOLDOWN_MS + 1;
    expect(breaker.snapshot().state).toBe("half-open");
    // All due rows resolve to null text: the half-open probe is consumed but
    // no embed attempt reports an outcome.
    const gone = fakeStore(["x"], outage500());
    (gone as unknown as { chunkText: () => Promise<null> }).chunkText = async () => null;
    const report = await sweepChunkEmbeddings({ store: gone, embedder: failer as never, breaker: breaker as never, batchSize: 10 });
    expect(report.attempted).toBe(0);
    // The probe must be released: the next tick may probe again instead of
    // stalling on outageOpen forever.
    expect(breaker.allow()).toBe(true);
  });
});

describe("half-open probe on store throw (review T3333-round2-1)", () => {
  it("releases the probe when chunkText throws before any outcome", async () => {
    let now = 1_000_000;
    const breaker = createChunkOutageBreaker(() => now);
    const storm = fakeStore(["a", "b", "c"], outage500());
    const failer = { embed: async () => { throw outage500(); } };
    await sweepChunkEmbeddings({ store: storm, embedder: failer as never, breaker: breaker as never, batchSize: 10 });
    expect(breaker.snapshot().state).toBe("open");
    now += CHUNK_OUTAGE_COOLDOWN_MS + 1;
    expect(breaker.snapshot().state).toBe("half-open");
    // Transient sqlite error on the first chunkText: the sweep throws with
    // zero reported outcomes and the half-open probe consumed.
    const flaky = fakeStore(["x"], outage500());
    (flaky as unknown as { chunkText: () => Promise<never> }).chunkText = async () => { throw new Error("SQLITE_BUSY"); };
    await expect(sweepChunkEmbeddings({ store: flaky, embedder: failer as never, breaker: breaker as never, batchSize: 10 })).rejects.toThrow(/SQLITE_BUSY/);
    // The probe must be released: the next tick may probe again instead of
    // wedging on outageOpen until restart.
    expect(breaker.allow()).toBe(true);
  });
});

describe("chunk sweep contention accounting", () => {
  it("treats provider lock text as a provider failure", async () => {
    const store = fakeStore(["s1"], null);
    const report = await sweepChunkEmbeddings({ store, embedder: { embed: async () => { throw new Error("database is locked"); } } as never, breaker: createChunkOutageBreaker() });
    expect(report.failed).toBe(1);
    expect(store.attempts.get("s1")).toBe(1);
  });

  it("counts a failed persistence as a single deferral", async () => {
    const store = fakeStore(["s1"], null);
    store.markChunkEmbedPending = async () => { throw new Error("database is locked"); };
    const report = await sweepChunkEmbeddings({ store, embedder: { embed: async () => { throw badInput400(); } } as never, breaker: createChunkOutageBreaker() });
    expect(report.failed).toBe(0);
    expect(report.deferred).toBe(1);
  });

  it("does not double count a deferred outage on persistence contention", async () => {
    const store = fakeStore(["s1"], null);
    store.deferChunkEmbedPending = async () => { throw new Error("database is locked"); };
    const report = await sweepChunkEmbeddings({ store, embedder: { embed: async () => { throw outage500(); } } as never, breaker: createChunkOutageBreaker() });
    expect(report.failed).toBe(0);
    expect(report.deferred).toBe(1);
  });
});
