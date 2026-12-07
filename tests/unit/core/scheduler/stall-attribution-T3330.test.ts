import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLoopLagMonitor } from "../../../../src/core/scheduler/loop-monitor.js";
import { createSloMetricsStore } from "../../../../src/core/health/slo-metrics.js";
import { sqliteCacheSizeKb } from "../../../../src/core/storage/sqlite-cache.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const blockMs = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* sync spin shaped like a better-sqlite3 full scan */
  }
};

describe("T3330 stall attribution reaches the observer", () => {
  it("onStallObserved receives the active-job snapshot", async () => {
    const seen: Array<readonly string[]> = [];
    const monitor = startLoopLagMonitor({
      logger: () => {},
      autoStart: false,
      resolutionMs: 5,
      stallThresholdMs: 40,
      stallObserveMs: 30,
      activeJobs: () => ["wal-checkpoint"],
      onStallObserved: (_ms, jobs) => seen.push([...jobs]),
    });
    blockMs(80);
    await sleep(40);
    monitor.stop();
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]).toEqual(["wal-checkpoint"]);
  });
});

describe("T3330 stall records persist attribution, old records still load", () => {
  let tmp: string;
  let statePath: string;
  let logPath: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-t3330-"));
    statePath = join(tmp, "slo-metrics.json");
    logPath = join(tmp, "hook-log.jsonl");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("recordStall jobs round-trip through persist/load", () => {
    const s = createSloMetricsStore({ hookLogPath: logPath, statePath, now: () => 1_000 });
    s.recordStall(410.5, 900, ["wal-checkpoint"]);
    s.persist();
    const s2 = createSloMetricsStore({ hookLogPath: logPath, statePath, now: () => 1_000 });
    s2.load();
    expect(s2.snapshot().stalls).toEqual([{ ts: 900, ms: 410.5, jobs: ["wal-checkpoint"] }]);
  });

  it("records written before T3330 (no jobs) load with jobs undefined", () => {
    writeFileSync(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: new Date(1_000).toISOString(),
        recall: [],
        stalls: [{ ts: new Date(900).toISOString(), ms: 300 }],
      }),
      "utf8",
    );
    const s = createSloMetricsStore({ hookLogPath: logPath, statePath, now: () => 1_000 });
    s.load();
    expect(s.snapshot().stalls).toEqual([{ ts: 900, ms: 300 }]);
    expect("jobs" in s.snapshot().stalls[0]!).toBe(false);
    expect(readFileSync(statePath, "utf8")).toContain("\"ms\":300");
  });
});

describe("T3330 sqlite cache_size is configurable", () => {
  it("defaults to 64MB, parses NLM_SQLITE_CACHE_SIZE_MB, clamps junk", () => {
    expect(sqliteCacheSizeKb({})).toBe(64 * 1024);
    expect(sqliteCacheSizeKb({ NLM_SQLITE_CACHE_SIZE_MB: "128" })).toBe(128 * 1024);
    expect(sqliteCacheSizeKb({ NLM_SQLITE_CACHE_SIZE_MB: "0" })).toBe(64 * 1024);
    expect(sqliteCacheSizeKb({ NLM_SQLITE_CACHE_SIZE_MB: "nope" })).toBe(64 * 1024);
  });
});
