/**
 * T3201: retention for pre-deploy `canonical.sqlite.bak-<yyyymmdd>-<label>`
 * copies plus the weekly off-disk copy target. IO tests use a temp dir as
 * the data dir; nothing here touches the live ~/.nlm.
 */
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  offdiskDir,
  predeployBackupsToPrune,
  PREDEPLOY_KEEP_DAYS_DEFAULT,
  removeFilesYielding,
  removeWithSidecars,
  resolveWeeklyDir,
  runPredeployRetention,
  runWeeklyOffdiskSync,
  WEEKLY_KEEP_DEFAULT,
  weeklyKeep,
} from "../../../../src/core/storage/predeploy-retention.js";

// Fixed "now": 2026-12-07T12:00:00Z. Stamps are UTC-midnight dates in the name.
const NOW = Date.parse("2026-12-07T12:00:00Z");

const OK_INTEGRITY = { ok: true as const, backup: "canonical-202612071200.sqlite" };
const FAILED_INTEGRITY = { ok: false as const, backup: "canonical-202612071200.sqlite", error: "corrupt" };

describe("predeployBackupsToPrune", () => {
  it("ignores non-predeploy names (live DB, .env backups, nightly snapshots)", () => {
    const files = [
      "canonical.sqlite",
      "canonical.sqlite-shm",
      "canonical.sqlite-wal",
      ".env.bak-20261123-t1631",
      "canonical-20261201.sqlite",
      "notes.txt",
    ];
    expect(predeployBackupsToPrune(files, { nowMs: NOW, integrity: OK_INTEGRITY })).toEqual([]);
  });

  it("prunes exactly the groups older than 7 days and always keeps the newest", () => {
    const files = [
      "canonical.sqlite.bak-20261123-t1770-timing", // ~14d old → prune
      "canonical.sqlite.bak-20261123-t1770-timing-shm", // sidecar goes with its base
      "canonical.sqlite.bak-20261123-t1770-timing-wal",
      "canonical.sqlite.bak-20261129-rc4-public", // ~8d old → prune
      "canonical.sqlite.bak-20261130-rc11-public", // ~7.5d old → prune
      "canonical.sqlite.bak-20261201-rc12-public", // ~6.5d old → keep (newest)
    ];
    expect(predeployBackupsToPrune(files, { nowMs: NOW, integrity: OK_INTEGRITY })).toEqual([
      "canonical.sqlite.bak-20261123-t1770-timing",
      "canonical.sqlite.bak-20261123-t1770-timing-shm",
      "canonical.sqlite.bak-20261123-t1770-timing-wal",
      "canonical.sqlite.bak-20261129-rc4-public",
      "canonical.sqlite.bak-20261130-rc11-public",
    ]);
  });

  it("keeps a group exactly at the window edge, prunes it one millisecond later", () => {
    const stampMs = Date.parse("2026-11-30T00:00:00Z");
    const files = [
      "canonical.sqlite.bak-20261130-a",
      "canonical.sqlite.bak-20261205-b", // newest, never pruned
    ];
    expect(
      predeployBackupsToPrune(files, { nowMs: stampMs + 7 * 86_400_000, integrity: OK_INTEGRITY }),
    ).toEqual([]);
    expect(
      predeployBackupsToPrune(files, { nowMs: stampMs + 7 * 86_400_000 + 1, integrity: OK_INTEGRITY }),
    ).toEqual(["canonical.sqlite.bak-20261130-a"]);
  });

  it("keeps the newest group even when it is older than the window", () => {
    const files = [
      "canonical.sqlite.bak-20261101-old",
      "canonical.sqlite.bak-20261102-newest",
    ];
    // Both are past 7d, but the newest must survive: it may be the only
    // restorable copy left.
    expect(predeployBackupsToPrune(files, { nowMs: NOW, integrity: OK_INTEGRITY })).toEqual([
      "canonical.sqlite.bak-20261101-old",
    ]);
  });

  it("refuses to delete anything when the newest backup failed verification", () => {
    const files = [
      "canonical.sqlite.bak-20261123-t1770-timing",
      "canonical.sqlite.bak-20261201-rc12-public",
    ];
    expect(
      predeployBackupsToPrune(files, { nowMs: NOW, integrity: FAILED_INTEGRITY }),
    ).toEqual([]);
  });

  it("prunes a single old group down to nothing-older, keeping the newest", () => {
    const files = ["canonical.sqlite.bak-20261123-solo"];
    // Only one group and it is also the newest → nothing to delete.
    expect(predeployBackupsToPrune(files, { nowMs: NOW, integrity: OK_INTEGRITY })).toEqual([]);
  });

  it("honours an explicit keepDays", () => {
    const files = [
      "canonical.sqlite.bak-20261201-a",
      "canonical.sqlite.bak-20261206-b",
    ];
    expect(
      predeployBackupsToPrune(files, { nowMs: NOW, keepDays: 30, integrity: OK_INTEGRITY }),
    ).toEqual([]);
  });

  it("review #1 fail-closed: refuses everything without a verified integrity record", () => {
    const files = [
      "canonical.sqlite.bak-20261123-old",
      "canonical.sqlite.bak-20261201-newest",
    ];
    expect(predeployBackupsToPrune(files, { nowMs: NOW, integrity: null })).toEqual([]);
    expect(predeployBackupsToPrune(files, { nowMs: NOW })).toEqual([]);
  });
});

