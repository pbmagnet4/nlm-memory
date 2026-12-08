import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { OpenCodeAdapter } from "../../../../src/core/adapters/opencode.js";

const readerState = vi.hoisted(() => ({ constructed: 0, closed: 0 }));

// Count PooledFileReader boots vs closes across lag passes: each pass builds
// fresh adapters, so the reader count must stay balanced (no accumulation).
vi.mock("../../../../src/core/adapters/pooled-file-reader.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../../src/core/adapters/pooled-file-reader.js")>();
  return {
    ...mod,
    PooledFileReader: class extends mod.PooledFileReader {
      constructor(...args: ConstructorParameters<typeof mod.PooledFileReader>) {
        super(...args);
        readerState.constructed += 1;
      }
      override async close(): Promise<void> {
        readerState.closed += 1;
        return super.close();
      }
    },
  };
});
import {
  StatManyPartialFailure,
  type TranscriptAdapter,
} from "../../../../src/ports/transcript-adapter.js";
import {
  recordClassifyFailure,
  recordClassifySuccess,
  recordIngestProgress,
  resetClassifyOutcomes,
} from "../../../../src/core/health/classify-outcomes.js";
import {
  adapterStateReader,
  computeIngestLag,
  createIngestLagMonitor,
  ingestLagThresholdHours,
  LOOKBACK_MS,
  STAT_BATCH_PATHS,
  type AdapterStateEntry,
  type IngestLagDeps,
} from "../../../../src/core/health/ingest-lag.js";
import {
  buildSloResponse,
  computeIngestSample,
  createSloMetricsStore,
} from "../../../../src/core/health/slo-metrics.js";
import { MAX_CLASSIFY_FAILURES, recordClassified } from "../../../../src/core/scheduler/scan-once.js";
import { SqliteReadPool } from "../../../../src/core/storage/sqlite-read-pool.js";
import { SqliteSessionStore } from "../../../../src/core/storage/sqlite-session-store.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-10-27T12:00:00Z");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nlm-lag-"));
  resetClassifyOutcomes(NOW - 10 * HOUR);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, size: number, ageMs: number): string {
  const path = join(dir, name);
  writeFileSync(path, "x".repeat(size));
  const t = (NOW - ageMs) / 1000;
  utimesSync(path, t, t);
  return path;
}

function adapter(name: string, paths: string[]): TranscriptAdapter {
  return { name, discover: async () => paths } as unknown as TranscriptAdapter;
}

function deps(
  adapters: TranscriptAdapter[],
  state: Record<string, Record<string, AdapterStateEntry>> = {},
  thresholdHours = 6,
): IngestLagDeps {
  return {
    listAdapters: async () => adapters,
    readState: async (name) => new Map(Object.entries(state[name] ?? {})),
    idleMinutes: 15,
    thresholdHours,
    schedulerIntervalMs: 30 * 60_000,
  };
}

