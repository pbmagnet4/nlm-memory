/**
 * T1769 — backlog-age check wiring.
 *
 * Classifier: PROXY over the shared ingest backlog (pending transcripts +
 * classifier progress recency) — file mtime is never an input, quiet periods
 * never trip, and unknown samplers leave state untouched.
 *
 * Embedding: oldest pending entry across the fact and chunk retry queues
 * (durable first-enqueue times). Mixed known + NULL ages never read healthy
 * and never recover, but any known entry past the target still pages.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkClassifierBacklogAndAlert,
  checkEmbeddingBacklogAndAlert,
  type ClassifierActive,
  type ClassifierProgress,
} from "../../../../src/core/alerts/check-and-alert.js";
import type { IngestLagReport } from "../../../../src/core/health/ingest-lag.js";
import type { PendingBacklogAge } from "../../../../src/core/facts/embed-missing.js";
import type { AlertState } from "../../../../src/core/alerts/alert-state.js";

const NOW = new Date("2026-11-29T12:00:00Z");
const MIN = 60_000;
const OLD = new Date(NOW.getTime() - 30 * MIN).toISOString();
const FRESH = new Date(NOW.getTime() - 5 * MIN).toISOString();

function ingestReport(pending: number): IngestLagReport {
  return {
    adapters: {
      "claude-code": { pending, parked: 0, unreadable: 0, oldest_pending_at: OLD, oldest_eligible_at: OLD },
    },
    last_success_at: null,
    last_progress_at: null,
    timeouts_1h: 0,
    errors_1h: 0,
    lagging: false,
    summary: `${pending} pending`,
  };
}

function progress(lastProgressAt: number | null, startedAt: number = NOW.getTime() - 60 * MIN): ClassifierProgress {
  return { startedAt, lastProgressAt };
}

const quietActive: ClassifierActive = { count: 0, oldestStartedAt: null };
const activeSince = (startedAt: number, count = 1): ClassifierActive => ({ count, oldestStartedAt: startedAt });

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "nlm-alert-bl-"));
  const statePath = join(tmp, "alert-state.json");
  let posts = 0;
  let lastType: unknown;
  let lastSummary: unknown;
  process.env["NLM_ALERT_WEBHOOK"] = "https://example.test/hook";
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    posts += 1;
    try {
      const body = JSON.parse(init?.body as string) as { type?: unknown; data?: { current?: unknown } };
      lastType = body.type;
      lastSummary = body.data?.current;
    } catch {
      lastType = undefined;
    }
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  return {
    tmp,
    statePath,
    deps: () => ({ now: () => NOW, fetchImpl, statePath }),
    counts: () => posts,
    last: () => ({ type: lastType, summary: lastSummary }),
  };
}

describe("checkClassifierBacklogAndAlert", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  afterEach(() => {
    rmSync(ctx.tmp, { recursive: true, force: true });
    delete process.env["NLM_ALERT_WEBHOOK"];
  });

  it("fires on the 2nd consecutive stalled check and persists the episode", async () => {
    const stalled = progress(NOW.getTime() - 30 * MIN);
    await checkClassifierBacklogAndAlert(async () => ingestReport(3), async () => stalled, async () => quietActive, ctx.deps());
    expect(ctx.counts()).toBe(0);
    await checkClassifierBacklogAndAlert(async () => ingestReport(3), async () => stalled, async () => quietActive, ctx.deps());
    expect(ctx.counts()).toBe(1);
    expect(ctx.last().type).toBe("nlm.health.classifier_backlog");
    expect(ctx.last().summary).toContain("3 pending");
    const persisted = JSON.parse(readFileSync(ctx.statePath, "utf8")) as AlertState;
    expect(persisted.classifierBacklog.alerted).toBe(true);
  });

  it("stays quiet while idle even with zero progress (quiet period never trips)", async () => {
    await checkClassifierBacklogAndAlert(async () => ingestReport(0), async () => progress(null), async () => quietActive, ctx.deps());
    await checkClassifierBacklogAndAlert(async () => ingestReport(0), async () => progress(null), async () => quietActive, ctx.deps());
    expect(ctx.counts()).toBe(0);
  });

  it("stays quiet while progress is recent, even with old file mtime present", async () => {
    // The report's oldest_pending_at is a 30-minute-old mtime, but the
    // classifier progressed 1 minute ago: not a classifier stall.
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(3),
      async () => progress(NOW.getTime() - MIN),
      async () => quietActive,
      ctx.deps(),
    );
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(3),
      async () => progress(NOW.getTime() - MIN),
      async () => quietActive,
      ctx.deps(),
    );
    expect(ctx.counts()).toBe(0);
  });

  it("treats a fresh daemon with no progress as unknown, not idle and not over-age", async () => {
    const boot = NOW.getTime() - 5 * MIN;
    await checkClassifierBacklogAndAlert(async () => ingestReport(2), async () => progress(null, boot), async () => quietActive, ctx.deps());
    await checkClassifierBacklogAndAlert(async () => ingestReport(2), async () => progress(null, boot), async () => quietActive, ctx.deps());
    expect(ctx.counts()).toBe(0);
    expect(existsSync(ctx.statePath)).toBe(true);
    const persisted = JSON.parse(readFileSync(ctx.statePath, "utf8")) as AlertState;
    expect(persisted.classifierBacklog).toEqual({ overAgeStreak: 0, since: null, alerted: false });
  });

  it("recovers when progress resumes after an alert", async () => {
    const stalled = progress(NOW.getTime() - 30 * MIN);
    await checkClassifierBacklogAndAlert(async () => ingestReport(1), async () => stalled, async () => quietActive, ctx.deps());
    await checkClassifierBacklogAndAlert(async () => ingestReport(1), async () => stalled, async () => quietActive, ctx.deps());
    expect(ctx.counts()).toBe(1);

    await checkClassifierBacklogAndAlert(
      async () => ingestReport(1),
      async () => progress(NOW.getTime() - MIN),
      async () => quietActive,
      ctx.deps(),
    );
    expect(ctx.counts()).toBe(2);
    expect(ctx.last().summary).toBe("caught up");
  });

  it("leaves state untouched when a sampler is unknown", async () => {
    await expect(
      checkClassifierBacklogAndAlert(
        async () => { throw new Error("store down"); },
        async () => progress(NOW.getTime()),
        async () => quietActive,
        ctx.deps(),
      ),
    ).rejects.toThrow("store down");
    expect(existsSync(ctx.statePath)).toBe(false);
  });

  it("pages an in-flight call past the target with nothing else waiting", async () => {
    const hung = activeSince(NOW.getTime() - 30 * MIN);
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(0),
      async () => progress(NOW.getTime() - MIN),
      async () => hung,
      ctx.deps(),
    );
    expect(ctx.counts()).toBe(0);
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(0),
      async () => progress(NOW.getTime() - MIN),
      async () => hung,
      ctx.deps(),
    );
    expect(ctx.counts()).toBe(1);
    expect(ctx.last().type).toBe("nlm.health.classifier_backlog");
    expect(ctx.last().summary).toContain("in-flight");
    // No session ids, paths, or text in the payload — counts and ages only.
    expect(ctx.last().summary).not.toContain("cc_test");
  });

  it("stays quiet while the in-flight call is young", async () => {
    const fresh = activeSince(NOW.getTime() - MIN);
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(0),
      async () => progress(null),
      async () => fresh,
      ctx.deps(),
    );
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(0),
      async () => progress(null),
      async () => fresh,
      ctx.deps(),
    );
    expect(ctx.counts()).toBe(0);
  });

  it("names both facets when progress stalls and a call hangs", async () => {
    const stalled = progress(NOW.getTime() - 30 * MIN);
    const hung = activeSince(NOW.getTime() - 45 * MIN, 2);
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(3),
      async () => stalled,
      async () => hung,
      ctx.deps(),
    );
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(3),
      async () => stalled,
      async () => hung,
      ctx.deps(),
    );
    expect(ctx.counts()).toBe(1);
    expect(ctx.last().summary).toContain("3 pending");
    expect(ctx.last().summary).toContain("2 classifications in-flight");
  });

  it("treats timestamp-less active as unknown, never idle", async () => {
    const noTime: ClassifierActive = { count: 1, oldestStartedAt: null };
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(0),
      async () => progress(null),
      async () => noTime,
      ctx.deps(),
    );
    await checkClassifierBacklogAndAlert(
      async () => ingestReport(0),
      async () => progress(null),
      async () => noTime,
      ctx.deps(),
    );
    expect(ctx.counts()).toBe(0);
    const persisted = JSON.parse(readFileSync(ctx.statePath, "utf8")) as AlertState;
    expect(persisted.classifierBacklog).toEqual({ overAgeStreak: 0, since: null, alerted: false });
  });
});

describe("checkEmbeddingBacklogAndAlert", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  afterEach(() => {
    rmSync(ctx.tmp, { recursive: true, force: true });
    delete process.env["NLM_ALERT_WEBHOOK"];
  });

  const facts = (pending: number, oldestAt: string | null): PendingBacklogAge => ({ pending, oldestAt });
  const noFacts: PendingBacklogAge = { pending: 0, oldestAt: null };
  const noChunks: PendingBacklogAge = { pending: 0, oldestAt: null };

  it("fires on the 2nd consecutive over-age check, naming the lane", async () => {
    await checkEmbeddingBacklogAndAlert(async () => facts(2, OLD), async () => noChunks, ctx.deps());
    expect(ctx.counts()).toBe(0);
    await checkEmbeddingBacklogAndAlert(async () => facts(2, OLD), async () => noChunks, ctx.deps());
    expect(ctx.counts()).toBe(1);
    expect(ctx.last().type).toBe("nlm.health.embedding_backlog");
    expect(ctx.last().summary).toContain("facts");
  });

  it("pages the oldest lane across facts and chunks", async () => {
    await checkEmbeddingBacklogAndAlert(async () => facts(1, FRESH), async () => ({ pending: 1, oldestAt: OLD }), ctx.deps());
    await checkEmbeddingBacklogAndAlert(async () => facts(1, FRESH), async () => ({ pending: 1, oldestAt: OLD }), ctx.deps());
    expect(ctx.counts()).toBe(1);
    expect(ctx.last().summary).toContain("chunks");
  });

  it("stays quiet while idle and recovers on drain", async () => {
    await checkEmbeddingBacklogAndAlert(async () => noFacts, async () => noChunks, ctx.deps());
    expect(ctx.counts()).toBe(0);

    await checkEmbeddingBacklogAndAlert(async () => facts(1, OLD), async () => noChunks, ctx.deps());
    await checkEmbeddingBacklogAndAlert(async () => facts(1, OLD), async () => noChunks, ctx.deps());
    expect(ctx.counts()).toBe(1);

    await checkEmbeddingBacklogAndAlert(async () => noFacts, async () => noChunks, ctx.deps());
    expect(ctx.counts()).toBe(2);
  });

  it("still pages on a known over-age entry while unknown-age rows remain", async () => {
    const mixedFacts: PendingBacklogAge = { pending: 1, oldestAt: OLD };
    const unknownChunks: PendingBacklogAge = { pending: 2, oldestAt: null };
    await checkEmbeddingBacklogAndAlert(async () => mixedFacts, async () => unknownChunks, ctx.deps());
    await checkEmbeddingBacklogAndAlert(async () => mixedFacts, async () => unknownChunks, ctx.deps());
    expect(ctx.counts()).toBe(1);
    expect(ctx.last().summary).toContain("unknown-age");
  });

  it("never reads healthy and never recovers while unknown-age rows remain", async () => {
    // Young known fact + legacy chunk rows with no timestamp: unknown, and it
    // must not clear an armed alert either.
    const youngFacts: PendingBacklogAge = { pending: 1, oldestAt: FRESH };
    const unknownChunks: PendingBacklogAge = { pending: 2, oldestAt: null };

    await checkEmbeddingBacklogAndAlert(async () => youngFacts, async () => unknownChunks, ctx.deps());
    await checkEmbeddingBacklogAndAlert(async () => youngFacts, async () => unknownChunks, ctx.deps());
    expect(ctx.counts()).toBe(0);
    expect(existsSync(ctx.statePath)).toBe(true);
    const persisted = JSON.parse(readFileSync(ctx.statePath, "utf8")) as AlertState;
    expect(persisted.embeddingBacklog).toEqual({ overAgeStreak: 0, since: null, alerted: false });

    // Arm an alert on facts alone, then leave only unknown-age chunks: the
    // armed alert must stay armed — no recovery while unknown remains.
    await checkEmbeddingBacklogAndAlert(async () => facts(1, OLD), async () => noChunks, ctx.deps());
    await checkEmbeddingBacklogAndAlert(async () => facts(1, OLD), async () => noChunks, ctx.deps());
    expect(ctx.counts()).toBe(1);
    await checkEmbeddingBacklogAndAlert(async () => noFacts, async () => unknownChunks, ctx.deps());
    expect(ctx.counts()).toBe(1);
    const armed = JSON.parse(readFileSync(ctx.statePath, "utf8")) as AlertState;
    expect(armed.embeddingBacklog.alerted).toBe(true);
  });

  it("leaves state untouched when a sampler throws", async () => {
    await expect(
      checkEmbeddingBacklogAndAlert(
        async () => { throw new Error("store down"); },
        async () => noChunks,
        ctx.deps(),
      ),
    ).rejects.toThrow("store down");
    expect(existsSync(ctx.statePath)).toBe(false);
  });
});