describe("runPredeployRetention (temp data dir)", () => {
  let dir: string;
  let logs: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nlm-predeploy-retention-"));
    logs = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const logger = (m: string) => logs.push(m);

  it("deletes exactly the expired groups and logs every deletion", async () => {
    for (const f of [
      "canonical.sqlite.bak-20261123-t1770-timing",
      "canonical.sqlite.bak-20261123-t1770-timing-shm",
      "canonical.sqlite.bak-20261129-rc4-public",
      "canonical.sqlite.bak-20261201-rc12-public",
      "canonical.sqlite",
    ]) {
      writeFileSync(join(dir, f), "x");
    }
    writeFileSync(
      join(dir, "backup-integrity.json"),
      JSON.stringify({ at: new Date(NOW).toISOString(), ...OK_INTEGRITY, checkMs: 5 }),
    );
    const res = await runPredeployRetention(dir, { nowMs: NOW, logger });
    expect([...res.pruned].sort()).toEqual([
      "canonical.sqlite.bak-20261123-t1770-timing",
      "canonical.sqlite.bak-20261123-t1770-timing-shm",
      "canonical.sqlite.bak-20261129-rc4-public",
    ]);
    expect(readdirSync(dir).sort()).toEqual([
      "backup-integrity.json",
      "canonical.sqlite",
      "canonical.sqlite.bak-20261201-rc12-public",
    ]);
    // Every deletion is logged by name.
    for (const f of res.pruned) {
      expect(logs.some((l) => l.includes(f))).toBe(true);
    }
  });

  it("deletes nothing when the integrity state reports a failed check", async () => {
    for (const f of [
      "canonical.sqlite.bak-20261123-t1770-timing",
      "canonical.sqlite.bak-20261201-rc12-public",
    ]) {
      writeFileSync(join(dir, f), "x");
    }
    writeFileSync(
      join(dir, "backup-integrity.json"),
      JSON.stringify({ at: new Date(NOW).toISOString(), ...FAILED_INTEGRITY, checkMs: 5 }),
    );
    const res = await runPredeployRetention(dir, { nowMs: NOW, logger });
    expect(res.pruned).toEqual([]);
    expect(res.refused).toMatch(/verification failed/);
    expect(readdirSync(dir)).toHaveLength(3);
  });

  it("review #1 fail-closed IO: deletes nothing when the integrity state is missing", async () => {
    for (const f of [
      "canonical.sqlite.bak-20261123-t1770-timing",
      "canonical.sqlite.bak-20261201-rc12-public",
    ]) {
      writeFileSync(join(dir, f), "x");
    }
    const res = await runPredeployRetention(dir, { nowMs: NOW, logger });
    expect(res.pruned).toEqual([]);
    expect(res.refused).toMatch(/no verified/i);
    expect(readdirSync(dir)).toHaveLength(2);
    expect(logs.some((l) => /no verified/i.test(l))).toBe(true);
  });

  it("review #1 fail-closed IO: corrupt integrity JSON refuses too", async () => {
    writeFileSync(join(dir, "canonical.sqlite.bak-20261123-old"), "x");
    writeFileSync(join(dir, "canonical.sqlite.bak-20261201-newest"), "x");
    writeFileSync(join(dir, "backup-integrity.json"), "not json{");
    const res = await runPredeployRetention(dir, { nowMs: NOW, logger });
    expect(res.pruned).toEqual([]);
    expect(res.refused).toMatch(/no verified/i);
    expect(readdirSync(dir)).toHaveLength(3);
  });

  it("T3400 follow-up: the loop turns between deletions", async () => {
    for (const f of [
      "canonical.sqlite.bak-20261123-first",
      "canonical.sqlite.bak-20261124-second",
      "canonical.sqlite.bak-20261201-newest",
    ]) {
      writeFileSync(join(dir, f), "x");
    }
    writeFileSync(
      join(dir, "backup-integrity.json"),
      JSON.stringify({ at: new Date(NOW).toISOString(), ...OK_INTEGRITY, checkMs: 5 }),
    );
    // A tick queued before the op must fire before the op finishes: the op
    // needs several loop iterations (one unlink + one yield per victim), so
    // a fully synchronous burst would leave "tick" last instead.
    const order: string[] = [];
    setImmediate(() => {
      order.push("tick");
    });
    let n = 0;
    const res = await runPredeployRetention(dir, {
      nowMs: NOW,
      logger: (m) => {
        if (m.includes("pruned pre-deploy copy")) {
          n += 1;
          order.push(`log${n}`);
        }
        logs.push(m);
      },
    });
    expect(res.pruned).toHaveLength(2);
    expect(order).toContain("tick");
    expect(order.at(-1)).toBe("log2");
  });
});

