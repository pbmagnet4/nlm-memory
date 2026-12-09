/**
 * T3358 — recall and health reads off the event loop.
 *
 * The moved queries must run through the worker path on file-backed handles
 * and return the same results as the inline path (`:memory:`/anonymous keeps
 * the direct read). Each case below seeds known rows and asserts exact values
 * through the public method, which now goes through a one-shot read-only
 * worker when the handle is file-backed.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { keywordSearchOffLoop } from "../../../../src/core/storage/sqlite-fts-offloop.js";
import { queryDbReadonly } from "../../../../src/core/storage/sqlite-read-offloop.js";
import { SqliteReadPool } from "../../../../src/core/storage/sqlite-read-pool.js";
import { runOneShotWorker } from "../../../../src/core/storage/one-shot-worker.js";
import { HermesAgentAdapter } from "../../../../src/core/adapters/hermes-agent.js";
import { OpenCodeAdapter } from "../../../../src/core/adapters/opencode.js";
import { DEFAULT_TEAM_ID } from "../../../../src/core/tenancy/default-team.js";
import { makeFact } from "../../../fixtures/facts.js";
import { makeSession } from "../../../fixtures/sessions.js";

const MIGRATIONS = resolve(__dirname, "../../../../migrations");

describe("T3358 recall reads run through the worker path", () => {
  let dir: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "nlm-t3358-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "t.sqlite"), migrationsDir: MIGRATIONS });
    await storage.init();
    storage.sessions.insertSessionForTest(
      makeSession({ id: "s_pg", label: "pgvector migration plan", body: "postgres mirror" }),
    );
    storage.sessions.insertSessionForTest(
      makeSession({ id: "s_hono", label: "Hono router", body: "http framework setup" }),
    );
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("initializes and closes a file-backed pool without spawning workers", async () => {
    const query = vi.spyOn(SqliteReadPool.prototype, "query");
    const fresh = SqliteStorage.create({ dbPath: join(dir, "fresh.sqlite"), migrationsDir: MIGRATIONS });
    try {
      await fresh.init();
      expect(query).not.toHaveBeenCalled();
      await fresh.close();
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  it("leaves the pool unbooted until the first query", async () => {
    const pool = storage.sessions.readPool!;
    const query = vi.spyOn(pool, "query");
    await storage.init();
    expect(query).not.toHaveBeenCalled();
    const hits = await storage.sessions.keywordSearch(DEFAULT_TEAM_ID, "pgvector", 10);
    expect(query).toHaveBeenCalled();
    expect(hits.map((hit) => hit.sessionId)).toEqual(["s_pg"]);
    query.mockRestore();
  });

  it("recovers lazily when warm-up worker spawn fails", async () => {
    const pool = storage.sessions.readPool!;
    const spawn = vi.spyOn(pool as unknown as { spawn: () => never }, "spawn").mockImplementation(() => { throw new Error("spawn failed"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(storage.warmReadPool()).resolves.toBe("failed");
      expect(spawn).toHaveBeenCalledTimes(2);
      spawn.mockRestore();
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0])).toContain("spawn failed");
      const hits = await storage.sessions.keywordSearch(DEFAULT_TEAM_ID, "pgvector", 10);
      expect(hits.map((hit) => hit.sessionId)).toEqual(["s_pg"]);
    } finally {
      spawn.mockRestore();
      warn.mockRestore();
    }
  });

  it("bounds warm-up and reports a timeout", async () => {
    const warmup = vi.spyOn(storage.sessions.readPool!, "warmup").mockImplementation(() => new Promise(() => {}));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(storage.warmReadPool(10)).resolves.toBe("timeout");
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warmup.mockRestore();
      warn.mockRestore();
    }
  });

  it("keywordSearch returns the same ranking through the worker", async () => {
    const hits = await storage.sessions.keywordSearch(DEFAULT_TEAM_ID, "pgvector", 10);
    expect(hits[0]?.sessionId).toBe("s_pg");
    expect(hits[0]?.score).toBeGreaterThan(0);
    const bodyHits = await storage.sessions.keywordSearch(DEFAULT_TEAM_ID, "framework", 10);
    expect(bodyHits.map((h) => h.sessionId)).toContain("s_hono");
  });

  it("keywordSearchOffLoop falls back to inline on :memory: handles", async () => {
    const mem = new Database(":memory:");
    try {
      await expect(
        keywordSearchOffLoop(mem, DEFAULT_TEAM_ID, "pgvector", 10, undefined),
      ).resolves.toBeNull();
    } finally {
      mem.close();
    }
  });

  it("fact listForRecall/listBySessions return seeded rows through the worker", async () => {
    await storage.facts.insert(
      DEFAULT_TEAM_ID,
      makeFact({ id: "f_hono", subject: "web", predicate: "framework", value: "Hono", sourceSessionId: "s_hono" }),
    );
    await storage.facts.insert(
      DEFAULT_TEAM_ID,
      makeFact({ id: "f_pg", subject: "db", predicate: "extension", value: "pgvector runner", sourceSessionId: "s_pg" }),
    );
    const recalled = await storage.facts.listForRecall(DEFAULT_TEAM_ID, {
      query: "Hono",
      minConfidence: 0,
      limit: 50,
    });
    expect(recalled.map((f) => f.id)).toContain("f_hono");
    const bySessions = await storage.facts.listBySessions(DEFAULT_TEAM_ID, ["s_hono", "s_pg"]);
    expect(bySessions.map((f) => f.id).sort()).toEqual(["f_hono", "f_pg"]);
  });

  it("summarizeCurrentValues and corroborationCounts agree through the worker", async () => {
    await storage.facts.insert(
      DEFAULT_TEAM_ID,
      makeFact({ id: "f_a", subject: "web", predicate: "framework", value: "Hono", sourceSessionId: "s_hono" }),
    );
    await storage.facts.insert(
      DEFAULT_TEAM_ID,
      makeFact({ id: "f_b", subject: "web", predicate: "framework", value: "Hono", sourceSessionId: "s_pg" }),
    );
    const summary = await storage.facts.summarizeCurrentValues(DEFAULT_TEAM_ID, {
      subject: "web",
      predicate: "framework",
      minConfidence: 0,
    });
    expect(summary.distinctValueCount).toBe(1);
    expect(summary.sourceSessionCount).toBe(2);
    const counts = await storage.facts.corroborationCounts(DEFAULT_TEAM_ID, [
      { subject: "web", predicate: "framework", value: "Hono" },
    ]);
    expect([...counts.values()]).toEqual([2]);
  });

  it("queryDbReadonly matches the inline read on a file-backed handle", async () => {
    const db = storage.rawDb();
    const sql = "SELECT id FROM sessions WHERE id IN (?, ?) ORDER BY id ASC";
    const inline = db.prepare<unknown[], { id: string }>(sql).all("s_hono", "s_pg");
    const offLoop = await queryDbReadonly<{ id: string }>(db, sql, ["s_hono", "s_pg"], {
      label: "t3358 parity probe",
    });
    expect(offLoop).toEqual(inline);
  });

  it("checkpointOffLoop drains without throwing", async () => {
    const res = await storage.sessions.checkpointOffLoop();
    expect(res.busy).toBe(0);
    expect(res.log).toBeGreaterThanOrEqual(0);
    expect(res.checkpointed).toBeGreaterThanOrEqual(0);
  });

  it("runOneShotWorker rejects promptly on an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort(new Error("lane gone"));
    await expect(
      runOneShotWorker<{ rows: unknown[] } | { error: string }, unknown[]>(import.meta.url, {
        entryFile: "./sqlite-read-worker.js",
        workerData: { dbPath: join(dir, "t.sqlite"), sql: "SELECT 1", params: [] },
        label: "t3358 abort probe",
        timeoutMs: 30_000,
        signal: controller.signal,
        reply: (m) => {
          if ("error" in m) throw new Error(m.error);
          return m.rows;
        },
      }),
    ).rejects.toThrow("lane gone");
  });
});

describe("T3358 pooled reads match the inline read", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nlm-t3358-pool-"));
    dbPath = join(dir, "p.sqlite");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER); INSERT INTO t VALUES ('a', 1), ('b', 2);");
    db.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves the same rows as the inline read", async () => {
    const pool = new SqliteReadPool(dbPath);
    try {
      const rows = await pool.query<{ id: string; n: number }>("SELECT id, n FROM t ORDER BY id", [], {
        label: "t3358 pool parity",
      });
      expect(rows).toEqual([
        { id: "a", n: 1 },
        { id: "b", n: 2 },
      ]);
      expect(await pool.query("SELECT COUNT(*) AS c FROM t", [], { label: "t3358 pool count" })).toEqual([{ c: 2 }]);
    } finally {
      await pool.close();
    }
  });

  it("rejects on abort and stays usable afterwards", async () => {
    const pool = new SqliteReadPool(dbPath);
    try {
      const controller = new AbortController();
      controller.abort(new Error("lane gone"));
      await expect(
        pool.query("SELECT 1", [], { label: "t3358 pool abort", signal: controller.signal }),
      ).rejects.toThrow("lane gone");
      expect(await pool.query<{ one: number }>("SELECT 1 AS one", [], { label: "t3358 pool after abort" })).toEqual([
        { one: 1 },
      ]);
    } finally {
      await pool.close();
    }
  });

  it("rejects after close", async () => {
    const pool = new SqliteReadPool(dbPath);
    await pool.close();
    await expect(pool.query("SELECT 1", [], { label: "t3358 pool closed" })).rejects.toThrow("closed");
  });

  it("warmup boots every slot so the first query never pays startup", async () => {
    const pool = new SqliteReadPool(dbPath, 2);
    try {
      await pool.warmup();
      const t0 = performance.now();
      const [a, b] = await Promise.all([
        pool.query<{ one: number }>("SELECT 1 AS one", [], { label: "t3358 pool warm a" }),
        pool.query<{ one: number }>("SELECT 1 AS one", [], { label: "t3358 pool warm b" }),
      ]);
      expect([a, b]).toEqual([[{ one: 1 }], [{ one: 1 }]]);
      // Warm workers answer on a message round-trip, far below any lane budget.
      expect(performance.now() - t0).toBeLessThan(1500);
    } finally {
      await pool.close();
    }
  });
});

describe("T3358 adapter statMany matches stat", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nlm-t3358-adapter-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("hermes-agent statMany equals one stat per source", async () => {
    const dbPath = join(dir, "state.db");
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL); CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, timestamp REAL);",
    );
    db.exec("INSERT INTO sessions (id, started_at) VALUES ('a', 1000), ('b', 2000);");
    db.exec("INSERT INTO messages (session_id, timestamp) VALUES ('a', 1100), ('a', 1200), ('b', 2100);");
    db.close();
    const adapter = new HermesAgentAdapter({ dbPath });
    try {
      const sources = [`${dbPath}::a`, `${dbPath}::b`, `${dbPath}::gone`];
      const batched = await adapter.statMany!(sources);
      for (const s of sources) {
        expect(batched.get(s)).toEqual(adapter.stat(s));
      }
      expect(batched.get(sources[0]!)).toEqual({ mtimeMs: 1200_000, size: 2 });
    } finally {
      await adapter.close();
    }
  });

  it("hermes-agent statMany rejects whole-pass on a broken DB (no silent nulls)", async () => {
    // Hermes has no chunked fallback: one GROUP BY answers the whole pass, so
    // a corrupt (not-a-database) store rejects and the callers' whole-pass
    // paths (UNREADABLE / skip-all with a log line) apply unchanged. A merely
    // drifted store (valid SQLite, wrong shape) is covered by the next case.
    const dbPath = join(dir, "state.db");
    writeFileSync(dbPath, "this is not a database");
    const adapter = new HermesAgentAdapter({ dbPath });
    try {
      await expect(adapter.statMany!([`${dbPath}::a`])).rejects.toThrow();
    } finally {
      await adapter.close();
    }
  });

  it("hermes-agent statMany skips (nulls, no throw) on a drifted DB missing its tables", async () => {
    // Schema drift is not corruption: a valid SQLite file with the wrong
    // shape returns nulls (one warning per file identity) instead of
    // rejecting, so incremental scans skip silently with no batch failure.
    const dbPath = join(dir, "drifted.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE unrelated (id TEXT PRIMARY KEY);");
    db.close();
    const adapter = new HermesAgentAdapter({ dbPath });
    const key = `${dbPath}::a`;
    try {
      await expect(adapter.statMany!([key])).resolves.toEqual(new Map([[key, null]]));
    } finally {
      await adapter.close();
    }
  });

  it("opencode statMany equals one stat per source", async () => {
    const dbPath = join(dir, "opencode.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER);");
    db.exec("INSERT INTO session_v2 (id, time_updated) VALUES ('x', 111), ('y', 222);");
    db.close();
    const adapter = new OpenCodeAdapter({ dbPath });
    try {
      const sources = [`${dbPath}::x`, `${dbPath}::y`, `${dbPath}::gone`];
      const batched = await adapter.statMany!(sources);
      for (const s of sources) {
        expect(batched.get(s)).toEqual(adapter.stat(s));
      }
      expect(batched.get(sources[0]!)).toEqual({ mtimeMs: 111, size: 111 });
    } finally {
      await adapter.close();
    }
  });
});