describe("computeIngestLag", () => {
  it("counts unseen and grown files as pending, parked files apart, and finds the oldest", async () => {
    const unseen = file("unseen", 10, 3 * HOUR);
    const grown = file("grown", 20, 1 * HOUR);
    const done = file("done", 30, 2 * HOUR);
    const parked = file("parked", 40, 5 * HOUR);
    const parkedGrown = file("parked-grown", 50, 4 * HOUR);
    const active = file("active", 5, 60_000);
    recordClassifySuccess(NOW - 1000);
    recordIngestProgress(NOW - 1000);
    const report = await computeIngestLag(
      deps(
        [adapter("claude-code", [unseen, grown, done, parked, parkedGrown, active])],
        {
          "claude-code": {
            [grown]: { fileSize: 5, failureCount: 0 },
            [done]: { fileSize: 30, failureCount: 0 },
            [parked]: { fileSize: 40, failureCount: MAX_CLASSIFY_FAILURES },
            [parkedGrown]: { fileSize: 7, failureCount: MAX_CLASSIFY_FAILURES },
          },
        },
      ),
      NOW,
    );
    expect(report.adapters["claude-code"]).toEqual({
      pending: 3,
      parked: 1,
      unreadable: 0,
      oldest_pending_at: new Date(NOW - 4 * HOUR).toISOString(),
      oldest_eligible_at: new Date(NOW - 4 * HOUR + 15 * 60_000).toISOString(),
    });
    expect(report.lagging).toBe(false);
    expect(report.summary).toBe("3 pending, oldest 3h, 1 ok/1h");
  });

  it("reports per adapter and ignores vanished files", async () => {
    const a = file("a", 1, 2 * HOUR);
    const b = file("b", 1, 3 * HOUR);
    const report = await computeIngestLag(
      deps([adapter("pi", [a, join(dir, "gone")]), adapter("codex", [b])]),
      NOW,
    );
    expect(report.adapters["pi"]?.pending).toBe(1);
    expect(report.adapters["codex"]?.oldest_pending_at).toBe(new Date(NOW - 3 * HOUR).toISOString());
  });

  it("asks the adapter only for files modified inside the lookback window", async () => {
    let since: Date | undefined;
    const spy = {
      name: "pi",
      discover: async (o?: { since?: Date }) => {
        since = o?.since;
        return [];
      },
    } as unknown as TranscriptAdapter;
    await computeIngestLag(deps([spy]), NOW);
    expect(since?.getTime()).toBe(NOW - LOOKBACK_MS);
  });

  it("aggregates sources that share an adapter name", async () => {
    const a = file("a", 1, 2 * HOUR);
    const b = file("b", 1, 3 * HOUR);
    const c = file("c", 1, 1 * HOUR);
    const report = await computeIngestLag(
      deps([adapter("hermes-agent", [a, c]), adapter("hermes-agent", [b])]),
      NOW,
    );
    expect(report.adapters["hermes-agent"]).toEqual({
      pending: 3,
      parked: 0,
      unreadable: 0,
      oldest_pending_at: new Date(NOW - 3 * HOUR).toISOString(),
      oldest_eligible_at: new Date(NOW - 3 * HOUR + 15 * 60_000).toISOString(),
    });
  });

  it("marks only the failed statMany chunk unreadable and keeps the rest", async () => {
    const good = file("good", 1, 2 * HOUR);
    const bad = join(dir, "bad");
    const partial = {
      name: "hermes-agent",
      discover: async () => [good, bad],
      statMany: async () => {
        throw new StatManyPartialFailure(
          [bad],
          new Map([[good, { mtimeMs: NOW - 2 * HOUR, size: 1 }]]),
          "database is locked",
        );
      },
    } as unknown as TranscriptAdapter;
    const report = await computeIngestLag(deps([partial]), NOW);
    expect(report.adapters["hermes-agent"]).toMatchObject({ pending: 1, unreadable: 1 });
  });

  it("counts a source whose stat throws as unreadable without failing the pass", async () => {
    const a = file("a", 1, 2 * HOUR);
    const flaky = {
      name: "hermes-agent",
      discover: async () => ["bad", a],
      stat: (p: string) => {
        if (p === "bad") throw new Error("database is locked");
        return { mtimeMs: NOW - 2 * HOUR, size: 1 };
      },
    } as unknown as TranscriptAdapter;
    const report = await computeIngestLag(deps([flaky]), NOW);
    expect(report.adapters["hermes-agent"]).toMatchObject({ pending: 1, unreadable: 1 });
    expect(report.summary).toBe("1 pending, oldest 1h, 0 ok/1h, 1 unreadable");
  });

  it("isolates an adapter whose discover throws without failing the pass", async () => {
    const a = file("a", 1, 2 * HOUR);
    const broken = {
      name: "opencode",
      discover: async () => {
        throw new Error("opencode.db at /x/opencode.db has neither session_v2 nor session tables");
      },
    } as unknown as TranscriptAdapter;
    const lines: string[] = [];
    const report = await computeIngestLag(
      { ...deps([broken, adapter("pi", [a])]), logger: (m: string) => lines.push(m) },
      NOW,
    );
    expect(report.adapters["pi"]?.pending).toBe(1);
    expect(report.adapters["opencode"]).toMatchObject({ pending: 0, parked: 0, unreadable: 1 });
    expect(lines.join("\n")).toContain("opencode");
  });

  it("is caught up with no pending files", async () => {
    const report = await computeIngestLag(deps([adapter("pi", [])]), NOW);
    expect(report).toMatchObject({ lagging: false, last_success_at: null, summary: "0 pending, 0 ok/1h" });
  });

  describe("eligibility-based lag (T3331 follow-up)", () => {
    it("measures wait past the idle gate, not since last write", async () => {
      // Last write 19 min ago: 15 min idle-gated, 4 min eligible-and-waiting.
      const f = file("s", 10, 19 * 60_000);
      const report = await computeIngestLag(deps([adapter("cc", [f])]), NOW);
      expect(report.adapters["cc"]).toEqual({
        pending: 1,
        parked: 0,
        unreadable: 0,
        oldest_pending_at: new Date(NOW - 19 * 60_000).toISOString(),
        oldest_eligible_at: new Date(NOW - 4 * 60_000).toISOString(),
      });
      expect(report.summary).toBe("1 pending, oldest 4m, 0 ok/1h");
      expect(report.lagging).toBe(false);
      // The SLO gauge reads the same wait: under the 10-min tick, not 19.
      expect(computeIngestSample(report, NOW).lagMinutes).toBe(4);
    });

    it("a session ingested on the next tick drops out of the lag", async () => {
      const f = file("s", 10, 19 * 60_000);
      const report = await computeIngestLag(
        deps([adapter("cc", [f])], { cc: { [f]: { fileSize: 10, failureCount: 0 } } }),
        NOW,
      );
      expect(report.adapters["cc"]?.pending).toBe(0);
      expect(computeIngestSample(report, NOW).lagMinutes).toBeNull();
    });

    it("a genuinely stuck session still breaches the 15-min SLO", async () => {
      const f = file("stuck", 10, 2 * HOUR + 15 * 60_000);
      const report = await computeIngestLag(deps([adapter("cc", [f])], {}, 1), NOW);
      expect(computeIngestSample(report, NOW).lagMinutes).toBe(120);
      expect(report.lagging).toBe(true);
      const store = createSloMetricsStore({ hookLogPath: join(dir, "hook.log"), statePath: join(dir, "slo.json"), now: () => NOW });
      store.recordIngestReport(report);
      expect(buildSloResponse(store.snapshot(), "24h", NOW).breaches).toContain("lagMinutes");
    });
  });

  describe("lagging thresholds", () => {
    it("is not lagging when the oldest wait past eligibility is exactly at the threshold", async () => {
      recordIngestProgress(NOW - 1000);
      const f = file("f", 1, 6 * HOUR + 15 * 60_000);
      expect((await computeIngestLag(deps([adapter("pi", [f])]), NOW)).lagging).toBe(false);
    });

    it("is lagging when the oldest wait past eligibility is past the threshold", async () => {
      recordIngestProgress(NOW - 1000);
      const f = file("f", 1, 6 * HOUR + 15 * 60_000 + 1000);
      expect((await computeIngestLag(deps([adapter("pi", [f])]), NOW)).lagging).toBe(true);
    });

    it("is not lagging when the mtime is past the threshold but eligibility is not", async () => {
      recordIngestProgress(NOW - 1000);
      const f = file("f", 1, 6 * HOUR + 10 * 60_000);
      const report = await computeIngestLag(deps([adapter("pi", [f])]), NOW);
      expect(report.adapters["pi"]?.pending).toBe(1);
      expect(report.lagging).toBe(false);
    });

    it("honors a custom threshold", async () => {
      recordIngestProgress(NOW - 1000);
      const f = file("f", 1, 2 * HOUR);
      expect((await computeIngestLag(deps([adapter("pi", [f])], {}, 1), NOW)).lagging).toBe(true);
    });

    it("is lagging when a file has waited three ticks and there was no progress for three ticks", async () => {
      recordIngestProgress(NOW - 90 * 60_000 - 1000);
      const f = file("f", 1, 2 * HOUR);
      expect((await computeIngestLag(deps([adapter("pi", [f])]), NOW)).lagging).toBe(true);
    });

    it("is not lagging when progress is within three ticks", async () => {
      recordIngestProgress(NOW - 90 * 60_000 + 1000);
      const f = file("f", 1, 2 * HOUR);
      expect((await computeIngestLag(deps([adapter("pi", [f])]), NOW)).lagging).toBe(false);
    });

    it("does not read a quiet period followed by one new session as lagging", async () => {
      recordIngestProgress(NOW - 8 * HOUR);
      const f = file("f", 1, 20 * 60_000);
      const report = await computeIngestLag(deps([adapter("pi", [f])]), NOW);
      expect(report.adapters["pi"]?.pending).toBe(1);
      expect(report.lagging).toBe(false);
    });

    it("does not read gate-skip-only activity as stalled", async () => {
      recordClassifySuccess(NOW - 3 * HOUR);
      recordIngestProgress(NOW - 60_000);
      const f = file("f", 1, 1 * HOUR);
      const report = await computeIngestLag(deps([adapter("pi", [f])]), NOW);
      expect(report.lagging).toBe(false);
      expect(report.last_progress_at).toBe(new Date(NOW - 60_000).toISOString());
      expect(report.last_success_at).toBe(new Date(NOW - 3 * HOUR).toISOString());
    });

    it("gives a freshly started daemon an hour before 'no success' counts", async () => {
      resetClassifyOutcomes(NOW - 10 * 60_000);
      const f = file("f", 1, 1 * HOUR);
      expect((await computeIngestLag(deps([adapter("pi", [f])]), NOW)).lagging).toBe(false);
    });
  });

  it("reports rolling-window failure counts and the last success", async () => {
    recordClassifySuccess(NOW - 30 * 60_000);
    recordClassifyFailure("timeout", NOW - 2 * HOUR);
    recordClassifyFailure("timeout", NOW - 10 * 60_000);
    recordClassifyFailure("error", NOW - 5 * 60_000);
    const report = await computeIngestLag(deps([]), NOW);
    expect(report.timeouts_1h).toBe(1);
    expect(report.errors_1h).toBe(1);
    expect(report.last_success_at).toBe(new Date(NOW - 30 * 60_000).toISOString());
  });
});

