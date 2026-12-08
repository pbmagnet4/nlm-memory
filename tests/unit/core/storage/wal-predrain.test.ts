/**
 * T1770 — opportunistic WAL pre-drain off the main JS loop.
 *
 * Focused on the narrow change: a 5 s stat gate spawns a one-shot worker
 * for one PASSIVE checkpoint only above ~500 WAL frames, records the
 * size+mtime of the last *fully* drained snapshot so an idle file is not
 * re-drained every pass, and never throws — the 1000-page auto backstop
 * and the 5-minute TRUNCATE compactor cover every miss.
 *
 *  - frame math and the missing/subthreshold gates (stub worker, never
 *    spawned for a quiet database);
 *  - a fully drained snapshot suppresses repeats on an unchanged WAL, while
 *    partial/busy/failed runs record nothing and retry;
 *  - a truly pinned old reader yields a partial drain, release recovers to
 *    full on the next pass (real temp-file WAL, real worker);
 *  - concurrent triggers never overlap (in-flight skips);
 *  - the worker entry resolves next to the helper in both the src (tsx)
 *    and packaged (dist) layouts.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import {
  createWalPredrainer,
  WAL_PREDRAIN_FRAME_THRESHOLD,
  walFrameCount,
  type WalCheckpointResult,
} from "../../../../src/core/storage/wal-predrain.js";
import { oneShotWorkerUrl } from "../../../../src/core/storage/one-shot-worker.js";

const PAGE_SIZE = 4096;
const FRAME_BYTES = PAGE_SIZE + 24;

function makeBody(seed: number, size = 150 * 1024): string {
  const words = ["alpha", "bravo", "delta", "session", "transcript", "fact", "entity", "marker", "token", "index"];
  let h = seed, out = "";
  while (out.length < size) {
    h = (h * 1103515245 + 12345) & 0x7fffffff;
    out += `${words[h % words.length]} `;
  }
  return out.slice(0, size);
}

/** Churning fixture: body rewrites plus an unguarded FTS trigger, the same
 *  shape that trips the auto-checkpoint on the writer path. */
function openChurningDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`CREATE TABLE docs(body TEXT);
           CREATE VIRTUAL TABLE docs_fts USING fts5(body);
           CREATE TRIGGER docs_ai AFTER INSERT ON docs BEGIN
             INSERT INTO docs_fts(rowid, body) VALUES (new.rowid, new.body); END;`);
  return db;
}

describe("T3361 gate instrumentation", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-wal-gate-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("names the gate section when it crosses the instrumented threshold", async () => {
    const dbPath = join(tmp, "small.sqlite");
    const db = openChurningDb(dbPath);
    try {
      db.prepare("INSERT INTO docs(body) VALUES (?)").run("tiny");
      const lines: string[] = [];
      const predrainer = createWalPredrainer({
        dbPath,
        pageSize: PAGE_SIZE,
        timing: { logger: (m) => lines.push(m), thresholdMs: 0 },
        checkpointOffLoop: (async () => ({ busy: 0, log: 1, checkpointed: 1 })) as () => Promise<WalCheckpointResult>,
      });
      expect(await predrainer.maybePredrain()).toEqual({ kind: "skipped", reason: "subthreshold" });
      expect(lines).toEqual([expect.stringMatching(/^\[loop\] sync wal-predrain:gate \d/)]);
    } finally {
      db.close();
    }
  });
});

describe("walFrameCount", () => {
  it("counts zero for a missing/short WAL and whole frames above the header", () => {
    expect(walFrameCount(0, PAGE_SIZE)).toBe(0);
    expect(walFrameCount(32, PAGE_SIZE)).toBe(0);
    expect(walFrameCount(32 + FRAME_BYTES, PAGE_SIZE)).toBe(1);
    expect(walFrameCount(32 + 2 * FRAME_BYTES + 10, PAGE_SIZE)).toBe(2);
  });
});

