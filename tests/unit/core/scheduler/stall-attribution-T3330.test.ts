import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_TRACKED_INTERVALS,
  createActiveJobSet,
  defaultActiveJobSet,
  startLoopLagMonitor,
  withActiveJob,
} from "../../../../src/core/scheduler/loop-monitor.js";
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
  it("attributes a real synchronous block via the real active-job set (no stubs)", async () => {
    // Regression shape for the review finding: a job that blocks and settles
    // synchronously releases its name in an `await` microtask, before the
    // sampler's setInterval callback reads the set. Reading the set after the
    // block yields [] and the stall persists unattributed.
    expect(defaultActiveJobSet.active()).toEqual([]);
    const seen: Array<{ ms: number; jobs: readonly string[] }> = [];
    const lines: string[] = [];
    const monitor = startLoopLagMonitor({
      logger: (msg) => lines.push(msg),
      autoStart: false,
      resolutionMs: 5,
      stallThresholdMs: 40,
      stallObserveMs: 30,
      onStallObserved: (ms, jobs) => seen.push({ ms, jobs: [...jobs] }),
    });
    await withActiveJob("wal-checkpoint", () => {
      blockMs(80);
    });
    await sleep(40);
    monitor.stop();
    expect(defaultActiveJobSet.active()).toEqual([]);
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]!.jobs).toContain("wal-checkpoint");
    // The stall line and the persisted record are built from one snapshot, so
    // the two paths cannot disagree.
    const stallLine = lines.find((l) => l.includes("[loop] stall"));
    expect(stallLine).toBeDefined();
    expect(stallLine!.split("during: ")[1]!.replace(/ load=\d+\.\d$/, "").split(", ")).toEqual([...seen[0]!.jobs]);
  });
});

describe("T3330 round 2: bounded intervals, overlap window, one lookup path", () => {
  it("bounds the interval history no matter how many distinct names release", () => {
    const set = createActiveJobSet();
    const total = MAX_TRACKED_INTERVALS + 100;
    for (let i = 0; i < total; i++) {
      const leave = set.enter(`http GET /api/session/ses_${i}`);
      leave();
    }
    const names = set.activeDuring(0, performance.now());
    expect(names.length).toBeLessThanOrEqual(MAX_TRACKED_INTERVALS);
    expect(names).toContain(`http GET /api/session/ses_${total - 1}`);
    expect(names).not.toContain("http GET /api/session/ses_0");
  });

  it("excludes a job whose interval ended before the block window", async () => {
    const set = createActiveJobSet();
    const leaveBlocker = set.enter("scheduler-tick");
    const leaveQuick = set.enter("quick-job");
    await sleep(10);
    leaveQuick();
    // A block window starting strictly after quick-job's release: it never
    // overlapped the block even though a post-block live-set read would miss
    // nothing either way — the interval, not the read timing, decides.
    const blockStart = performance.now() + 50;
    const names = set.activeDuring(blockStart, blockStart + 80);
    leaveBlocker();
    expect(names).toContain("scheduler-tick");
    expect(names).not.toContain("quick-job");
  });

  it("keeps a job whose interval overlaps the block even after it settles", () => {
    const set = createActiveJobSet();
    const now = performance.now();
    const leave = set.enter("wal-checkpoint");
    leave();
    // Released "now": overlapping any window that covers the release instant.
    expect(set.activeDuring(now - 1_000, now + 1_000)).toContain("wal-checkpoint");
    // ...but not a window strictly after it.
    expect(set.activeDuring(now + 60_000, now + 60_080)).not.toContain("wal-checkpoint");
  });
});

describe("T3330 round 3: open runs consult the window", () => {
  it("excludes a reused name when neither its live run nor a past run overlapped", async () => {
    const set = createActiveJobSet();
    set.enter("scheduler-tick")(); // closed run, released immediately
    await sleep(30); // separation: the past window below sits strictly after the release
    const now = performance.now();
    const leaveLive = set.enter("scheduler-tick"); // live run started after the window
    const names = set.activeDuring(now - 20, now - 10);
    leaveLive();
    expect(names).not.toContain("scheduler-tick");
  });

  it("excludes a job entered after the queried window ended", () => {
    const set = createActiveJobSet();
    const now = performance.now();
    const leave = set.enter("late-job"); // entered at ~now, after the window below
    expect(set.activeDuring(now - 100, now - 50)).not.toContain("late-job");
    leave();
    // ...but a window covering its enter names it.
    expect(set.activeDuring(now - 100, now + 1_000)).toContain("late-job");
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

  it("recordStall jobs round-trip through persist/load", async () => {
    const s = createSloMetricsStore({ hookLogPath: logPath, statePath, now: () => 1_000 });
    s.recordStall(410.5, 900, ["wal-checkpoint"]);
    await s.persist();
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
