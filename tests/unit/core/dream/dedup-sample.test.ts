/**
 * T1770 — dedup sampler off the main JS loop.
 *
 * Focused on the narrow change: the dream dedup pass's sample query now runs
 * in a one-shot worker over a separate read-only connection when the database
 * is file-backed. Nothing here re-tests the scoring core or the apply path —
 * tests/integration/dream-dedup.test.ts owns those.
 *
 *  - a file-backed sample comes back identical to the direct sampler, for the
 *    requested tenant only (tenant clause + active-fact filter intact);
 *  - `:memory:` keeps the direct path (a second connection cannot see it);
 *  - worker failures reject rather than resolving to an empty sample, so a
 *    failed run is never recorded as a success;
 *  - the deadline bounds a wedged worker and the reader recovers;
 *  - the registered pass surfaces the failure to the scheduler (no last-run
 *    stamp) and a healthy run still writes nothing in dry-run mode.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { DEFAULT_TEAM_ID } from "../../../../src/core/tenancy/default-team.js";
import {
  DEDUP_SAMPLE_WORKER_TIMEOUT_MS,
  registerDedupPass,
  sampleActiveFactsOffLoop,
  sampleActiveFactsSqlite,
  type DedupFact,
  type DedupPassSpec,
} from "../../../../src/core/dream/dedup-pass.js";
import { getDreamSettings, lastRuns, reseedDreamSettings, resetLastRuns, updateDreamSettings } from "../../../../src/core/dream/settings.js";
import { runOneShotWorker } from "../../../../src/core/storage/one-shot-worker.js";
import type { FactStore } from "../../../../src/ports/fact-store.js";
import type { Fact } from "../../../../src/shared/types.js";
import { makeFact } from "../../../fixtures/facts.js";
import { makeSession } from "../../../fixtures/sessions.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");
const OTHER_TENANT = "other-team";
const SESSION_ID = "cc_sample_src";
const CORROBORATING_SESSION_ID = "cc_sample_src_2";

function sampleFact(overrides: Partial<Fact> = {}): Fact {
  return makeFact({
    id: `f_${Math.random().toString(36).slice(2, 10)}`,
    kind: "attribute",
    subject: "whtnxt-api",
    predicate: "framework",
    value: "Fastify web framework",
    sourceSessionId: SESSION_ID,
    createdAt: "2026-05-10T00:00:00Z",
    ...overrides,
  });
}

function ids(facts: ReadonlyArray<DedupFact>): string[] {
  return facts.map((f) => f.id).sort();
}

/** Corpus for the tenant clauses: three active facts (one superseded, one
 *  retired) plus a duplicate triple for corroboration on the default tenant,
 *  and two facts on a second tenant the sampler must never hand over. */
async function insertCorpus(store: SqliteStorage): Promise<void> {
  store.sessions.insertSessionForTest(makeSession({ id: SESSION_ID }));
  store.sessions.insertSessionForTest(makeSession({ id: CORROBORATING_SESSION_ID }));
  await store.facts.insertMany(DEFAULT_TEAM_ID, [
    sampleFact({ id: "t_win", value: "Fastify web framework", createdAt: "2026-05-12T00:00:00Z" }),
    sampleFact({ id: "t_dup", value: "Fastify web framework", sourceSessionId: CORROBORATING_SESSION_ID, createdAt: "2026-05-11T00:00:00Z" }),
    sampleFact({ id: "t_other", predicate: "language", value: "TypeScript" }),
    sampleFact({ id: "t_lost", predicate: "hosting", value: "the northern region" }),
    sampleFact({ id: "t_gone", predicate: "region", value: "the southern region" }),
  ]);
  await store.facts.insertMany(OTHER_TENANT, [
    sampleFact({ id: "x_1", predicate: "language", value: "Go" }),
    sampleFact({ id: "x_2", predicate: "database", value: "Postgres" }),
  ]);
  const db = store.sessions.rawDb();
  db.prepare("UPDATE facts SET superseded_by = ? WHERE id = ?").run("t_win", "t_lost");
  db.prepare("UPDATE facts SET retired_at = ? WHERE id = ?").run("2026-05-20T00:00:00Z", "t_gone");
}