describe("createIngestLagMonitor", () => {
  it("serves the cached report for 60s, then recomputes", async () => {
    let calls = 0;
    let now = NOW;
    const monitor = createIngestLagMonitor(
      { ...deps([]), listAdapters: async () => { calls += 1; return []; } },
      () => now,
    );
    await monitor.get();
    now += 59_000;
    await monitor.get();
    expect(calls).toBe(1);
    now += 2_000;
    await monitor.get();
    expect(calls).toBe(2);
  });
});

describe("ingestLagThresholdHours", () => {
  it("defaults to 6 and rejects junk", () => {
    expect(ingestLagThresholdHours({})).toBe(6);
    expect(ingestLagThresholdHours({ NLM_INGEST_LAG_ALERT_HOURS: "abc" })).toBe(6);
    expect(ingestLagThresholdHours({ NLM_INGEST_LAG_ALERT_HOURS: "-1" })).toBe(6);
    expect(ingestLagThresholdHours({ NLM_INGEST_LAG_ALERT_HOURS: "12" })).toBe(12);
  });
});

/**
 * T1757 Part 3 — the stat pass is what put `alert-health took 4949ms (sync slice
 * 1229.5ms)` in the live log: `statSource` is `statSync`, and the loop over the
 * whole 14-day discovery list had no `await` in its body, so the entire pass was
 * one synchronous slice inside a job that runs every 5 minutes. It is now batched
 * with a yield between batches, and both the stat loop and the `adapter_state`
 * read report their own `[loop] sync ..` slice. What must not change is the
 * report: same paths, same order, same counters.
 */
