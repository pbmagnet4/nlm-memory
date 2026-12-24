/** A chat deleted in Nxt is erased from memory on the next scheduler tick. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NxtAdapter } from "../../src/core/adapters/nxt.js";
import { ScanScheduler } from "../../src/core/scheduler/scheduler.js";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import { DEFAULT_CLASSIFY_RESULT, StubClassifier, StubEmbedder } from "../fixtures/llm-stubs.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../migrations");
const FACT = { kind: "attribute" as const, subject: "nxt", predicate: "port", value: "4100", confidence: 0.9 };
let tmp: string;
let sessions: string;
let storage: SqliteStorage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "nxt-forget-"));
  sessions = join(tmp, "os", "chats", "sessions");
  mkdirSync(sessions, { recursive: true });
  storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
  await storage.init();
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

function chat(id: string): void {
  writeFileSync(join(sessions, `${id}.yaml`), `id: ${id}\nengine: nxtagent\n`);
  const log = join(sessions, `${id}.jsonl`);
  writeFileSync(log, [
    { role: "user", text: `zebra question ${id}`, ts: "2026-12-24T10:00:00Z" },
    { role: "assistant", text: "port 4100", ts: "2026-12-24T10:01:00Z" },
  ].map((e) => JSON.stringify(e)).join("\n"));
  const old = Date.now() / 1000 - 3600;
  utimesSync(log, old, old);
}

it("erases the session, its facts, vectors and search text, and leaves the others", async () => {
  chat("aaaa");
  chat("bbbb");
  const scheduler = new ScanScheduler({
    store: storage.sessions, factStore: storage.facts, adapters: [new NxtAdapter({ statePath: join(tmp, "os") })],
    classifier: new StubClassifier({ ...DEFAULT_CLASSIFY_RESULT, facts: [FACT] }), embedder: new StubEmbedder(), logger: () => {},
  });
  await scheduler.tick();
  const db = storage.sessions.rawDb();
  const count = (sql: string): number => (db.prepare(sql).get() as { c: number }).c;
  const ids = () => (db.prepare("SELECT id FROM sessions ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  expect(ids()).toEqual(["nxt_aaaa", "nxt_bbbb"]);
  const before = {
    chunks: count("SELECT COUNT(*) AS c FROM session_embedding_chunks"),
    facts: count("SELECT COUNT(*) AS c FROM facts"),
  };
  expect(before.facts).toBeGreaterThan(1);

  rmSync(join(sessions, "aaaa.yaml"));
  rmSync(join(sessions, "aaaa.jsonl"));
  await scheduler.tick();

  expect(ids()).toEqual(["nxt_bbbb"]);
  expect(count("SELECT COUNT(*) AS c FROM facts WHERE source_session_id = 'nxt_aaaa'")).toBe(0);
  expect(count("SELECT COUNT(*) AS c FROM session_embedding_chunks")).toBe(before.chunks / 2);
  expect(count("SELECT COUNT(*) AS c FROM fact_embeddings e WHERE NOT EXISTS (SELECT 1 FROM facts f WHERE f.id = e.fact_id)")).toBe(0);
  expect(count("SELECT COUNT(*) AS c FROM sessions_fts WHERE sessions_fts MATCH 'zebra'")).toBe(1);
  expect(count("SELECT COUNT(*) AS c FROM adapter_state WHERE source_path LIKE '%aaaa%'")).toBe(0);
  expect(count("SELECT COUNT(*) AS c FROM entities WHERE session_count = 1")).toBe(1);
  expect(db.pragma("foreign_key_check")).toEqual([]);

  rmSync(join(sessions, "bbbb.yaml"));
  rmSync(join(sessions, "bbbb.jsonl"));
  await scheduler.tick();
  expect(count("SELECT COUNT(*) AS c FROM sessions")).toBe(0);
  expect(count("SELECT COUNT(*) AS c FROM entities")).toBe(0);
});
