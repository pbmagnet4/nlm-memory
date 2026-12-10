import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { runMigrations } from "../../src/core/storage/migrate.js";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import { computeReDerivationOffLoop } from "../../src/core/metrics/re-derivation-offloop.js";
import { computeReDerivationRate, sqliteReDerivationDeps } from "../../src/core/metrics/re-derivation.js";
import { makeSession } from "../fixtures/sessions.js";

const migrationsDir = resolve(__dirname, "../../migrations");
const tenant = "default";

describe("re-derivation off-loop", () => {
  it("matches direct computation on a file-backed fixture and times out", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nlm-rederivation-worker-"));
    const storage = SqliteStorage.create({ dbPath: join(tmp, "db.sqlite"), migrationsDir });
    await storage.init();
    try {
      storage.sessions.insertSessionForTest(makeSession({ id: "a", entities: ["sqlite"], decisions: ["use sqlite"] }));
      const db = storage.sessions.rawDb();
      const direct = await computeReDerivationRate(sqliteReDerivationDeps(db, tenant), 3650);
      await expect(computeReDerivationOffLoop(db, tenant, 3650, { timeoutMs: 60_000 })).resolves.toEqual(direct);
      await expect(computeReDerivationOffLoop(db, tenant, 3650, { timeoutMs: 1 })).rejects.toThrow(/timed out after 1ms/);
    } finally {
      await storage.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("uses the direct path for an in-memory database", async () => {
    const db = new Database(":memory:");
    try {
      sqliteVec.load(db);
      runMigrations(db, migrationsDir);
      await expect(computeReDerivationOffLoop(db, tenant, 3650)).resolves.toEqual(
        await computeReDerivationRate(sqliteReDerivationDeps(db, tenant), 3650),
      );
    } finally { db.close(); }
  });
});
