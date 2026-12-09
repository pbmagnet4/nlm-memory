import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { DEFAULT_TEAM_ID } from "../../../../src/core/tenancy/default-team.js";
import { makeFact } from "../../../fixtures/facts.js";
import { makeSession } from "../../../fixtures/sessions.js";

it("returns the same fact and embedding-due rows from pooled and in-memory reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fact-read-parity-"));
  const migrationsDir = resolve(__dirname, "../../../../migrations");
  const pooled = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir });
  const inline = SqliteStorage.create({ dbPath: ":memory:", migrationsDir });
  try {
    for (const storage of [pooled, inline]) {
      await storage.init();
      storage.sessions.insertSessionForTest(makeSession({ id: "s1" }));
      await storage.facts.insert(DEFAULT_TEAM_ID, makeFact({ id: "f1", sourceSessionId: "s1" }));
    }
    const query = vi.spyOn(pooled.facts.readPool!, "query");
    const ids = ["f1", "missing"];
    const now = new Date("2030-01-01T00:00:00Z");
    const expectedFacts = await inline.facts.getByIds(DEFAULT_TEAM_ID, ids);
    const expectedDue = await inline.facts.listFactsDueForEmbedding(DEFAULT_TEAM_ID, 10, now);
    expect(expectedFacts).toHaveLength(1);
    expect(expectedDue).toHaveLength(1);
    expect(await pooled.facts.getByIds(DEFAULT_TEAM_ID, ids)).toEqual(expectedFacts);
    expect(await pooled.facts.listFactsDueForEmbedding(DEFAULT_TEAM_ID, 10, now)).toEqual(expectedDue);
    expect(query).toHaveBeenCalledTimes(2);
  } finally {
    await pooled.close();
    await inline.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("serves corpus fact and entity counts through the read pool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corpus-read-pool-"));
  const storage = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir: resolve(__dirname, "../../../../migrations") });
  try {
    await storage.init();
    const query = vi.spyOn(storage.facts.readPool!, "query");
    const { sqliteCorpusStatsDeps } = await import("../../../../src/core/metrics/corpus-stats.js");
    const deps = sqliteCorpusStatsDeps(storage.rawDb(), join(dir, "db.sqlite"), undefined, storage.facts.readPool);
    expect(await deps.getFactStats()).toEqual({ factsActive: 0, factsSuperseded: 0, factsRetired: 0 });
    expect(await deps.getEntityStats()).toEqual({ entities: 0, hapaxEntities: 0 });
    expect(query).toHaveBeenCalledTimes(2);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
