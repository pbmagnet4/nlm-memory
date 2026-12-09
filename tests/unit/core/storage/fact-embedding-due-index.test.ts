import { expect, it } from "vitest";
import { resolve } from "node:path";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { DEFAULT_TEAM_ID } from "../../../../src/core/tenancy/default-team.js";
import { makeFact } from "../../../fixtures/facts.js";
import { makeSession } from "../../../fixtures/sessions.js";

it("indexes missing embeddings while preserving the original sweep results", async () => {
  const storage = SqliteStorage.create({ dbPath: ":memory:", migrationsDir: resolve(__dirname, "../../../../migrations") });
  try {
    await storage.init();
    storage.sessions.insertSessionForTest(makeSession({ id: "s1" }));
    for (const [i, id] of ["embedded", "missing", "superseded", "retired", "pending", "due"].entries()) {
      await storage.facts.insert(DEFAULT_TEAM_ID, makeFact({ id, sourceSessionId: "s1", createdAt: `2020-01-0${i + 1}T00:00:00Z` }));
    }
    await storage.facts.upsertEmbedding(DEFAULT_TEAM_ID, "embedded", new Float32Array(768));
    await storage.facts.upsertEmbedding(DEFAULT_TEAM_ID, "superseded", new Float32Array(768));
    await storage.facts.markSuperseded(DEFAULT_TEAM_ID, "superseded", "missing");
    await storage.facts.retire(DEFAULT_TEAM_ID, "retired");
    storage.facts.markEmbedPending("pending", "error", new Date("2030-01-01T00:00:00Z"));
    storage.facts.markEmbedPending("due", "error", new Date("2020-01-01T00:00:00Z"));
    const now = new Date("2025-01-01T00:00:00Z");
    const db = storage.rawDb();
    const original = db.prepare(`SELECT f.id, f.subject, f.predicate, f.value FROM facts f
      LEFT JOIN fact_embed_pending p ON p.fact_id = f.id
      WHERE f.superseded_by IS NULL AND f.retired_at IS NULL AND f.tenant_id = ?
      AND f.id NOT IN (SELECT id FROM fact_embeddings_rowids)
      AND (p.fact_id IS NULL OR p.next_attempt_at <= ?) ORDER BY f.created_at LIMIT ?`).all(DEFAULT_TEAM_ID, now.toISOString(), 25);
    expect(original.map((row: any) => row.id)).toEqual(["missing", "due"]);
    expect(await storage.facts.listFactsDueForEmbedding(DEFAULT_TEAM_ID, 25, now)).toEqual(original);
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM facts WHERE tenant_id = ? AND superseded_by IS NULL AND retired_at IS NULL AND embedded_at IS NULL ORDER BY created_at LIMIT ?`).all(DEFAULT_TEAM_ID, 25);
    expect(JSON.stringify(plan)).toContain("idx_facts_embedding_due");
    await storage.facts.markSuperseded(DEFAULT_TEAM_ID, "superseded", null);
    expect((await storage.facts.listFactsDueForEmbedding(DEFAULT_TEAM_ID, 25, now)).map((f) => f.id)).toEqual(["missing", "superseded", "due"]);
    await expect(storage.facts.upsertEmbedding(DEFAULT_TEAM_ID, "embedded", new Float32Array(2))).rejects.toThrow();
    expect((await storage.facts.listFactsDueForEmbedding(DEFAULT_TEAM_ID, 25, now)).map((f) => f.id)).not.toContain("embedded");
  } finally { await storage.close(); }
});

it("backfills embedding state when upgrading an existing database", async () => {
  const storage = SqliteStorage.create({ dbPath: ":memory:", migrationsDir: resolve(__dirname, "../../../../migrations") });
  try {
    storage.sessions.insertSessionForTest(makeSession({ id: "s1" }));
    await storage.facts.insert(DEFAULT_TEAM_ID, makeFact({ id: "embedded", sourceSessionId: "s1" }));
    await storage.facts.insert(DEFAULT_TEAM_ID, makeFact({ id: "missing", sourceSessionId: "s1" }));
    const db = storage.rawDb();
    db.exec("DROP INDEX idx_facts_embedding_due; ALTER TABLE facts DROP COLUMN embedded_at; DELETE FROM schema_migrations WHERE version = 56");
    db.prepare("INSERT INTO fact_embeddings (fact_id, embedding) VALUES (?, ?)").run("embedded", Buffer.alloc(768 * 4));
    const { runMigrations } = await import("../../../../src/core/storage/migrate.js");
    runMigrations(db, resolve(__dirname, "../../../../migrations"));
    expect(await storage.facts.listFactsDueForEmbedding(DEFAULT_TEAM_ID, 25)).toMatchObject([{ id: "missing" }]);
  } finally { await storage.close(); }
});
