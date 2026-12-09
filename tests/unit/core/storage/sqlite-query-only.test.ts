import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { onlineBackupSnapshot } from "../../../../src/core/storage/db-restore.js";

import { makeSession } from "../../../fixtures/sessions.js";
import { makeFact } from "../../../fixtures/facts.js";
import { withMainWrites } from "../../../helpers/with-main-writes.js";

const migrationsDir = resolve(__dirname, "../../../../migrations");

describe("file-backed SQLite main connection", () => {
  let dir: string;
  let storage: SqliteStorage;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nlm-query-only-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir, singleWriterGuard: true, installScopeProvider: () => "guard-scope" });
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

  it("routes startup registry and settings writes through the worker", async () => {
    await storage.sources.seedDefaults("team_local");
    await storage.providers.seedDefaults("team_local");
    await storage.teamTokens.ensureActive("fixture-token-hash", "team_local");
    await storage.classifierSettings.update({ timeoutMs: 3000 });
    await storage.embedderSettings.update("prose", { model: "fixture" });
    await storage.dreamSettings.save({ enabled: false });
    expect((await storage.sources.list("team_local")).length).toBeGreaterThan(0);
    expect((await storage.providers.list("team_local")).length).toBeGreaterThan(0);
    expect((await storage.classifierSettings.get()).timeoutMs).toBe(3000);
    expect((await storage.embedderSettings.get("prose")).model).toBe("fixture");
    expect(await storage.dreamSettings.load()).toEqual({ enabled: false });
  });

  it("routes adapter state updates on the guarded connection", async () => {
    const writer = storage.sessions.writeWorker!;
    await writer.call("adapterState", "recordFailed", ["fixture", "/file", 10]);
    expect(storage.rawDb().prepare("SELECT failure_count FROM adapter_state WHERE adapter_name = ?").get("fixture")).toEqual({ failure_count: 1 });
    await writer.call("adapterState", "resetFailures", ["fixture", "/file"]);
    await writer.call("adapterState", "recordSkipped", ["fixture", "/file", 11]);
    await writer.call("adapterState", "recordClassified", ["fixture", "/file", "session", 12]);
    expect(storage.rawDb().prepare("SELECT session_id, file_size, failure_count FROM adapter_state WHERE adapter_name = ?").get("fixture")).toEqual({ session_id: "session", file_size: 12, failure_count: 0 });
  });

  it("routes embedding config and chunk bookkeeping on the guarded connection", async () => {
    await storage.embeddingConfig.upsertLane({ lane: "prose", provider: "test", model: "test", dim: 768 }, "2026-01-01T00:00:00Z");
    expect(storage.embeddingConfig.getLane("prose")?.dim).toBe(768);
    await withMainWrites(storage, () => storage.sessions.insertSessionForTest(makeSession({ id: "guard-session", body: "guard text" })));
    await storage.sessions.markChunkEmbedPending("guard-session", 0, "failed");
    expect(storage.sessions.listChunksDueForEmbedding(10, new Date("2099-01-01"))).toHaveLength(1);
    await storage.sessions.clearChunkEmbedPending("guard-session", 0);
    expect(storage.sessions.listChunksDueForEmbedding(10, new Date("2099-01-01"))).toHaveLength(0);
    await storage.sessions.markChunkEmbedPending("guard-session", 0, "failed");
    expect(await storage.sessions.insertChunkEmbedding("guard-session", 0, new Float32Array(768))).toBe(true);
    await storage.sessions.deleteSessionChunks("guard-session");
    expect(storage.rawDb().prepare("SELECT COUNT(*) AS n FROM session_chunk_map WHERE session_id = ?").get("guard-session")).toEqual({ n: 0 });
    const fact = makeFact({ id: "guard-fact", sourceSessionId: "guard-session" });
    await storage.sessions.insertFactsForSession("team_local", "guard-session", storage.facts, [fact]);
    expect(await storage.facts.getById("team_local", "guard-fact")).not.toBeNull();
  });

  it("routes writing-sample writes through the guarded worker", async () => {
    const sample = { voice: "edward", channel: "linkedin", source: "published", text: "Guarded sample text", outcome: "published", sourceRef: "guard-ref", ts: "2026-11-20T09:00:00.000Z" } as const;
    const inserted = await storage.writingSamples.insert("team_local", sample);
    expect(inserted.skipped).toBe(false);
    expect(storage.rawDb().prepare("SELECT install_scope FROM writing_samples WHERE id = ?").get(inserted.id)).toEqual({ install_scope: "guard-scope" });
    await storage.writingSamples.upsertEmbedding("team_local", inserted.id, new Float32Array(768));
    expect(await storage.writingSamples.retireByRefs("team_local", ["guard-ref"])).toBe(1);
  });

  it("routes exemplar writes through the guarded worker", async () => {
    const input = { installScope: "guard-scope", signalId: null, sessionId: null, repo: "/repo", model: "model", lang: "ts", taskContext: "task", code: "const x = 1", codeHash: "hash1", outcome: "pass", gitSha: null, survived: null, scope: null, ts: "2026-11-20T09:00:00.000Z" } as const;
    const inserted = await storage.exemplars.insert("team_local", input);
    expect(inserted.skipped).toBe(false);
    expect(await storage.exemplars.insertMany("team_local", [{ ...input, codeHash: "hash2", code: "const x = 2" }])).toBe(1);
    const reverted = await storage.exemplars.insert("team_local", { ...input, codeHash: "hash3", code: "const x = 3", survived: 0 });
    await storage.exemplars.upsertEmbedding("team_local", inserted.id, new Float32Array(768));
    await storage.exemplars.upsertEmbedding("team_local", reverted.id, new Float32Array(768));
    expect(await storage.exemplars.setVerdict("team_local", inserted.id, { retired: true }, "human")).toEqual({ status: "applied" });
    expect(await storage.exemplars.applyBucketCap("team_local", "guard-scope", 10)).toBe(0);
    expect(await storage.exemplars.pruneReverted("team_local", "guard-scope")).toBe(1);
    expect(await storage.exemplars.getById("team_local", reverted.id)).toBeNull();
    expect(await storage.exemplars.pruneOlderThan("team_local", "2020-01-01")).toBe(0);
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