describe("computeIngestLag pacing", () => {
  function corpus(count: number): string[] {
    // Sizes and mtimes that make the counters non-trivial: half unseen, half
    // already-ingested-and-unchanged, one parked, one still-active.
    return Array.from({ length: count }, (_, i) =>
      file(`s${i}`, 10 + i, i % 4 === 0 ? 5 * HOUR : 1 * HOUR),
    );
  }

  it("yields between batches and reports exactly what one slice reported", async () => {
    const paths = corpus(9);
    const state = {
      "claude-code": Object.fromEntries(
        paths
          .filter((_, i) => i % 2 === 1)
          .map((p) => [p, { fileSize: 999, failureCount: MAX_CLASSIFY_FAILURES } as AdapterStateEntry]),
      ),
    };
    let yields = 0;
    const countYields = async () => {
      yields += 1;
    };
    const unbatched = await computeIngestLag(deps([adapter("claude-code", paths)], state), NOW);
    const batched = await computeIngestLag(
      {
        ...deps([adapter("claude-code", paths)], state),
        yieldEveryPaths: 2,
        yieldFn: countYields,
      },
      NOW,
    );
    expect(batched).toEqual(unbatched);
    expect(batched.adapters["claude-code"]!.pending).toBeGreaterThan(0);
    // 9 paths, 2 per batch → batches at 0,2,4,6,8; no trailing yield.
    expect(yields).toBe(4);
  });

  it("defaults to batching rather than one synchronous pass", () => {
    expect(STAT_BATCH_PATHS).toBeLessThan(1_000);
  });

  it("stats each batch with bounded concurrency, yielding between batches", async () => {
    const paths = corpus(100);
    let inflight = 0;
    let maxInflight = 0;
    let statsDone = 0;
    let yieldsBeforeStatsDone = 0;
    const d = {
      ...deps([adapter("claude-code", paths)]),
      yieldEveryPaths: 10,
      yieldFn: async () => {
        if (statsDone < paths.length) yieldsBeforeStatsDone += 1;
      },
      statFile: async (p: string) => {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        try {
          await new Promise((r) => setTimeout(r, 2));
          const st = await import("node:fs/promises").then((fs) => fs.stat(p));
          return { mtimeMs: st.mtimeMs, size: st.size };
        } finally {
          inflight -= 1;
          statsDone += 1;
        }
      },
    };
    const report = await computeIngestLag(d, NOW);
    // The instrumented seam must actually drive the pass.
    expect(statsDone).toBe(paths.length);
    expect(report.adapters["claude-code"]!.pending).toBeGreaterThan(0);
    // Bounded like scan-once STAT_CONCURRENCY, never one promise per path.
    expect(maxInflight).toBeLessThanOrEqual(32);
    // Yields gate stat I/O, not just counting: some yield fires before the
    // last stat resolves (10 batches of 10 → 9 yields, all mid-stat).
    expect(yieldsBeforeStatsDone).toBe(9);
  });

  it("emits no [loop] sync line for the stat pass (T3358: async stat)", async () => {
    const lines: string[] = [];
    const report = await computeIngestLag(
      { ...deps([adapter("claude-code", corpus(3))]), loopLogger: (m) => lines.push(m), loopThresholdMs: 0 },
      NOW,
    );
    expect(lines.filter((l) => l.startsWith("[loop] sync ingest-lag:stat:"))).toHaveLength(0);
    expect(report.adapters["claude-code"]!.pending).toBeGreaterThan(0);
  });
});

