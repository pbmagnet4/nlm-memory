/**
 * T1772 Part 1+2: the scheduled online backup job.
 * IO tests run against a real better-sqlite3 handle in a temp dir; the
 * free-space probe and (except in the last block) the check worker are
 * injected so the suite stays fast and deterministic.
 */
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  backupIntervalMs,
  backupKeep,
  backupStampUTC,
  INTEGRITY_STATE_FILENAME,
  nextScheduledBackupDelayMs,
  nightlySnapshotsToPrune,
  runScheduledBackup,
  scheduledBackupEnabled,
} from "../../../../src/core/storage/scheduled-backup.js";
import { runQuickCheckOnFile } from "../../../../src/core/storage/backup-check.js";

describe("env parsing", () => {
  it("defaults: 24h interval, keep 3 (T3201), enabled", () => {
    expect(backupIntervalMs({})).toBe(24 * 3_600_000);
    expect(backupKeep({})).toBe(3);
    expect(scheduledBackupEnabled({})).toBe(true);
  });
  it("honours NLM_BACKUP_INTERVAL_HOURS / NLM_BACKUP_KEEP / NLM_BACKUP=off", () => {
    expect(backupIntervalMs({ NLM_BACKUP_INTERVAL_HOURS: "6" })).toBe(6 * 3_600_000);
    expect(backupKeep({ NLM_BACKUP_KEEP: "3" })).toBe(3);
    expect(scheduledBackupEnabled({ NLM_BACKUP: "off" })).toBe(false);
  });
  it("falls back on garbage or non-positive values", () => {
    expect(backupIntervalMs({ NLM_BACKUP_INTERVAL_HOURS: "abc" })).toBe(24 * 3_600_000);
    expect(backupIntervalMs({ NLM_BACKUP_INTERVAL_HOURS: "0" })).toBe(24 * 3_600_000);
    expect(backupKeep({ NLM_BACKUP_KEEP: "-2" })).toBe(3);
    expect(backupKeep({ NLM_BACKUP_KEEP: "0" })).toBe(3);
  });
});

describe("backupStampUTC", () => {
  it("formats yyyyMMddHHMM in UTC, zero-padded", () => {
    expect(backupStampUTC(new Date("2026-11-11T05:07:33Z"))).toBe("202611110507");
    expect(backupStampUTC(new Date("2026-01-02T00:00:00Z"))).toBe("202601020000");
  });
});

describe("nextScheduledBackupDelayMs", () => {
  const interval = 24 * 3_600_000;

  it("runs when a verified snapshot becomes due after a late restart", () => {
    const now = Date.parse("2026-11-30T02:41:15Z");
    const result = { status: "skipped-fresh", file: "canonical-202611290333.sqlite" } as const;
    expect(nextScheduledBackupDelayMs(interval, result, now)).toBe(51 * 60_000 + 45_000);
  });

  it("uses the snapshot timestamp after success and retries errors soon", () => {
    const now = Date.parse("2026-11-30T03:33:45Z");
    const result = { status: "ok", file: "/tmp/backups/canonical-202611300333.sqlite" } as const;
    expect(nextScheduledBackupDelayMs(interval, result, now)).toBe(interval - 45_000);
    expect(nextScheduledBackupDelayMs(interval, { status: "failed" }, now)).toBe(5 * 60_000);
  });
});

describe("nightlySnapshotsToPrune (T3201: one window for both generations)", () => {
  const files = [
    "canonical-202611111200.sqlite",
    "canonical-202611101200.sqlite",
    "canonical-202611091200.sqlite",
    "canonical-2026-06-16.sqlite", // legacy generation shares the window
    "notes.txt",
  ];
  it("keeps the newest N snapshots across generations, prunes the rest", () => {
    expect(nightlySnapshotsToPrune(files, 2)).toEqual([
      "canonical-2026-06-16.sqlite",
      "canonical-202611091200.sqlite",
    ]);
  });
  it("keeps everything when keep >= count, and ignores non-snapshot names", () => {
    expect(nightlySnapshotsToPrune(files, 7)).toEqual([]);
  });
  it("prunes nothing when the dir holds only sidecars and partials", () => {
    expect(
      nightlySnapshotsToPrune(
        ["canonical-202611111200.sqlite-shm", "canonical-202611111200.sqlite.partial", "notes.txt"],
        1,
      ),
    ).toEqual([]);
  });
});

