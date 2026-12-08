import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { onlineBackupSnapshot } from "../../../../src/core/storage/db-restore.js";

import { withMainWrites } from "../../../helpers/with-main-writes.js";

const migrationsDir = resolve(__dirname, "../../../../migrations");

describe("file-backed SQLite main connection", () => {
  let dir: string;
  let storage: SqliteStorage;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nlm-query-only-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir, singleWriterGuard: true });
    await storage.init();
  });
  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects direct writes while allowing reads and worker writes", async () => {
    const db = storage.rawDb();
    expect(() => db.exec("CREATE TABLE forbidden (id INTEGER)")).toThrow(/readonly database/);
    expect(db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1 });
    await storage.nxtosSessionStarts.record("team_local", "guard-test");
    expect(db.prepare("SELECT session_id FROM nxtos_session_starts WHERE session_id = ?").get("guard-test")).toEqual({ session_id: "guard-test" });
  });

  it("restores the guard even when fixture setup throws", async () => {
    await expect(withMainWrites(storage, async () => {
      storage.rawDb().exec("CREATE TABLE fixture (id INTEGER)");
      throw new Error("fixture failure");
    })).rejects.toThrow("fixture failure");
    expect(() => storage.rawDb().exec("INSERT INTO fixture VALUES (1)")).toThrow(/readonly database/);
  });

  it("allows checkpoint and online backup", async () => {
    await storage.nxtosSessionStarts.record("team_local", "backup-test");
    expect(storage.rawDb().pragma("wal_checkpoint(TRUNCATE)")).toEqual(expect.arrayContaining([expect.objectContaining({ busy: 0 })]));
    const path = join(dir, "backup.sqlite");
    expect(await onlineBackupSnapshot(storage.rawDb(), path)).toBeGreaterThan(0);
    const backup = new Database(path, { readonly: true });
    try {
      expect(backup.prepare("SELECT session_id FROM nxtos_session_starts WHERE session_id = ?").get("backup-test")).toEqual({ session_id: "backup-test" });
    } finally { backup.close(); }
  });
});

it("leaves in-memory storage writable", async () => {
  const storage = SqliteStorage.create({ dbPath: ":memory:", migrationsDir });
  try {
    await storage.init();
    storage.rawDb().exec("CREATE TABLE allowed (id INTEGER)");
    expect(storage.rawDb().prepare("SELECT name FROM sqlite_master WHERE name = 'allowed'").get()).toEqual({ name: "allowed" });
  } finally { await storage.close(); }
});

it("keeps file-backed storage writable by default", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nlm-default-writes-"));
  const storage = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir });
  try {
    await storage.init();
    await withMainWrites(storage, () => storage.rawDb().exec("CREATE TABLE seeded (id INTEGER)"));
    storage.rawDb().exec("INSERT INTO seeded VALUES (1)");
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
