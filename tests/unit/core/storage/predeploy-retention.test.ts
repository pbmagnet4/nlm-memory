/**
 * T3201: retention for pre-deploy `canonical.sqlite.bak-<yyyymmdd>-<label>`
 * copies plus the weekly off-disk copy target. IO tests use a temp dir as
 * the data dir; nothing here touches the live ~/.nlm.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  offdiskDir,
  predeployBackupsToPrune,
  PREDEPLOY_KEEP_DAYS_DEFAULT,
  runPredeployRetention,
  runWeeklyOffdiskCopy,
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

  it("deletes exactly the expired groups and logs every deletion", () => {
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
    const res = runPredeployRetention(dir, { nowMs: NOW, logger });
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

  it("deletes nothing when the integrity state reports a failed check", () => {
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
    const res = runPredeployRetention(dir, { nowMs: NOW, logger });
    expect(res.pruned).toEqual([]);
    expect(res.refused).toMatch(/verification failed/);
    expect(readdirSync(dir)).toHaveLength(3);
  });
});

describe("weekly off-disk copy", () => {
  it("offdiskDir: null when unconfigured, the dir otherwise", () => {
    expect(offdiskDir({})).toBeNull();
    expect(offdiskDir({ NLM_BACKUP_WEEKLY_DIR: "" })).toBeNull();
    expect(offdiskDir({ NLM_BACKUP_WEEKLY_DIR: "/mnt/nas/nlm" })).toBe("/mnt/nas/nlm");
  });

  it("copies the newest snapshot when the target is missing or stale, skips when fresh", () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-src-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-dst-"));
    try {
      writeFileSync(join(src, "canonical-202611010000.sqlite"), "old");
      writeFileSync(join(src, "canonical-202612071200.sqlite"), "new");
      const logs: string[] = [];
      const logger = (m: string) => logs.push(m);
      // Empty target → copy the newest.
      const first = runWeeklyOffdiskCopy({ backupsDir: src, targetDir: dst, logger });
      expect(first.copied).toBe("canonical-202612071200.sqlite");
      expect(readFileSync(join(dst, "canonical-202612071200.sqlite"), "utf8")).toBe("new");
      // Fresh target → skip.
      const second = runWeeklyOffdiskCopy({ backupsDir: src, targetDir: dst, logger });
      expect(second.copied).toBeNull();
      expect(second.skipped).toMatch(/fresh/);
      // Stale target (only the month-old copy, aged 8d) → copy the newest.
      rmSync(join(dst, "canonical-202612071200.sqlite"));
      writeFileSync(join(dst, "canonical-202611010000.sqlite"), "old");
      const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
      utimesSync(join(dst, "canonical-202611010000.sqlite"), eightDaysAgo, eightDaysAgo);
      const third = runWeeklyOffdiskCopy({ backupsDir: src, targetDir: dst, logger });
      expect(third.copied).toBe("canonical-202612071200.sqlite");
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("copies nothing when there is no snapshot to copy", () => {
    const src = mkdtempSync(join(tmpdir(), "nlm-offdisk-empty-"));
    const dst = mkdtempSync(join(tmpdir(), "nlm-offdisk-empty-dst-"));
    try {
      const res = runWeeklyOffdiskCopy({ backupsDir: src, targetDir: dst, logger: () => {} });
      expect(res.copied).toBeNull();
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });
});

describe("defaults", () => {
  it("pre-deploy window is 7 days", () => {
    expect(PREDEPLOY_KEEP_DAYS_DEFAULT).toBe(7);
  });
});
