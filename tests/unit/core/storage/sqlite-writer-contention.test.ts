/**
 * T3401 follow-up: with insertSession on the writer worker (a second write
 * connection), every main-connection write that is not a retry-next-pass
 * sweep must survive a collision without blocking the loop. User-facing
 * writes route through the same writer worker (one writer, no contention).
 *
 * Proves: an MCP write tool (supersede_fact -> factStore.retire) issued
 * while a slow writer insert holds the write lock succeeds, the loop stays
 * responsive while both are queued, and an UNWIRED write under the same lock
 * fails fast under the query-only guard.
 */

import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { SqliteFactStore } from "../../../../src/core/storage/sqlite-fact-store.js";
import { supersedeFactHandler } from "../../../../src/mcp/server.js";
import type { McpDeps } from "../../../../src/mcp/server.js";
import { makeFact } from "../../../fixtures/facts.js";
import type { IngestRecord } from "../../../../src/core/storage/sqlite-session-store.js";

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

describe("T3401 writer contention: user-facing writes route through the writer", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let origSupersedenceLog: string | undefined;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-writer-contention-"));
    origSupersedenceLog = process.env["NLM_SUPERSEDENCE_LOG"];
    process.env["NLM_SUPERSEDENCE_LOG"] = join(tmp, "supersedence-log.jsonl");
    storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR, singleWriterGuard: true });
    await storage.init();
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    if (origSupersedenceLog === undefined) delete process.env["NLM_SUPERSEDENCE_LOG"];
    else process.env["NLM_SUPERSEDENCE_LOG"] = origSupersedenceLog;
  });

  it("an MCP write issued while the writer holds the lock succeeds without blocking the loop", async () => {
    await storage.sessions.insertSession("team_local", makeRecord("contend_seed"));
    const fact = makeFact({ id: "contend_f1", sourceSessionId: "contend_seed" });
    const fixtureDb = new Database(join(tmp, "c.sqlite"));
    await new SqliteFactStore(fixtureDb).insert("team_local", fact);
    fixtureDb.close();

    // Hold the write lock from a separate connection.
    // The writer's insert blocks in its busy_timeout; the routed MCP write
    // queues behind it instead of failing with SQLITE_BUSY.
    const holder = new Database(join(tmp, "c.sqlite"));
    holder.exec("BEGIN IMMEDIATE");
    const insertP = storage.sessions.insertSession("team_local", makeRecord("contend_s"), null, null, {
      factStore: storage.facts,
      facts: [makeFact({ id: "contend_f2", sourceSessionId: "contend_s" })],
    });
    const deps = {
      recall: {},
      store: storage.sessions,
      factStore: storage.facts,
    } as unknown as McpDeps;
    const toolP = supersedeFactHandler(deps, "team_local", { fact_id: fact.id });

    // The loop must stay responsive while the writer is blocked: the worker
    // waits on its own thread and the routed op waits in its queue.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("loop blocked while writer held the lock")), 5000);
      setImmediate(() => {
        clearTimeout(timer);
        resolve();
      });
    });

    holder.exec("ROLLBACK");
    holder.close();
    await insertP;
    const result = await toolP;
    expect(result.isError).toBeFalsy();
    expect((await storage.facts.getById("team_local", fact.id))?.retiredAt).not.toBeNull();
  });

  it("the guard makes an unwired main-connection write fail fast", async () => {
    await storage.sessions.insertSession("team_local", makeRecord("contend_seed3"));
    const fact = makeFact({ id: "contend_f3", sourceSessionId: "contend_seed3" });
    const fixtureDb = new Database(join(tmp, "c.sqlite"));
    await new SqliteFactStore(fixtureDb).insert("team_local", fact);
    fixtureDb.close();
    const unwired = new SqliteFactStore(storage.sessions.rawDb());

    // A second connection holds RESERVED; the guard rejects the main write.
    const holder = new Database(join(tmp, "c.sqlite"));
    holder.exec("BEGIN IMMEDIATE");
    try {
      await expect(unwired.retire("team_local", fact.id)).rejects.toThrow(/readonly database/);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  });
});
