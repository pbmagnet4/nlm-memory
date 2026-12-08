import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteFactStore } from "../../../../src/core/storage/sqlite-fact-store.js";
import { SqliteSessionStore } from "../../../../src/core/storage/sqlite-session-store.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { recordClassified, recordFailed, recordSkipped } from "../../../../src/core/scheduler/scan-once.js";
import { makeFact } from "../../../fixtures/facts.js";
import type { IngestRecord } from "../../../../src/core/storage/sqlite-session-store.js";

// Matches the construction used by other sqlite-session-store tests.
const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");

function capture() {
  const lines: string[] = [];
  return { lines, timing: { logger: (m: string) => lines.push(m), thresholdMs: 0 } };
}

function makeRecord(id: string): IngestRecord {
  return {
    id,
    runtime: "claude-code",
    runtimeSessionId: id,
    startedAt: "2026-06-23T10:00:00.000Z",
    endedAt: "2026-06-23T11:00:00.000Z",
    durationMin: 60,
    label: `label ${id}`,
    summary: `summary ${id}`,
    body: `body ${id}`,
    status: "closed",
    transcriptKind: "claude-code-jsonl",
    transcriptPath: `/tmp/${id}.jsonl`,
    transcriptOffset: null,
    transcriptLength: null,
    entities: ["acme"],
    decisions: ["ship it"],
    openQuestions: ["price?"],
    scope: null,
  };
}

describe("T3367 ingest write segments over 100ms are named", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-ingest-seg-"));
    storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
  });
  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("with a writer wired, the atomic insert leaves the loop with no sync slice", async () => {
    // T3401: the txn runs on the writer worker thread, so the loop's own
    // timing logger sees nothing cross the threshold — that is the point.
    const { lines, timing } = capture();
    await storage.sessions.insertSession(
      "team_local",
      makeRecord("seg_1"),
      null,
      null,
      { factStore: storage.facts, facts: [makeFact({ id: "seg_f1", sourceSessionId: "seg_1" })] },
      timing,
    );
    expect(lines).toEqual([]);
    const [got] = await storage.sessions.getByIds("team_local", ["seg_1"]);
    expect(got?.label).toBe("label seg_1");
    expect(got?.entities).toContain("acme");
  });

  it("inline without a writer, the whole atomic insert is one sync slice", async () => {
    const inline = new SqliteSessionStore({ dbPath: join(tmp, "inline.sqlite"), migrationsDir: MIGRATIONS_DIR });
    try {
      const { lines, timing } = capture();
      await inline.insertSession(
        "team_local",
        makeRecord("seg_inline"),
        null,
        null,
        {
          factStore: new SqliteFactStore(inline.rawDb()),
          facts: [makeFact({ id: "seg_inline_f1", sourceSessionId: "seg_inline" })],
        },
        timing,
      );
      expect(lines).toEqual([
        expect.stringMatching(/^\[loop\] sync ingest:insert-session \d/),
      ]);
    } finally {
      inline.close();
    }
  });

  it("a failed insert leaves nothing behind, so a retry repairs it fully", async () => {
    const rec = makeRecord("seg_retry");
    const dup = makeFact({ id: "seg_retry_f1", sourceSessionId: "seg_retry" });
    await expect(
      storage.sessions.insertSession("team_local", rec, null, null, {
        factStore: storage.facts,
        facts: [dup, dup],
      }),
    ).rejects.toThrow();
    // Atomic rollback: no partial row, no partial facts.
    expect(await storage.sessions.getByIds("team_local", ["seg_retry"])).toEqual([]);
    expect(await storage.facts.getById("team_local", "seg_retry_f1")).toBeNull();
    // Retry with clean facts fully repairs: row, entities, markers, facts.
    await storage.sessions.insertSession("team_local", rec, null, null, {
      factStore: storage.facts,
      facts: [dup],
    });
    const [got] = await storage.sessions.getByIds("team_local", ["seg_retry"]);
    expect(got?.label).toBe("label seg_retry");
    expect(got?.entities).toContain("acme");
    expect(got?.decisions).toContain("ship it");
    expect(await storage.facts.getById("team_local", "seg_retry_f1")).not.toBeNull();
  });

  it("names the classify-persistence writes", () => {
    const mem = new Database(":memory:");
    try {
      mem.exec(`CREATE TABLE adapter_state (
        adapter_name TEXT, source_path TEXT, last_offset INTEGER, file_size INTEGER,
        session_id TEXT, failure_count INTEGER, last_processed_at TEXT,
        PRIMARY KEY (adapter_name, source_path)
      )`);
      const { lines, timing } = capture();
      recordClassified(mem, "claude-code", "/tmp/x.jsonl", "s1", 10, timing);
      recordFailed(mem, "claude-code", "/tmp/y.jsonl", 11, timing);
      recordSkipped(mem, "claude-code", "/tmp/z.jsonl", 12, timing);
      expect(lines).toEqual([
        expect.stringMatching(/^\[loop\] sync ingest:classify-persist \d/),
        expect.stringMatching(/^\[loop\] sync ingest:classify-persist \d/),
        expect.stringMatching(/^\[loop\] sync ingest:classify-persist \d/),
      ]);
    } finally {
      mem.close();
    }
  });
});