describe("runScheduledBackup (real sqlite)", () => {
  let tmp: string;
  let dbPath: string;
  let db: Database.Database;
  let logs: string[];
  let clock: { current: Date; ticks: number };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-sched-backup-"));
    dbPath = join(tmp, "canonical.sqlite");
    db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, body TEXT)");
    const ins = db.prepare("INSERT INTO sessions (id, body) VALUES (?, ?)");
    for (let i = 0; i < 50; i += 1) ins.run(`s${i}`, `row ${i} ${"x".repeat(200)}`);
    db.pragma("wal_checkpoint(TRUNCATE)");
    logs = [];
    clock = { current: new Date("2026-11-11T05:30:00Z"), ticks: 0 };
  });
  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const deps = (over: Record<string, unknown> = {}) => ({
    db,
    dbPath,
    env: {} as NodeJS.ProcessEnv,
    logger: (m: string) => logs.push(m),
    now: () => clock.current,
    elapsed: () => (clock.ticks += 137),
    freeBytes: async () => 1_000 * 1024 ** 3,
    quickCheck: async () => ({ ok: true as const }),
    ...over,
  });

  it("writes canonical-<UTC stamp>.sqlite, logs size+ms, records ok", async () => {
    const res = await runScheduledBackup(deps());
    expect(res.status).toBe("ok");
    const file = join(tmp, "backups", "canonical-202611110530.sqlite");
    expect(res.file).toBe(file);
    const names = readdirSync(join(tmp, "backups"));
    expect(names).toEqual(["canonical-202611110530.sqlite"]);
    expect(res.bytes).toBe(statSync(file).size);
    expect(res.bytes).toBeGreaterThan(0);
    // One summary line carrying size and duration.
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("canonical-202611110530.sqlite");
    expect(logs[0]).toMatch(/MiB in \d+ms check=ok pruned=0/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const state = JSON.parse(readFileSync(join(tmp, INTEGRITY_STATE_FILENAME), "utf8"));
    expect(state).toMatchObject({ backup: "canonical-202611110530.sqlite", ok: true });
  });

  it("the snapshot is a consistent, restorable copy of the live DB", async () => {
    const res = await runScheduledBackup(deps());
    const copy = new Database(res.file!, { readonly: true, fileMustExist: true });
    expect(copy.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 50 });
    copy.close();
  });

  it("names the finalize and predeploy phases when they cross the instrumented threshold", async () => {
    const lines: string[] = [];
    const res = await runScheduledBackup(deps({
      timing: { logger: (m: string) => lines.push(m), thresholdMs: 0 },
    }));
    expect(res.status).toBe("ok");
    // finalize stays lean (promotion + nightly rotation); the pre-deploy rm
    // burst moved to its own phase (T3400).
    expect(lines).toEqual([
      expect.stringMatching(/^\[loop\] sync db-backup:finalize \d/),
      expect.stringMatching(/^\[loop\] sync db-backup:predeploy \d/),
    ]);
  });

  it("skips while the newest scheduled snapshot is inside the interval", async () => {
    await runScheduledBackup(deps());
    clock.current = new Date("2026-11-11T06:30:00Z"); // +1h < 24h
    const res = await runScheduledBackup(deps());
    expect(res.status).toBe("skipped-fresh");
    expect(readdirSync(join(tmp, "backups"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("skipped"))).toBe(true);
  });

  it("runs again past the interval (NLM_BACKUP_INTERVAL_HOURS)", async () => {
    await runScheduledBackup(deps());
    clock.current = new Date("2026-11-11T06:30:00Z");
    const res = await runScheduledBackup(deps({ env: { NLM_BACKUP_INTERVAL_HOURS: "0.5" } }));
    expect(res.status).toBe("ok");
    expect(readdirSync(join(tmp, "backups"))).toHaveLength(2);
  });

  it("does not count legacy date-stamped snapshots for freshness", async () => {
    mkdirSync(join(tmp, "backups"), { recursive: true });
    writeFileSync(join(tmp, "backups", "canonical-2026-11-11.sqlite"), "legacy");
    const res = await runScheduledBackup(deps());
    expect(res.status).toBe("ok");
  });

  it("skips with WARN when free space is below 3x the DB size", async () => {
    const dbBytes = statSync(dbPath).size;
    const res = await runScheduledBackup(deps({ freeBytes: async () => dbBytes * 2 }));
    expect(res.status).toBe("skipped-low-disk");
    expect(readdirSync(join(tmp, "backups"))).toHaveLength(0);
    expect(logs.some((l) => l.startsWith("[backup] WARN") && l.includes("3x db size"))).toBe(true);
  });

  it("T3201: keeps the newest N across both generations, sidecars die with their base", async () => {
    const dir = join(tmp, "backups");
    mkdirSync(dir, { recursive: true });
    for (const stamp of ["202601010000", "202601020000", "202601030000"]) {
      writeFileSync(join(dir, `canonical-${stamp}.sqlite`), "old");
    }
    writeFileSync(join(dir, "canonical-202601010000.sqlite-shm"), "sidecar of a pruned base");
    writeFileSync(join(dir, "canonical-2026-01-01.sqlite"), "legacy");
    writeFileSync(join(dir, "canonical-202001010000.sqlite.partial-shm"), "stale partial sidecar");
    const res = await runScheduledBackup(deps({ env: { NLM_BACKUP_KEEP: "2" } }));
    expect(res.status).toBe("ok");
    const names = readdirSync(dir).sort();
    expect(names).toContain("canonical-202611110530.sqlite"); // newest
    expect(names).toContain("canonical-202601030000.sqlite"); // second newest
    expect(names).not.toContain("canonical-202601010000.sqlite");
    expect(names).not.toContain("canonical-202601010000.sqlite-shm"); // sidecar removed with base
    expect(names).not.toContain("canonical-202601020000.sqlite");
    expect(names).not.toContain("canonical-2026-01-01.sqlite"); // legacy shares the window now
    expect(names).not.toContain("canonical-202001010000.sqlite.partial-shm"); // stale partial swept
    expect(logs[0]).toContain("pruned=3");
  });

  it("T3201: a successful pass prunes expired pre-deploy copies and copies weekly off-disk", async () => {
    writeFileSync(join(tmp, "canonical.sqlite.bak-20200101-old"), "old");
    writeFileSync(join(tmp, "canonical.sqlite.bak-20200101-old-shm"), "old");
    writeFileSync(join(tmp, "canonical.sqlite.bak-20261110-rc11-public"), "recent");
    const weekly = mkdtempSync(join(tmpdir(), "nlm-weekly-"));
    try {
      const res = await runScheduledBackup(deps({ env: { NLM_BACKUP_WEEKLY_DIR: weekly } }));
      expect(res.status).toBe("ok");
      const top = readdirSync(tmp);
      expect(top).not.toContain("canonical.sqlite.bak-20200101-old");
      expect(top).not.toContain("canonical.sqlite.bak-20200101-old-shm");
      expect(top).toContain("canonical.sqlite.bak-20261110-rc11-public"); // newest guard kept
      expect(readdirSync(weekly)).toEqual(["canonical-202611110530.sqlite"]);
      // No half-written temps or check sidecars survive next to either generation.
      for (const d of [tmp, join(tmp, "backups")]) {
        expect(readdirSync(d).some((f) => f.includes(".partial"))).toBe(false);
      }
      expect(logs.some((l) => l.includes("pruned pre-deploy copy"))).toBe(true);
      expect(logs.some((l) => l.includes("weekly off-disk copy"))).toBe(true);
    } finally {
      rmSync(weekly, { recursive: true, force: true });
    }
  });

  it("review #4: NLM_PREDEPLOY_KEEP_DAYS flows into pre-deploy retention", async () => {
    writeFileSync(join(tmp, "canonical.sqlite.bak-20200101-old"), "old");
    writeFileSync(join(tmp, "canonical.sqlite.bak-20261110-rc11-public"), "recent");
    const res = await runScheduledBackup(deps({ env: { NLM_PREDEPLOY_KEEP_DAYS: "3650" } }));
    expect(res.status).toBe("ok");
    const top = readdirSync(tmp);
    // A 6-year-old group the default 7d window would prune survives the override.
    expect(top).toContain("canonical.sqlite.bak-20200101-old");
    expect(top).toContain("canonical.sqlite.bak-20261110-rc11-public");
  });

  it("prunes only after a verified success: a failed check keeps every existing snapshot", async () => {
    const dir = join(tmp, "backups");
    mkdirSync(dir, { recursive: true });
    const olds = ["202601010000", "202601020000", "202601030000"].map((s) => `canonical-${s}.sqlite`);
    for (const f of olds) writeFileSync(join(dir, f), "good");
    const res = await runScheduledBackup(deps({
      env: { NLM_BACKUP_KEEP: "2" },
      quickCheck: async () => ({ ok: false, error: "corrupt" }),
    }));
    expect(res.status).toBe("failed");
    // The replacement was discarded, so the retention set must be exactly
    // what it was: pruning known-good snapshots before there is a verified
    // replacement shrinks the recovery window on a run that produced nothing.
    expect(readdirSync(dir).sort()).toEqual([...olds].sort());
    expect(res.pruned ?? []).toHaveLength(0);
    const failed = logs.find((l) => l.includes("check=FAILED"));
    expect(failed).toBeDefined();
    expect(failed).toContain("pruned=0");
  });

  it("discards the snapshot and returns failed when quick_check fails on it", async () => {
    const res = await runScheduledBackup(deps({
      quickCheck: async () => ({ ok: false, error: "btree msg for page 3: corrupt" }),
    }));
    // A known-bad copy is never promoted to the canonical name: it would
    // sit there suppressing retries for a full interval and could be
    // restored by an operator who trusts the rotation.
    expect(res.status).toBe("failed");
    expect(res.integrityOk).toBe(false);
    expect(res.reason).toContain("corrupt");
    expect(readdirSync(join(tmp, "backups"))).toEqual([]); // no final, no partial
    expect(logs.some((l) => l.startsWith("[backup] ERROR quick_check FAILED") && l.includes("corrupt"))).toBe(true);
    expect(logs.some((l) => l.includes("check=FAILED"))).toBe(true);
    const state = JSON.parse(readFileSync(join(tmp, INTEGRITY_STATE_FILENAME), "utf8"));
    expect(state).toMatchObject({ backup: "canonical-202611110530.sqlite", ok: false, error: "btree msg for page 3: corrupt" });
  });

  it("treats a throwing check as a failed check, not a crashed run", async () => {
    const res = await runScheduledBackup(deps({
      quickCheck: async () => { throw new Error("worker exploded"); },
    }));
    expect(res.status).toBe("failed");
    expect(res.integrityOk).toBe(false);
    expect(readdirSync(join(tmp, "backups"))).toEqual([]);
    expect(logs.some((l) => l.includes("worker exploded"))).toBe(true);
  });

  it("returns failed and removes the partial when the copy throws mid-write (ENOSPC)", async () => {
    const halfWritten = { backup: async (p: string) => {
      writeFileSync(p, "half a database");
      throw new Error("SqliteError: database or disk is full");
    } } as unknown as Database.Database;
    const res = await runScheduledBackup(deps({ db: halfWritten }));
    expect(res.status).toBe("failed");
    expect(res.reason).toMatch(/disk is full/);
    expect(readdirSync(join(tmp, "backups"))).toEqual([]); // partial cleaned up, nothing promoted
    expect(logs.some((l) => l.startsWith("[backup] ERROR") && l.includes("disk is full"))).toBe(true);
  });

  it("a discarded backup does not make the freshness gate skip the next pass", async () => {
    const bad = await runScheduledBackup(deps({
      quickCheck: async () => ({ ok: false, error: "corrupt" }),
    }));
    expect(bad.status).toBe("failed");
    // Same clock minute → same stamp. The failed run left no verified
    // snapshot behind, so this pass must run again, not return skipped-fresh.
    const retry = await runScheduledBackup(deps());
    expect(retry.status).toBe("ok");
    expect(readdirSync(join(tmp, "backups"))).toEqual(["canonical-202611110530.sqlite"]);
  });
});

