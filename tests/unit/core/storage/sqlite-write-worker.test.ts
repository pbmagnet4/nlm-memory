import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteWriteWorker } from "../../../../src/core/storage/sqlite-write-worker.js";
import { SqliteFactStore } from "../../../../src/core/storage/sqlite-fact-store.js";
import { SqliteSessionStore } from "../../../../src/core/storage/sqlite-session-store.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { makeFact } from "../../../fixtures/facts.js";
import type { IngestRecord } from "../../../../src/core/storage/sqlite-session-store.js";

// Matches the construction used by other sqlite-session-store tests.
const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");

function makeRecord(id: string, body = `body ${id}`): IngestRecord {
  return {
    id,
    runtime: "claude-code",
    runtimeSessionId: id,
    startedAt: "2026-06-23T10:00:00.000Z",
    endedAt: "2026-06-23T11:00:00.000Z",
    durationMin: 60,
    label: `label ${id}`,
    summary: `summary ${id}`,
    body,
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

describe("T3401 single writer worker", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-write-worker-"));
    storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
  });
  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("a failed insert through the writer rolls everything back, retry repairs it", async () => {
    const rec = makeRecord("w_retry");
    const dup = makeFact({ id: "w_retry_f1", sourceSessionId: "w_retry" });
    await expect(
      storage.sessions.insertSession("team_local", rec, null, null, {
        factStore: storage.facts,
        facts: [dup, dup],
      }),
    ).rejects.toThrow();
    // Atomic rollback on the worker: no partial row, no partial facts.
    expect(await storage.sessions.getByIds("team_local", ["w_retry"])).toEqual([]);
    expect(await storage.facts.getById("team_local", "w_retry_f1")).toBeNull();
    // Retry with clean facts fully repairs: row, entities, markers, facts.
    await storage.sessions.insertSession("team_local", rec, null, null, {
      factStore: storage.facts,
      facts: [dup],
    });
    const [got] = await storage.sessions.getByIds("team_local", ["w_retry"]);
    expect(got?.label).toBe("label w_retry");
    expect(got?.entities).toContain("acme");
    expect(await storage.facts.getById("team_local", "w_retry_f1")).not.toBeNull();
  });

  it("concurrent inserts through one writer all commit with complete data", async () => {
    const ids = ["w_c1", "w_c2", "w_c3"];
    await Promise.all(
      ids.map((id) =>
        storage.sessions.insertSession("team_local", makeRecord(id), null, null, {
          factStore: storage.facts,
          facts: [makeFact({ id: `${id}_f1`, sourceSessionId: id })],
        }),
      ),
    );
    for (const id of ids) {
      const [got] = await storage.sessions.getByIds("team_local", [id]);
      expect(got?.label).toBe(`label ${id}`);
      expect(got?.entities).toContain("acme");
      expect(await storage.facts.getById("team_local", `${id}_f1`)).not.toBeNull();
    }
  });

  it("writer insert equals inline insert for the same record", async () => {
    const inline = new SqliteSessionStore({ dbPath: join(tmp, "inline.sqlite"), migrationsDir: MIGRATIONS_DIR });
    try {
      const rec = makeRecord("w_parity");
      const facts = [makeFact({ id: "w_parity_f1", sourceSessionId: "w_parity" })];
      await storage.sessions.insertSession("team_local", rec, null, null, {
        factStore: storage.facts,
        facts,
      });
      await inline.insertSession("team_local", rec, null, null, {
        factStore: new SqliteFactStore(inline.rawDb()),
        facts,
      });
      const [viaWriter] = await storage.sessions.getByIds("team_local", ["w_parity"]);
      const [viaInline] = await inline.getByIds("team_local", ["w_parity"]);
      expect(viaWriter).toEqual(viaInline);
      const wf = await storage.facts.getById("team_local", "w_parity_f1");
      const inf = await new SqliteFactStore(inline.rawDb()).getById("team_local", "w_parity_f1");
      expect(wf).toEqual(inf);
    } finally {
      inline.close();
    }
  });

  it("a durable (lesson) insert through the writer commits", async () => {
    const rec = { ...makeRecord("w_lesson"), runtime: "nxtlogs" };
    await storage.sessions.insertSession("team_local", rec, null, null, {
      factStore: storage.facts,
      facts: [makeFact({ id: "w_lesson_f1", sourceSessionId: "w_lesson" })],
    });
    const [got] = await storage.sessions.getByIds("team_local", ["w_lesson"]);
    expect(got?.label).toBe("label w_lesson");
  });

  it("ops after close reject instead of hanging", async () => {
    const worker = new SqliteWriteWorker(join(tmp, "c.sqlite"), MIGRATIONS_DIR);
    await worker.close();
    await expect(
      worker.insertSession({
        tenantId: "team_local",
        record: makeRecord("w_closed"),
        facts: null,
        supersedes: null,
        propertyOrigin: { origin: null, catalog: null },
        durable: false,
      }),
    ).rejects.toThrow("write worker closed");
  });
});
