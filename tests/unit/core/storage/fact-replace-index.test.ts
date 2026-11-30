import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type Database from "better-sqlite3";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import type { Fact } from "../../../../src/shared/types.js";
import { anchorRecord } from "../../../contract/source-anchor.contract.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");
const TENANT = "team_local";

function plan(db: Database.Database, sql: string, params: unknown[] = []): string[] {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => (r as { detail: string }).detail);
}

function indexSql(db: Database.Database, name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) as { sql: string } | undefined;
  expect(row, `expected index ${name} to exist`).toBeDefined();
  return row!.sql;
}

const fact = (id: string, session: string, createdAt: string): Fact => ({
  id, kind: "attribute", subject: "api", predicate: "port", value: id,
  sourceSessionId: session, sourceQuote: null, createdAt, supersededBy: null, confidence: 1,
});

async function ingest(storage: SqliteStorage, sessionId: string, body: string, facts: Fact[]): Promise<void> {
  await storage.sessions.insertSession(TENANT, anchorRecord(body, sessionId), null, null, { factStore: storage.facts, facts });
}

describe("fact replacement indexes (migration 054)", () => {
  let dir: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nlm-fact-index-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "t.db"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("applies migration 054 with the reshaped session index and partial superseded_by index", () => {
    const db = storage.rawDb();
    expect(db.prepare("SELECT name FROM schema_migrations WHERE version = 54").get()).toEqual({ name: "054_fact_replace_indexes" });
    expect(indexSql(db, "idx_facts_session")).toMatch(/\(\s*source_session_id\s*,\s*tenant_id\s*\)/);
    expect(indexSql(db, "idx_facts_superseded_by")).toMatch(/\(\s*superseded_by\s*,\s*tenant_id\s*\)/);
    expect(indexSql(db, "idx_facts_superseded_by")).toMatch(/WHERE\s+superseded_by\s+IS\s+NOT\s+NULL/);
  });

  it("serves the replace path from the new indexes without a full-table scan", () => {
    const db = storage.rawDb();
    const stale = plan(db, "SELECT id FROM facts WHERE source_session_id = ? AND tenant_id = ?", ["s1", TENANT]);
    expect(stale.join("\n")).toContain("idx_facts_session");
    expect(stale.join("\n")).not.toContain("SCAN");
    const orphans = plan(db,
      `SELECT id, subject, predicate, property_slug, property_source FROM facts WHERE superseded_by IN (SELECT id FROM facts WHERE source_session_id = ?) AND source_session_id != ? AND tenant_id = ?`,
      ["s1", "s1", TENANT]);
    expect(orphans.join("\n")).toContain("idx_facts_superseded_by");
    expect(orphans.join("\n")).not.toContain("SCAN facts");
    const del = plan(db, "DELETE FROM facts WHERE source_session_id = ? AND tenant_id = ?", ["s1", TENANT]);
    expect(del.join("\n")).toContain("idx_facts_session");
    expect(del.join("\n")).toContain("idx_facts_superseded_by");
    expect(del.join("\n")).not.toContain("SCAN");
  });

  it("canonical re-ingest keeps ON DELETE SET NULL and orphan-release semantics", async () => {
    await ingest(storage, "s1", "first body", [fact("a1", "s1", "2026-01-02T00:00:00Z")]);
    await ingest(storage, "s2", "second body", [fact("b1", "s2", "2026-01-01T00:00:00Z")]);
    expect((await storage.facts.getById(TENANT, "b1"))?.supersededBy).toBe("a1");
    await ingest(storage, "s1", "reingested body", [fact("a2", "s1", "2026-01-03T00:00:00Z")]);
    expect(await storage.facts.getById(TENANT, "a1")).toBeNull();
    expect((await storage.facts.getById(TENANT, "a2"))?.supersededBy).toBeNull();
    expect((await storage.facts.getById(TENANT, "b1"))?.supersededBy).toBe("a2");
    storage.rawDb().prepare("DELETE FROM facts WHERE id = ?").run("a2");
    expect((await storage.facts.getById(TENANT, "b1"))?.supersededBy).toBeNull();
  });
});