describe("runQuickCheckOnFile (real worker thread)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-backup-check-"));
  });
  it("passes ok on a healthy backup file", async () => {
    const src = join(tmp, "good.sqlite");
    const db = new Database(src);
    db.exec("CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('x')");
    await db.backup(join(tmp, "snap.sqlite"));
    db.close();
    const res = await runQuickCheckOnFile(join(tmp, "snap.sqlite"));
    expect(res).toEqual({ ok: true });
  });
  it("fails (does not throw) on a file that is not a database", async () => {
    const bad = join(tmp, "bad.sqlite");
    writeFileSync(bad, "this is not sqlite at all, not even a little");
    const res = await runQuickCheckOnFile(bad);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/not a database|file is not a database/i);
  });
  // Timeout raise (15s default -> 60s): runQuickCheckOnFile spawns a real worker
  // thread that registers tsx and compiles the worker graph from source — fast
  // alone, tens of seconds when the gate host runs parallel suites. The spawn
  // is what this test exercises, so the wait is inherent, not incidental.
  it("detects page corruption in a snapshot", async () => {
    const src = join(tmp, "corrupt-src.sqlite");
    const db = new Database(src);
    db.exec("CREATE TABLE t (a TEXT)");
    const ins = db.prepare("INSERT INTO t (a) VALUES (?)");
    // One transaction: 500 autocommitted 400-byte inserts (each its own fsync)
    // stall a loaded gate host; the garbled-page setup is identical either way.
    db.transaction((n: number) => { for (let i = 0; i < n; i += 1) ins.run("y".repeat(400)); })(500);
    db.close();
    const snap = join(tmp, "corrupt-snap.sqlite");
    const ro = new Database(src);
    await ro.backup(snap);
    ro.close();
    // Garble a mid-file page (header is page 1; leave it intact so a
    // quick_check runs rather than the open failing).
    const buf = readFileSync(snap);
    const off = Math.floor(buf.length / 2);
    buf.fill(0xAB, off, off + 4096);
    writeFileSync(snap, buf);
    const res = await runQuickCheckOnFile(snap);
    expect(res.ok).toBe(false);
  }, 60_000);
});