describe("sampleActiveFactsOffLoop", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-dedup-sample-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reads the same active slice off-loop as the direct sampler, tenant-filtered", async () => {
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      await insertCorpus(storage);
      const db = storage.sessions.rawDb();

      const viaWorker = await sampleActiveFactsOffLoop(db, DEFAULT_TEAM_ID, 100);
      const direct = sampleActiveFactsSqlite(db, DEFAULT_TEAM_ID, 100);

      // The worker runs the pass's own query, so the structural rows match —
      // corroboration (two sessions would raise this above 1; one shared
      // source session keeps both on 1) and property context included.
      expect(ids(viaWorker)).toEqual(ids(direct));
      expect(ids(viaWorker)).toEqual(["t_dup", "t_other", "t_win"]);
      expect(viaWorker.find((f) => f.id === "t_win")).toMatchObject({
        subject: "whtnxt-api",
        predicate: "framework",
        value: "Fastify web framework",
        corroborationCount: 2,
      });
      // The other tenant's rows, the superseded one and the retired one are
      // all out of the slice on the worker path exactly as on the direct one.
      expect(JSON.stringify(viaWorker)).not.toMatch(/x_1|x_2|t_lost|t_gone/);

      // Same on the second tenant, and `limit` still caps the random draw.
      expect(ids(await sampleActiveFactsOffLoop(db, OTHER_TENANT, 100))).toEqual(["x_1", "x_2"]);
      expect(await sampleActiveFactsOffLoop(db, DEFAULT_TEAM_ID, 2)).toHaveLength(2);
    } finally {
      await storage.close();
    }
    // Three sequential worker spawns, each compiling the worker under tsx: under
    // gate load that passed 15s and failed four lands (12-08..12-09). Same budget
    // as the other worker-spawning tests (scan-read-pool, wal-predrain).
  }, 60_000);

  it("falls back to the direct path for :memory: databases", async () => {
    const db = new Database(":memory:");
    try {
      const rows = [
        { id: "m_1", subject: "s", predicate: "p", value: "v one", created_at: "2026-05-01T00:00:00Z", property_slug: null, superseded_by: null, retired_at: null, tenant_id: DEFAULT_TEAM_ID, source_session_id: "x" },
        { id: "m_2", subject: "s", predicate: "p", value: "v two", created_at: "2026-05-02T00:00:00Z", property_slug: null, superseded_by: "m_1", retired_at: null, tenant_id: DEFAULT_TEAM_ID, source_session_id: "x" },
      ];
      db.prepare(
        `CREATE TABLE facts (id TEXT PRIMARY KEY, subject TEXT, predicate TEXT, value TEXT, created_at TEXT,
          property_slug TEXT, superseded_by TEXT, retired_at TEXT, tenant_id TEXT, source_session_id TEXT)`,
      ).run();
      // No migrations here: the point is that the direct path answers on a
      // handle a second connection could never open.
      const ins = db.prepare(
        `INSERT INTO facts (id, subject, predicate, value, created_at, property_slug, superseded_by, retired_at, tenant_id, source_session_id)
         VALUES (@id, @subject, @predicate, @value, @created_at, @property_slug, @superseded_by, @retired_at, @tenant_id, @source_session_id)`,
      );
      for (const r of rows) ins.run(r);
      const viaOffLoop = await sampleActiveFactsOffLoop(db, DEFAULT_TEAM_ID, 10);
      expect(viaOffLoop.map((f) => f.id)).toEqual(["m_1"]);
      expect(viaOffLoop[0]!.corroborationCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it("rejects with the SQLite error instead of resolving to an empty sample", async () => {
    const dbPath = join(tmp, "empty.sqlite");
    const seed = new Database(dbPath);
    seed.prepare("CREATE TABLE unrelated (id TEXT)").run();
    seed.close();
    const db = new Database(dbPath);
    try {
      await expect(sampleActiveFactsOffLoop(db, DEFAULT_TEAM_ID, 10)).rejects.toThrow(/no such table/i);
    } finally {
      db.close();
    }
  });

  it("bounds a wedged worker and stays usable afterwards", async () => {
    expect(DEDUP_SAMPLE_WORKER_TIMEOUT_MS).toBe(30_000);
    // Deterministic deadline coverage through the shared one-shot runner:
    // the fixture never replies, so the timeout is the only settlement —
    // no native boot or SQLite close in the path. (The previous 1 ms
    // boot-kill stress was load-sensitive and coincided with the gate's
    // forks-worker teardown failure, so it is not kept as the regression
    // shape.)
    await expect(
      runOneShotWorker<never, never>(import.meta.url, {
        entryFile: "./never-replies-worker.js",
        workerData: {},
        label: "deadline fixture worker",
        timeoutMs: 300,
        reply: () => {
          throw new Error("fixture must never reply");
        },
      }),
    ).rejects.toThrow(/deadline fixture worker timed out after 300ms/);
    // A subsequent real read resolves.
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      await insertCorpus(storage);
      const db = storage.sessions.rawDb();
      expect(ids(await sampleActiveFactsOffLoop(db, DEFAULT_TEAM_ID, 100))).toEqual(["t_dup", "t_other", "t_win"]);
    } finally {
      await storage.close();
    }
  });
});

describe("dedup pass registration over the off-loop sampler", () => {
  let tmp: string;
  let settingsBefore: ReturnType<typeof getDreamSettings>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-dedup-register-"));
    settingsBefore = getDreamSettings();
    reseedDreamSettings({});
    resetLastRuns();
  });
  afterEach(() => {
    updateDreamSettings(settingsBefore);
    resetLastRuns();
    rmSync(tmp, { recursive: true, force: true });
  });

  function host(): { passes: DedupPassSpec[]; registerDreamPass(p: DedupPassSpec): void } {
    const passes: DedupPassSpec[] = [];
    return { passes, registerDreamPass: (p: DedupPassSpec) => passes.push(p) };
  }

  it("stamps no run when the worker sample fails, so the scheduler retries", async () => {
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      await insertCorpus(storage);
      updateDreamSettings({ dedup: { enabled: true } });
      // The pass's read connection is a separate handle, so dropping the
      // table after registration is seen by the worker, not by the store.
      storage.sessions.rawDb().prepare("DROP TABLE facts").run();
      const { passes, registerDreamPass } = host();
      registerDedupPass({ host: { registerDreamPass }, sqliteDb: storage.sessions.rawDb(), factStore: {} as FactStore });
      await expect(passes[0]!.run()).rejects.toThrow(/no such table/i);
      expect(lastRuns().dedup).toBeNull();
    } finally {
      await storage.close();
    }
  });

  it("samples through the real worker and still writes nothing in dry-run", async () => {
    const storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      await insertCorpus(storage);
      updateDreamSettings({ dedup: { enabled: true } });
      const lines: string[] = [];
      const { passes, registerDreamPass } = host();
      registerDedupPass({
        host: { registerDreamPass },
        sqliteDb: storage.sessions.rawDb(),
        factStore: storage.facts,
        logger: (m) => lines.push(m),
      });
      await passes[0]!.run();
      const run = lastRuns().dedup;
      expect(run).not.toBeNull();
      expect(run!.summary).toMatchObject({ mode: "dry-run", sampled: 3 });
      expect(lines.some((l) => l.includes("[dream] dedup pass (dry-run)") && l.includes("sampled=3"))).toBe(true);
      expect(storage.sessions.rawDb().prepare("SELECT superseded_by FROM facts WHERE id = 't_dup'").get()).toEqual({ superseded_by: null });
    } finally {
      await storage.close();
    }
  });
});