describe("createWalPredrainer gating", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-wal-predrain-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("skips a missing WAL without spawning a worker", async () => {
    let calls = 0;
    const predrainer = createWalPredrainer({
      dbPath: join(tmp, "quiet.sqlite"),
      pageSize: PAGE_SIZE,
      checkpointOffLoop: (async () => {
        calls += 1;
        return { busy: 0, log: 0, checkpointed: 0 };
      }) as () => Promise<WalCheckpointResult>,
    });
    expect(await predrainer.maybePredrain()).toEqual({ kind: "skipped", reason: "missing-wal" });
    expect(calls).toBe(0);
  });

  it("skips a subthreshold WAL without spawning a worker", async () => {
    const dbPath = join(tmp, "small.sqlite");
    const db = openChurningDb(dbPath);
    try {
      db.prepare("INSERT INTO docs(body) VALUES (?)").run("tiny");
      let calls = 0;
      const predrainer = createWalPredrainer({
        dbPath,
        pageSize: PAGE_SIZE,
        checkpointOffLoop: (async () => {
          calls += 1;
          return { busy: 0, log: 1, checkpointed: 1 };
        }) as () => Promise<WalCheckpointResult>,
      });
      const outcome = await predrainer.maybePredrain();
      expect(outcome).toEqual({ kind: "skipped", reason: "subthreshold" });
      expect(calls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("records only fully drained snapshots; partial and failed runs retry", async () => {
    const dbPath = join(tmp, "snap.sqlite");
    const db = openChurningDb(dbPath);
    try {
      db.prepare("INSERT INTO docs(body) VALUES (?)").run(makeBody(1));
      let calls = 0;
      let mode: "partial" | "fail" | "full" = "partial";
      const predrainer = createWalPredrainer({
        dbPath,
        pageSize: PAGE_SIZE,
        thresholdFrames: 1,
        checkpointOffLoop: (async () => {
          calls += 1;
          if (mode === "fail") throw new Error("worker lost");
          return mode === "full"
            ? { busy: 0, log: 40, checkpointed: 40 }
            : { busy: 0, log: 40, checkpointed: 3 };
        }) as () => Promise<WalCheckpointResult>,
      });
      expect((await predrainer.maybePredrain()).kind).toBe("partial");
      mode = "fail";
      expect((await predrainer.maybePredrain()).kind).toBe("failed");
      mode = "full";
      const drained = await predrainer.maybePredrain();
      expect(drained.kind).toBe("drained");
      expect(calls).toBe(3);
      // Unchanged WAL after a full drain: no fourth spawn.
      expect(await predrainer.maybePredrain()).toEqual({ kind: "skipped", reason: "already-drained" });
      expect(calls).toBe(3);
    } finally {
      db.close();
    }
  });

  it("marks only the pre-checkpoint snapshot, so a commit during PASSIVE retries", async () => {
    // stat sequence: s1 before the drain, s2 (a writer commit) observed
    // after. Marking the post-run stat would record s2 as drained and
    // wrongly skip it on the next pass.
    const s1 = { size: 100_000, mtimeMs: 1_000 };
    const s2 = { size: 200_000, mtimeMs: 2_000 };
    const stats = [s1, s2, s2];
    let calls = 0;
    const predrainer = createWalPredrainer({
      dbPath: join(tmp, "moving.sqlite"),
      pageSize: PAGE_SIZE,
      thresholdFrames: 1,
      statWal: (async () => stats.shift() ?? s2) as () => Promise<{ size: number; mtimeMs: number } | null>,
      checkpointOffLoop: (async () => {
        calls += 1;
        return { busy: 0, log: 48, checkpointed: 48 };
      }) as () => Promise<WalCheckpointResult>,
    });
    expect((await predrainer.maybePredrain()).kind).toBe("drained");
    // s2 was never drained — the next pass must run the worker again.
    expect((await predrainer.maybePredrain()).kind).toBe("drained");
    expect(calls).toBe(2);
    // Now the WAL is idle at s2: the third pass skips without spawning.
    expect(await predrainer.maybePredrain()).toEqual({ kind: "skipped", reason: "already-drained" });
    expect(calls).toBe(2);
  });

  it("treats a negative log sentinel as a partial drain, never drained", async () => {
    let calls = 0;
    const predrainer = createWalPredrainer({
      dbPath: join(tmp, "sentinel.sqlite"),
      pageSize: PAGE_SIZE,
      thresholdFrames: 1,
      statWal: (async () => ({ size: 100_000, mtimeMs: 1_000 })) as () => Promise<{
        size: number;
        mtimeMs: number;
      } | null>,
      checkpointOffLoop: (async () => {
        calls += 1;
        return { busy: 0, log: -1, checkpointed: -1 };
      }) as () => Promise<WalCheckpointResult>,
    });
    expect((await predrainer.maybePredrain()).kind).toBe("partial");
    expect((await predrainer.maybePredrain()).kind).toBe("partial");
    expect(calls).toBe(2);
  });

  it("lets simultaneous triggers share one stat gate and one worker run", async () => {
    let releaseStat!: (v: { size: number; mtimeMs: number }) => void;
    const statGate = new Promise<{ size: number; mtimeMs: number }>((resolve) => {
      releaseStat = resolve;
    });
    let calls = 0;
    const predrainer = createWalPredrainer({
      dbPath: join(tmp, "gated.sqlite"),
      pageSize: PAGE_SIZE,
      thresholdFrames: 1,
      statWal: () => statGate,
      checkpointOffLoop: (async () => {
        calls += 1;
        return { busy: 0, log: 24, checkpointed: 24 };
      }) as () => Promise<WalCheckpointResult>,
    });
    const first = predrainer.maybePredrain();
    // The first trigger is still inside its async stat: the second must
    // skip rather than start a second worker.
    expect(await predrainer.maybePredrain()).toEqual({ kind: "skipped", reason: "in-flight" });
    expect(predrainer.inFlight).toBe(true);
    expect(predrainer.workerInFlight).toBe(false);
    releaseStat({ size: 100_000, mtimeMs: 3_000 });
    expect((await first).kind).toBe("drained");
    expect(predrainer.workerInFlight).toBe(false);
    expect(calls).toBe(1);
  });

  it("skips overlapping triggers while a drain is in flight", async () => {
    const dbPath = join(tmp, "overlap.sqlite");
    const db = openChurningDb(dbPath);
    try {
      db.prepare("INSERT INTO docs(body) VALUES (?)").run(makeBody(2));
      let release!: (v: WalCheckpointResult) => void;
      const gate = new Promise<WalCheckpointResult>((resolve) => {
        release = resolve;
      });
      const predrainer = createWalPredrainer({
        dbPath,
        pageSize: PAGE_SIZE,
        thresholdFrames: 1,
        checkpointOffLoop: () => gate,
      });
      const first = predrainer.maybePredrain();
      expect(await predrainer.maybePredrain()).toEqual({ kind: "skipped", reason: "in-flight" });
      expect(predrainer.inFlight).toBe(true);
      release({ busy: 0, log: 10, checkpointed: 10 });
      expect((await first).kind).toBe("drained");
      expect(predrainer.inFlight).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("createWalPredrainer on a real WAL with the real worker", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-wal-predrain-real-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("drains above the default threshold end to end", async () => {
    const dbPath = join(tmp, "c.sqlite");
    const db = openChurningDb(dbPath);
    try {
      const ins = db.prepare("INSERT INTO docs(body) VALUES (?)");
      for (let i = 0; i < 20; i++) ins.run(makeBody(100 + i));
      const predrainer = createWalPredrainer({ dbPath, pageSize: PAGE_SIZE });
      const outcome = await predrainer.maybePredrain();
      expect(outcome.kind).toBe("drained");
      if (outcome.kind === "drained") {
        expect(outcome.busy).toBe(0);
        expect(outcome.checkpointed).toBe(outcome.log);
        expect(outcome.log).toBeGreaterThanOrEqual(WAL_PREDRAIN_FRAME_THRESHOLD);
      }
    } finally {
      db.close();
    }
  }, 60_000);

  it("reports partial under a truly pinned old reader, full after release", async () => {
    const dbPath = join(tmp, "p.sqlite");
    const db = openChurningDb(dbPath);
    const reader = new Database(dbPath, { readonly: true });
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) AS n FROM docs").get();
      const ins = db.prepare("INSERT INTO docs(body) VALUES (?)");
      for (let i = 0; i < 20; i++) ins.run(makeBody(200 + i));
      const predrainer = createWalPredrainer({ dbPath, pageSize: PAGE_SIZE });
      const pinned = await predrainer.maybePredrain();
      expect(pinned.kind).toBe("partial");
      if (pinned.kind === "partial") expect(pinned.checkpointed).toBeLessThan(pinned.log);
      reader.exec("COMMIT");
      const released = await predrainer.maybePredrain();
      expect(released.kind).toBe("drained");
    } finally {
      try {
        reader.exec("COMMIT");
      } catch {
        // Already committed on the release path.
      }
      reader.close();
      db.close();
    }
  }, 60_000);
});

describe("worker entry resolution", () => {
  it("sits next to the helper in src and dist layouts alike", () => {
    const workerSrc = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../src/core/storage/wal-predrain-worker.ts",
    );
    expect(existsSync(workerSrc)).toBe(true);
    const packaged = oneShotWorkerUrl("file:///x/dist/core/storage/wal-predrain.js", "./wal-predrain-worker.js");
    expect(packaged.href.endsWith("/dist/core/storage/wal-predrain-worker.js")).toBe(true);
  });
});