describe("T3400 follow-up removeFilesYielding", () => {
  it("deletes every path (the turn-between-files proof lives in the pre-deploy log test above)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-yield-"));
    try {
      const files = ["a.sqlite", "b.sqlite", "c.sqlite"].map((f) => join(dir, f));
      for (const f of files) writeFileSync(f, "x");
      await removeFilesYielding(files);
      expect(readdirSync(dir)).toEqual([]);
      await removeFilesYielding([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("weekly off-disk copy", () => {
  it("offdiskDir: null when unconfigured, the dir otherwise", () => {
    expect(offdiskDir({})).toBeNull();
    expect(offdiskDir({ NLM_BACKUP_WEEKLY_DIR: "" })).toBeNull();
    expect(offdiskDir({ NLM_BACKUP_WEEKLY_DIR: "/mnt/nas/nlm" })).toBe("/mnt/nas/nlm");
  });

  it("weeklyKeep: default 4, honours NLM_BACKUP_WEEKLY_KEEP, falls back on garbage", () => {
    expect(WEEKLY_KEEP_DEFAULT).toBe(4);
    expect(weeklyKeep({})).toBe(4);
    expect(weeklyKeep({ NLM_BACKUP_WEEKLY_KEEP: "2" })).toBe(2);
    expect(weeklyKeep({ NLM_BACKUP_WEEKLY_KEEP: "0" })).toBe(4);
    expect(weeklyKeep({ NLM_BACKUP_WEEKLY_KEEP: "abc" })).toBe(4);
  });

  it("copies the newest snapshot atomically and verifies it", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-dst-"));
    try {
      makeDb(join(src, "canonical-202611010000.sqlite"), "old");
      age(join(src, "canonical-202611010000.sqlite"), 30);
      makeDb(join(src, "canonical-202612071200.sqlite"), "new");
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({ backupsDir: src, targetDir: dst, dataDir: src, logger: (m) => logs.push(m) });
      expect(res.copied).toBe("canonical-202612071200.sqlite");
      expect(res.pruned).toEqual([]);
      // Atomic: the promoted name is there, no temp name remains.
      expect(readdirSync(dst)).toEqual(["canonical-202612071200.sqlite"]);
      expect(readFileSync(join(dst, "canonical-202612071200.sqlite"))).toEqual(
        readFileSync(join(src, "canonical-202612071200.sqlite")),
      );
      expect(logs.some((l) => l.includes("weekly off-disk copy canonical-202612071200.sqlite"))).toBe(true);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("review #2: the promoted off-disk copy lands at 0600", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-mode-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-mode-dst-"));
    try {
      makeDb(join(src, "canonical-202612071200.sqlite"), "new");
      const res = await runWeeklyOffdiskSync({ backupsDir: src, targetDir: dst, dataDir: src, logger: () => {} });
      expect(res.copied).toBe("canonical-202612071200.sqlite");
      expect(statSync(join(dst, "canonical-202612071200.sqlite")).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("skips when the target is fresh", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-fresh-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-fresh-dst-"));
    try {
      makeDb(join(src, "canonical-202612071200.sqlite"), "new");
      const logs: string[] = [];
      const logger = (m: string) => logs.push(m);
      await runWeeklyOffdiskSync({ backupsDir: src, targetDir: dst, dataDir: src, logger });
      const second = await runWeeklyOffdiskSync({ backupsDir: src, targetDir: dst, dataDir: src, logger });
      expect(second.copied).toBeNull();
      expect(second.skipped).toMatch(/fresh/);
      expect(second.pruned).toEqual([]);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("copies over a stale target with a space in its path and prunes to keep", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-sp-src-"));
    const spaced = mkdtempSync(join(tmpdir(), "nlm offdisk spaced-"));
    const dst = join(spaced, "nlm");
    try {
      // Four month-old copies with distinct ages; keep=4 + one new copy
      // must evict exactly the oldest.
      const olds = [
        "canonical-202609010000.sqlite",
        "canonical-202609020000.sqlite",
        "canonical-202609030000.sqlite",
        "canonical-202609040000.sqlite",
      ];
      mkdirSync(dst, { recursive: true });
      olds.forEach((f, i) => {
        makeDb(join(dst, f), f);
        age(join(dst, f), 90 - i * 10);
      });
      makeDb(join(src, "canonical-202612071200.sqlite"), "new");
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: src,
        targetDir: dst,
        dataDir: src,
        keep: 4,
        logger: (m) => logs.push(m),
      });
      expect(res.copied).toBe("canonical-202612071200.sqlite");
      expect(res.pruned).toEqual(["canonical-202609010000.sqlite"]);
      expect(readdirSync(dst).sort()).toEqual(
        ["canonical-202609020000.sqlite", "canonical-202609030000.sqlite", "canonical-202609040000.sqlite", "canonical-202612071200.sqlite"].sort(),
      );
      expect(logs.some((l) => l.includes("pruned off-disk copy canonical-202609010000.sqlite"))).toBe(true);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(spaced, { recursive: true, force: true });
    }
  });

  it("removes nothing when the copy fails", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-err-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-err-dst-"));
    try {
      makeDb(join(src, "canonical-202612071200.sqlite"), "new");
      const kept = ["canonical-202610010000.sqlite", "canonical-202611010000.sqlite"];
      kept.forEach((f, i) => {
        makeDb(join(dst, f), f);
        age(join(dst, f), 60 - i * 10);
      });
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: src,
        targetDir: dst,
        dataDir: src,
        logger: (m) => logs.push(m),
        copyFile: () => {
          throw new Error("EIO: disk not ready");
        },
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
      expect(res.skipped).toMatch(/copy failed/);
      expect(readdirSync(dst).sort()).toEqual([...kept].sort());
      expect(logs.some((l) => l.includes("copy failed"))).toBe(true);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("discards the copy and prunes nothing when verification fails", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-verify-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-verify-dst-"));
    try {
      makeDb(join(src, "canonical-202612071200.sqlite"), "new");
      makeDb(join(dst, "canonical-202611010000.sqlite"), "old");
      age(join(dst, "canonical-202611010000.sqlite"), 30);
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: src,
        targetDir: dst,
        dataDir: src,
        logger: (m) => logs.push(m),
        quickCheck: async () => ({ ok: false as const, error: "garbled page" }),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
      expect(res.skipped).toMatch(/verification FAILED/);
      // The half-written temp is gone, the old copy untouched.
      expect(readdirSync(dst)).toEqual(["canonical-202611010000.sqlite"]);
      expect(logs.some((l) => l.includes("verification FAILED"))).toBe(true);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("refuses to prune when the newest target copy fails verification and no copy is due", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-refuse-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-refuse-dst-"));
    try {
      makeDb(join(src, "canonical-202001010000.sqlite"), "ancient");
      age(join(src, "canonical-202001010000.sqlite"), 365);
      const names = [
        "canonical-202612030000.sqlite",
        "canonical-202612040000.sqlite",
        "canonical-202612050000.sqlite",
        "canonical-202612060000.sqlite",
        "canonical-202612071200.sqlite",
      ];
      names.forEach((f, i) => {
        makeDb(join(dst, f), f);
        age(join(dst, f), names.length - i); // newest is 1d old → no copy due
      });
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: src,
        targetDir: dst,
        dataDir: src,
        keep: 4,
        logger: (m) => logs.push(m),
        quickCheck: async () => ({ ok: false as const, error: "garbled page" }),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
      expect(res.refused).toMatch(/failed verification/);
      expect(readdirSync(dst)).toHaveLength(5);
      expect(logs.some((l) => l.includes("weekly retention refused"))).toBe(true);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("prunes to keep when the newest target copy verifies and no copy is due", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-keep-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-keep-dst-"));
    try {
      makeDb(join(src, "canonical-202001010000.sqlite"), "ancient");
      age(join(src, "canonical-202001010000.sqlite"), 365);
      const names = [
        "canonical-202612030000.sqlite",
        "canonical-202612040000.sqlite",
        "canonical-202612050000.sqlite",
        "canonical-202612060000.sqlite",
        "canonical-202612071200.sqlite",
      ];
      names.forEach((f, i) => {
        makeDb(join(dst, f), f);
        age(join(dst, f), names.length - i);
      });
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: src,
        targetDir: dst,
        dataDir: src,
        keep: 4,
        logger: (m) => logs.push(m),
        quickCheck: async () => ({ ok: true as const }),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual(["canonical-202612030000.sqlite"]);
      expect(readdirSync(dst)).toHaveLength(4);
      expect(logs.some((l) => l.includes("pruned off-disk copy canonical-202612030000.sqlite"))).toBe(true);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("fails soft without creating anything when the volume is not mounted", async () => {
    const root = mkdtempSync(join(tmpdir(), "nlm-offdisk-novol-"));
    try {
      const src = join(root, "src");
      mkdirSync(src, { recursive: true });
      makeDb(join(src, "canonical-202612071200.sqlite"), "new");
      const target = join(root, "no-such-volume", "nlm");
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({ backupsDir: src, targetDir: target, dataDir: src, logger: (m) => logs.push(m) });
      expect(res.copied).toBeNull();
      expect(res.skipped).toMatch(/not mounted/);
      expect(res.pruned).toEqual([]);
      expect(existsSync(target)).toBe(false);
      expect(existsSync(join(root, "no-such-volume"))).toBe(false);
      expect(logs.some((l) => l.includes("not mounted"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("copies nothing when there is no snapshot to copy", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-empty-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-empty-dst-"));
    try {
      const res = await runWeeklyOffdiskSync({ backupsDir: src, targetDir: dst, dataDir: src, logger: () => {} });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("review #3: prunes only exact weekly-pattern names, ignoring lookalikes", async () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-pattern-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-pattern-dst-"));
    try {
      makeDb(join(src, "canonical-202001010000.sqlite"), "ancient");
      age(join(src, "canonical-202001010000.sqlite"), 365);
      const names = [
        "canonical-202612030000.sqlite",
        "canonical-202612040000.sqlite",
        "canonical-202612050000.sqlite",
        "canonical-202612060000.sqlite",
        "canonical-202612071200.sqlite",
      ];
      names.forEach((f, i) => {
        makeDb(join(dst, f), f);
        age(join(dst, f), names.length - i); // newest 1d old → no copy due
      });
      // A fresh lookalike: matches the old broad pattern but is not a copy
      // this job wrote. It must neither suppress copies nor be pruned.
      writeFileSync(join(dst, "canonical-evil.sqlite"), "x");
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: src,
        targetDir: dst,
        dataDir: src,
        keep: 4,
        logger: (m) => logs.push(m),
        quickCheck: async () => ({ ok: true as const }),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual(["canonical-202612030000.sqlite"]);
      expect(existsSync(join(dst, "canonical-evil.sqlite"))).toBe(true);
      expect(readdirSync(dst)).toHaveLength(5); // 4 exact survivors + the ignored lookalike
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("review #3: refuses a target inside the data dir — no copy, no prune, nothing created", async () => {
    const root = mkdtempSync(join(tmpdir(), "nlm-offdisk-guard-"));
    try {
      const backups = join(root, "backups");
      mkdirSync(backups, { recursive: true });
      makeDb(join(backups, "canonical-202612071200.sqlite"), "new");
      const target = join(backups, "evil-target");
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: backups,
        targetDir: target,
        dataDir: root,
        logger: (m) => logs.push(m),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
      expect(res.refused ?? res.skipped).toMatch(/data dir|backups dir/i);
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(backups)).toEqual(["canonical-202612071200.sqlite"]);
      expect(logs.some((l) => /refus/i.test(l))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("review round 2 #3: a stale mountpoint (existing parent, missing leaf) copies nothing and creates nothing", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "nlm-offdisk-r2data-"));
    const volRoot = mkdtempSync(join(tmpdir(), "nlm-offdisk-r2vol-")); // stands in for /Volumes
    try {
      const backups = join(dataRoot, "backups");
      mkdirSync(backups, { recursive: true });
      makeDb(join(backups, "canonical-202612071200.sqlite"), "new");
      const target = join(volRoot, "Backup"); // parent exists, leaf missing: unmounted volume
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: backups,
        targetDir: target,
        dataDir: dataRoot,
        logger: (m) => logs.push(m),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
      expect(existsSync(target)).toBe(false);
      expect(logs.some((l) => /not mounted|does not exist/i.test(l))).toBe(true);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(volRoot, { recursive: true, force: true });
    }
  });

  it("review round 2 #2/#3: an existing file as target fails soft instead of throwing", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "nlm-offdisk-r2file-"));
    const volRoot = mkdtempSync(join(tmpdir(), "nlm-offdisk-r2volf-"));
    try {
      const backups = join(dataRoot, "backups");
      mkdirSync(backups, { recursive: true });
      makeDb(join(backups, "canonical-202612071200.sqlite"), "new");
      const target = join(volRoot, "file-target");
      writeFileSync(target, "not a directory");
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: backups,
        targetDir: target,
        dataDir: dataRoot,
        logger: (m) => logs.push(m),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
      expect(readFileSync(target, "utf8")).toBe("not a directory");
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(volRoot, { recursive: true, force: true });
    }
  });

  it("review round 2 #3: a deep missing tree is not built on the volume", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "nlm-offdisk-r2deep-"));
    const volRoot = mkdtempSync(join(tmpdir(), "nlm-offdisk-r2vold-"));
    try {
      const backups = join(dataRoot, "backups");
      mkdirSync(backups, { recursive: true });
      makeDb(join(backups, "canonical-202612071200.sqlite"), "new");
      const target = join(volRoot, "a", "b", "nlm");
      const logs: string[] = [];
      const res = await runWeeklyOffdiskSync({
        backupsDir: backups,
        targetDir: target,
        dataDir: dataRoot,
        logger: (m) => logs.push(m),
      });
      expect(res.copied).toBeNull();
      expect(res.pruned).toEqual([]);
      expect(existsSync(join(volRoot, "a"))).toBe(false);
      expect(logs.some((l) => /not mounted|does not exist/i.test(l))).toBe(true);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(volRoot, { recursive: true, force: true });
    }
  });
});

describe("review #3 resolveWeeklyDir", () => {
  const roots = { dataDir: "/Users/e/.nlm", backupsDir: "/Users/e/.nlm/backups", home: "/Users/e" };
  it("refuses relative paths", () => {
    expect(resolveWeeklyDir("mnt/nas/nlm", roots).ok).toBe(false);
  });
  it("refuses /, $HOME, the data dir, the backups dir, and anything inside the data dir", () => {
    for (const t of [
      "/",
      "/Users/e",
      "/Users/e/",
      "/Users/e/.nlm",
      "/Users/e/.nlm/backups",
      "/Users/e/.nlm/backups/x",
      "/Users/e/.nlm/evil",
    ]) {
      expect(resolveWeeklyDir(t, roots).ok).toBe(false);
    }
  });
  it("accepts a resolved off-disk target and normalizes it", () => {
    expect(resolveWeeklyDir("/Volumes/Promise RAID/Backups/MSM5/nlm/", roots)).toEqual({
      ok: true,
      dir: "/Volumes/Promise RAID/Backups/MSM5/nlm",
    });
  });
  it("accepts a path that merely shares a string prefix with the data dir", () => {
    expect(resolveWeeklyDir("/Users/e/.nlm2", roots).ok).toBe(true);
  });
});

function makeDb(path: string, label: string): void {
  const db = new Database(path);
  db.exec("CREATE TABLE t (a TEXT)");
  db.prepare("INSERT INTO t VALUES (?)").run(label);
  db.close();
}

function age(path: string, daysAgo: number): void {
  const t = new Date(Date.now() - daysAgo * 86_400_000);
  utimesSync(path, t, t);
}

describe("defaults", () => {
  it("pre-deploy window is 7 days", () => {
    expect(PREDEPLOY_KEEP_DAYS_DEFAULT).toBe(7);
  });

  it("removeWithSidecars removes the file and its sidecars, nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-sidecar-"));
    try {
      for (const f of ["work.sqlite.partial", "work.sqlite.partial-shm", "work.sqlite.partial-wal", "keep.sqlite"]) {
        writeFileSync(join(dir, f), "x");
      }
      removeWithSidecars(join(dir, "work.sqlite.partial"));
      expect(readdirSync(dir)).toEqual(["keep.sqlite"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
