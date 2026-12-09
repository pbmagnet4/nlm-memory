/**
 * T1770 off-loop daily integrity check (scheduler side + worker wrapper).
 *
 * Covers the scoped contract only:
 * - file-backed SQLite runs the sweep in a worker over a separate read-only
 *   connection (violation detected, DB unmodified);
 * - `:memory:` falls back to the direct path;
 * - 24 h cadence stamps only on success and skips the second tick;
 * - PG branch never calls the runner;
 * - a rejecting runner logs `[integrity] check error` without breaking the tick.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { runMigrations } from "../../../../src/core/storage/migrate.js";
import { ScanScheduler } from "../../../../src/core/scheduler/scheduler.js";
import { PgSessionStore } from "../../../../src/core/storage/pg-session-store.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { INTEGRITY_WORKER_TIMEOUT_MS, runCheapChecksOffLoop } from "../../../../src/core/integrity/integrity-offloop.js";
import { runCheapChecksOnSqlite } from "../../../../src/core/integrity/check-invariants.js";
import { makeSession } from "../../../fixtures/sessions.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");
const INTEGRITY_ENV = "NLM_INTEGRITY_CACHE";

let tmp: string;
let prevIntegrityEnv: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nlm-sched-integrity-"));
  prevIntegrityEnv = process.env[INTEGRITY_ENV];
  process.env[INTEGRITY_ENV] = join(tmp, "integrity-cache.json");
});

afterEach(() => {
  if (prevIntegrityEnv === undefined) delete process.env[INTEGRITY_ENV];
  else process.env[INTEGRITY_ENV] = prevIntegrityEnv;
  rmSync(tmp, { recursive: true, force: true });
});

function stubClassifier() {
  return {
    embed: async () => {
      throw new Error("stub");
    },
    classify: async () => {
      throw new Error("stub");
    },
    rewriteForRecall: async () => {
      throw new Error("stub");
    },
    nameWorkstream: async () => {
      throw new Error("stub");
    },
  };
}

describe("runCheapChecksOffLoop", () => {
  it("detects a violation on a file-backed DB without writing (read-only worker)", async () => {
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      storage.sessions.insertSessionForTest(makeSession({ id: "s1" }));
      storage.sessions.rawDb()
        .prepare("INSERT INTO session_edges (from_session, to_session, kind) VALUES (?, ?, 'supersedes')")
        .run("s1", "s1");
      const violations = await runCheapChecksOffLoop(storage.sessions.rawDb());
      expect(violations.find((v) => v.id === "I1")).toBeDefined();
      // Read-only: the self-loop is still there for `nlm doctor --fix`.
      const remaining = storage.sessions.rawDb()
        .prepare("SELECT COUNT(*) AS n FROM session_edges WHERE from_session = to_session")
        .get() as { n: number };
      expect(remaining.n).toBe(1);
    } finally {
      await storage.close();
    }
  });

  it("falls back to the direct path for :memory: databases", async () => {
    const db = new Database(":memory:");
    try {
      sqliteVec.load(db);
      runMigrations(db, MIGRATIONS_DIR);
      db.prepare(
        "INSERT INTO sessions (id, runtime, runtime_session_id, started_at, label, summary, status, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("s1", "claude-code", "r1", new Date().toISOString(), "t", "s", "closed", "default");
      db.prepare("INSERT INTO session_edges (from_session, to_session, kind) VALUES (?, ?, 'supersedes')").run("s1", "s1");
      const viaOffLoop = await runCheapChecksOffLoop(db);
      const direct = runCheapChecksOnSqlite(db);
      expect(viaOffLoop.map((v) => v.id).sort()).toEqual(direct.map((v) => v.id).sort());
      expect(viaOffLoop.find((v) => v.id === "I1")).toBeDefined();
    } finally {
      db.close();
    }
  });
});

describe("runCheapChecksOffLoop lifecycle hardening", () => {
  it("rejects (never throws synchronously) when the direct path fails", async () => {
    const db = new Database(":memory:");
    try {
      // No schema: runCheapChecksOnSqlite throws synchronously.
      let syncThrew = false;
      let promise: Promise<unknown> | null = null;
      try {
        promise = runCheapChecksOffLoop(db);
      } catch {
        syncThrew = true;
      }
      expect(syncThrew).toBe(false);
      await expect(promise!).rejects.toThrow(/no such table/i);
    } finally {
      db.close();
    }
  });

  it("times out a wedged worker and stays usable afterwards", async () => {
    expect(INTEGRITY_WORKER_TIMEOUT_MS).toBe(30_000);
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      await expect(runCheapChecksOffLoop(storage.sessions.rawDb(), { timeoutMs: 1 })).rejects.toThrow(
        /timed out after 1ms/,
      );
      // Terminated cleanly: a normal call right after still resolves.
      await expect(runCheapChecksOffLoop(storage.sessions.rawDb())).resolves.toEqual([]);
    } finally {
      await storage.close();
    }
  });
});

describe("ScanScheduler integrity cadence and safety", () => {
  it("logs FAIL lines once per 24 h and stamps the marker only on success", async () => {
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      storage.sessions.insertSessionForTest(makeSession({ id: "s1" }));
      storage.sessions.rawDb()
        .prepare("INSERT INTO session_edges (from_session, to_session, kind) VALUES (?, ?, 'supersedes')")
        .run("s1", "s1");
      const lines: string[] = [];
      const scheduler = new ScanScheduler({
        store: storage.sessions,
        adapters: [],
        classifier: stubClassifier(),
        embedder: null,
        logger: (m) => lines.push(m),
      });
      await scheduler.tick();
      expect(lines.filter((l) => l.includes("[integrity] FAIL I1"))).toHaveLength(1);
      const firstRunCount = lines.filter((line) => line.startsWith("[integrity]")).length;
      // Second tick inside the window: runner must not fire again.
      await scheduler.tick();
      expect(lines.filter((line) => line.startsWith("[integrity]")).length).toBe(firstRunCount);
    } finally {
      await storage.close();
    }
  });

  it("leaves PG stores untouched (no runner call, no marker)", async () => {
    let calls = 0;
    const scheduler = new ScanScheduler({
      // PgSessionStore with a stub pool: only the instanceof branch matters.
      store: new PgSessionStore({} as never),
      adapters: [],
      classifier: stubClassifier(),
      embedder: null,
      logger: () => {},
      integrityRunner: async () => {
        calls += 1;
        return [];
      },
    });
    await scheduler.tick();
    expect(calls).toBe(0);
  });

  it("logs a check error and keeps the tick alive when the runner rejects", async () => {
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const lines: string[] = [];
      const scheduler = new ScanScheduler({
        store: storage.sessions,
        adapters: [],
        classifier: stubClassifier(),
        embedder: null,
        logger: (m) => lines.push(m),
        integrityRunner: async () => {
          throw new Error("worker blew up");
        },
      });
      const report = await scheduler.tick();
      expect(report.inserted).toBe(0);
      expect(lines.some((l) => l.includes("[integrity] check error") && l.includes("worker blew up"))).toBe(true);
    } finally {
      await storage.close();
    }
  });
});
