/**
 * T1769 — pending-table backlog age sampling: durable first-enqueue times
 * for the embedding-backlog alert. Facts and chunks, SQLite.
 *
 * Seeds a disposable temp-dir corpus, pins created_at values with UPDATEs
 * (writers stamp real time), and checks the sampler contract: idle shape,
 * oldest-wins, first-enqueue preservation across retries, SQLite datetime
 * normalization, legacy-NULL chunks as unknown, and mapped-chunk exclusion.
 * No live data, no network, no notifications.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import {
  normalizeDbTimestamp,
  oldestFactEmbedPending,
} from "../../../../src/core/facts/embed-missing.js";
import { oldestChunkEmbedPending } from "../../../../src/core/embedding/chunk-retry.js";
import { DEFAULT_TEAM_ID } from "../../../../src/core/tenancy/default-team.js";
import { makeSession } from "../../../fixtures/sessions.js";

const MIGRATIONS = resolve(__dirname, "../../../../migrations");

function vector(): Float32Array {
  const v = new Float32Array(768);
  v[1] = 1;
  return v;
}

describe("normalizeDbTimestamp", () => {
  it("normalizes SQLite datetime('now') to strict ISO UTC", () => {
    expect(normalizeDbTimestamp("2026-11-29 11:00:00")).toBe("2026-11-29T11:00:00Z");
  });
  it("passes strict ISO through and maps Date objects", () => {
    expect(normalizeDbTimestamp("2026-11-29T11:00:00Z")).toBe("2026-11-29T11:00:00Z");
    expect(normalizeDbTimestamp(new Date("2026-11-29T11:00:00Z"))).toBe("2026-11-29T11:00:00.000Z");
  });
  it("returns null for missing or unparseable input", () => {
    expect(normalizeDbTimestamp(null)).toBeNull();
    expect(normalizeDbTimestamp(undefined)).toBeNull();
    expect(normalizeDbTimestamp("not-a-date")).toBeNull();
  });
});

describe("oldestFactEmbedPending", () => {
  let dir: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nlm-pending-age-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "t.sqlite"), migrationsDir: MIGRATIONS });
    await storage.init();
    storage.sessions.insertSessionForTest(makeSession({ id: "cc_test_1" }));
    const db = storage.rawDb();
    for (const id of ["f0", "f1"]) {
      db.prepare(
        `INSERT INTO facts (id, kind, subject, predicate, value, source_session_id, confidence)
         VALUES (?, 'decision', ?, 'uses', 'v', 'cc_test_1', 0.9)`,
      ).run(id, `subj-${id}`);
    }
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is idle on an empty pending table", () => {
    expect(oldestFactEmbedPending(storage.rawDb())).toEqual({ pending: 0, oldestAt: null });
  });

  it("drives the backlog query from the pending table, not a scan of facts (T3525)", () => {
    const db = storage.rawDb();
    let sql = "";
    const proxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") return (s: string) => { sql = s; return target.prepare(s); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    oldestFactEmbedPending(proxy);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail);
    expect(plan.some((d) => /^SCAN p\b/.test(d))).toBe(true);
    expect(plan.some((d) => /^SCAN f\b/.test(d))).toBe(false);
  });

  it("returns the oldest first-enqueue time and preserves it across retries", async () => {
    storage.facts.markEmbedPending("f0", "boom");
    storage.facts.markEmbedPending("f1", "boom");
    const db = storage.rawDb();
    db.prepare("UPDATE fact_embed_pending SET created_at = '2026-11-29T11:30:00Z' WHERE fact_id = 'f0'").run();
    db.prepare("UPDATE fact_embed_pending SET created_at = '2026-11-29T11:00:00Z' WHERE fact_id = 'f1'").run();

    // A retry must never rejuvenate the row: re-mark f1 and the oldest stays put.
    storage.facts.markEmbedPending("f1", "boom again");
    expect(oldestFactEmbedPending(db)).toEqual({ pending: 2, oldestAt: "2026-11-29T11:00:00Z" });
  });

  it("normalizes writer-stamped SQLite datetimes to strict ISO", async () => {
    storage.facts.markEmbedPending("f0", "boom");
    const got = oldestFactEmbedPending(storage.rawDb());
    expect(got.pending).toBe(1);
    expect(got.oldestAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("excludes facts whose vector has since been written", async () => {
    storage.facts.markEmbedPending("f0", "boom");
    storage.facts.markEmbedPending("f1", "boom");
    const db = storage.rawDb();
    db.prepare("UPDATE fact_embed_pending SET created_at = '2026-11-29T11:00:00Z' WHERE fact_id = 'f0'").run();
    db.prepare("UPDATE fact_embed_pending SET created_at = '2026-11-29T12:00:00Z' WHERE fact_id = 'f1'").run();
    await storage.facts.upsertEmbedding(DEFAULT_TEAM_ID, "f0", vector());
    expect(oldestFactEmbedPending(db)).toEqual({ pending: 1, oldestAt: "2026-11-29T12:00:00Z" });
  });
});

describe("oldestFactEmbedPending eligibility (RC7 regression)", async () => {
  let dir: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nlm-fact-elig-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "t.sqlite"), migrationsDir: MIGRATIONS });
    await storage.init();
    storage.sessions.insertSessionForTest(makeSession({ id: "cc_test_1" }));
    const db = storage.rawDb();
    for (const id of ["elig", "sup", "ret", "gone", "healed"]) {
      db.prepare(
        `INSERT INTO facts (id, kind, subject, predicate, value, source_session_id, confidence)
         VALUES (?, 'decision', ?, 'uses', 'v', 'cc_test_1', 0.9)`,
      ).run(id, `subj-${id}`);
    }
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Production shape: 1 active already embedded + 8 superseded missing. */
  it("reads superseded, retired, deleted, and healed rows as idle, not backlog", async () => {
    const db = storage.rawDb();
    for (const id of ["elig", "sup", "ret", "gone", "healed"]) {
      storage.facts.markEmbedPending(id, "boom");
    }
    db.prepare("UPDATE fact_embed_pending SET created_at = '2026-11-29T10:00:00Z'").run();
    // 8x superseded shape: mark them superseded after queueing.
    db.prepare("UPDATE facts SET superseded_by = 'elig' WHERE id IN ('sup')").run();
    db.prepare("UPDATE facts SET retired_at = datetime('now') WHERE id = 'ret'").run();
    // Deleted fact: the FK cascade removes its pending row.
    db.prepare("DELETE FROM facts WHERE id = 'gone'").run();
    // Healed fact: vector present with a stale pending row beside it.
    await storage.facts.upsertEmbedding(DEFAULT_TEAM_ID, "healed", vector());
    db.prepare(
      `INSERT INTO fact_embed_pending (fact_id, attempts, last_error, next_attempt_at, created_at)
       VALUES ('healed', 1, 'stale', '2026-11-29T12:00:00Z', '2026-11-29T09:00:00Z')`,
    ).run();
    // The one eligible pending row is embedded too: nothing due, nothing aging.
    await storage.facts.upsertEmbedding(DEFAULT_TEAM_ID, "elig", vector());
    // upsertEmbedding deletes the pending row; re-add it stale to prove the
    // vector check excludes it even with an old enqueue time.
    db.prepare(
      `INSERT INTO fact_embed_pending (fact_id, attempts, last_error, next_attempt_at, created_at)
       VALUES ('elig', 1, 'stale', '2026-11-29T12:00:00Z', '2026-11-29T08:00:00Z')`,
    ).run();
    expect(oldestFactEmbedPending(db)).toEqual({ pending: 0, oldestAt: null });
  });

  it("exclusion contrast: older ineligible rows never mask the eligible oldest", async () => {
    const db = storage.rawDb();
    for (const id of ["elig", "sup"]) storage.facts.markEmbedPending(id, "boom");
    db.prepare("UPDATE fact_embed_pending SET created_at = '2026-11-29T11:00:00Z' WHERE fact_id = 'elig'").run();
    db.prepare("UPDATE fact_embed_pending SET created_at = '2026-11-29T09:00:00Z' WHERE fact_id = 'sup'").run();
    db.prepare("UPDATE facts SET superseded_by = 'elig' WHERE id = 'sup'").run();
    // The superseded row is two hours older but ineligible: the eligible
    // 11:00 row sets the age, matching the sweep's due set.
    expect(oldestFactEmbedPending(db)).toEqual({ pending: 1, oldestAt: "2026-11-29T11:00:00Z" });
  });
});

