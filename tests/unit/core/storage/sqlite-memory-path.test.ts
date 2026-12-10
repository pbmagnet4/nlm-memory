import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";

const migrationsDir = resolve("migrations");
describe("in-memory database paths", () => {
  it.each([":memory:", "file::memory:", "file:test?mode=memory&cache=shared"])("keeps %s in memory", (dbPath) => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-memory-path-"));
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const storage = SqliteStorage.create({ dbPath, migrationsDir });
      const db = storage.sessions.rawDb();
      db.exec("CREATE TABLE memory_path_test (value TEXT); INSERT INTO memory_path_test VALUES ('ok')");
      expect(db.prepare("SELECT value FROM memory_path_test").get()).toEqual({ value: "ok" });
      expect(storage.sessions.readPool).toBeUndefined();
      expect(storage.sessions.semanticReader).toBeUndefined();
      storage.close();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("an empty dbPath fails to open instead of silently using an in-memory database", () => {
  expect(() => SqliteStorage.create({ dbPath: "", migrationsDir })).toThrow(/SQLITE_CANTOPEN|unable to open|directory/i);
});