describe("adapterStateReader", () => {
  const MIGRATIONS = resolve(__dirname, "../../../../migrations");
  let storeDir: string;
  let sessions: SqliteSessionStore;

  beforeEach(() => {
    storeDir = mkdtempSync(join(tmpdir(), "nlm-lag-store-"));
    sessions = new SqliteSessionStore({
      dbPath: join(storeDir, "t.sqlite"),
      migrationsDir: MIGRATIONS,
    });
  });
  afterEach(async () => {
    await sessions.close();
    rmSync(storeDir, { recursive: true, force: true });
  });

  it("reads adapter_state unchanged with no sync slice (T3358: worker read)", async () => {
    const db = sessions.rawDb();
    recordClassified(db, "claude-code", "/transcripts/a.jsonl", "sess_a", 11);
    recordClassified(db, "claude-code", "/transcripts/b.jsonl", "sess_b", 22);
    recordClassified(db, "codex", "/transcripts/c.jsonl", "sess_c", 33);
    const lines: string[] = [];
    const read = adapterStateReader(sessions, { thresholdMs: 0, logger: (m) => lines.push(m) });
    const rows = await read("claude-code");
    expect([...rows.keys()].sort()).toEqual(["/transcripts/a.jsonl", "/transcripts/b.jsonl"]);
    expect(rows.get("/transcripts/a.jsonl")).toEqual({ fileSize: 11, failureCount: 0 });
    expect(lines.filter((l) => l.startsWith("[loop] sync ingest-lag:adapter_state:"))).toHaveLength(0);
  });

  it("uses the store pool when present with identical rows (T3363)", async () => {
    const db = sessions.rawDb();
    recordClassified(db, "claude-code", "/transcripts/a.jsonl", "sess_a", 11);
    const labels: string[] = [];
    const pool = new SqliteReadPool(join(storeDir, "t.sqlite"), 1, (label) => labels.push(label));
    sessions.readPool = pool;
    try {
      const rows = await adapterStateReader(sessions, { thresholdMs: 0, logger: () => {} })("claude-code");
      expect([...rows.keys()]).toEqual(["/transcripts/a.jsonl"]);
      expect(rows.get("/transcripts/a.jsonl")).toEqual({ fileSize: 11, failureCount: 0 });
      expect(labels).toEqual(["ingest-lag adapter_state:claude-code worker"]);
    } finally {
      await pool.close();
      sessions.readPool = undefined;
    }
  });
});