describe("oldestChunkEmbedPending", async () => {
  let dir: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nlm-chunk-age-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "t.sqlite"), migrationsDir: MIGRATIONS });
    await storage.init();
    storage.sessions.insertSessionForTest(makeSession({ id: "cc_test_1" }));
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is idle on an empty pending table", async () => {
    expect(oldestChunkEmbedPending(storage.rawDb())).toEqual({ pending: 0, oldestAt: null });
  });

  it("returns the oldest first-enqueue time and preserves it across retries", async () => {
    const sessions = storage.sessions;
    await sessions.markChunkEmbedPending("cc_test_1", 0, "boom", new Date("2026-11-29T11:30:00Z"));
    await sessions.markChunkEmbedPending("cc_test_1", 1, "boom", new Date("2026-11-29T11:00:00Z"));
    // Retry of chunk 1 with a later clock must not rejuvenate the row.
    await sessions.markChunkEmbedPending("cc_test_1", 1, "boom again", new Date("2026-11-29T12:00:00Z"));
    expect(oldestChunkEmbedPending(storage.rawDb())).toEqual({
      pending: 2,
      oldestAt: "2026-11-29T11:00:00.000Z",
    });
  });

  it("reads legacy NULL rows as unknown, never as idle or new", async () => {
    await storage.sessions.markChunkEmbedPending("cc_test_1", 0, "boom");
    storage.rawDb().prepare("UPDATE chunk_embed_pending SET created_at = NULL").run();
    expect(oldestChunkEmbedPending(storage.rawDb())).toEqual({ pending: 1, oldestAt: null });
  });

  it("excludes chunks that have since been mapped to a vector", async () => {
    const db = storage.rawDb();
    await storage.sessions.markChunkEmbedPending("cc_test_1", 0, "boom", new Date("2026-11-29T11:00:00Z"));
    await storage.sessions.markChunkEmbedPending("cc_test_1", 1, "boom", new Date("2026-11-29T12:00:00Z"));
    db.prepare("INSERT INTO session_chunk_map (chunk_id, session_id, chunk_idx) VALUES (7, 'cc_test_1', 0)").run();
    expect(oldestChunkEmbedPending(db)).toEqual({ pending: 1, oldestAt: "2026-11-29T12:00:00.000Z" });
  });
});