describe("computeIngestLag adapter lifecycle (T3363)", () => {
  it("boots at most one reader worker per adapter per pass and closes it", async () => {
    const odb = join(dir, "opencode.db");
    const seed = new Database(odb);
    seed.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER, time_archived INTEGER);");
    // An hour old (ms, matching production units): inside the 14d discover
    // lookback but past the 15min idle gate.
    seed.prepare("INSERT INTO session_v2 (id, time_updated) VALUES ('s0', ?)").run(NOW - 3_600_000);
    seed.close();
    readerState.constructed = 0;
    readerState.closed = 0;
    for (let i = 0; i < 3; i++) {
      // The daemon builds fresh adapters per pass (sources can change at
      // runtime); each pass must close what it built.
      const report = await computeIngestLag(deps([new OpenCodeAdapter({ dbPath: odb })]), NOW);
      expect(report.adapters["opencode"]?.pending).toBe(1);
    }
    expect(readerState.constructed).toBe(3);
    expect(readerState.closed).toBe(3);
  });

  it("keeps a healthy pass result and logs when close rejects after success", async () => {
    const old = file("old", 10, 3 * HOUR);
    const logged: string[] = [];
    const closing = {
      name: "codex",
      discover: async () => [old],
      close: async () => { throw new Error("close boom"); },
    } as unknown as TranscriptAdapter;
    const report = await computeIngestLag({ ...deps([closing]), logger: (m) => logged.push(m) }, NOW);
    expect(report.adapters["codex"]?.pending).toBe(1);
    expect(logged.some((l) => l.includes("close failed") && l.includes("close boom"))).toBe(true);
  });

  it("surfaces the original error, not the close error, when the pass fails", async () => {
    const closing = {
      name: "codex",
      discover: async () => [],
      close: async () => { throw new Error("close boom"); },
    } as unknown as TranscriptAdapter;
    await expect(computeIngestLag(
      { ...deps([closing]), readState: async () => { throw new Error("state db gone"); } },
      NOW,
    )).rejects.toThrow("state db gone");
  });

  it("keeps a healthy pass result when close throws synchronously", async () => {
    const old = file("old-sync", 10, 3 * HOUR);
    const logged: string[] = [];
    const closing = {
      name: "codex",
      discover: async () => [old],
      close: () => { throw new Error("sync boom"); },
    } as unknown as TranscriptAdapter;
    const report = await computeIngestLag({ ...deps([closing]), logger: (m) => logged.push(m) }, NOW);
    expect(report.adapters["codex"]?.pending).toBe(1);
    expect(logged.some((l) => l.includes("sync boom"))).toBe(true);
  });
});
