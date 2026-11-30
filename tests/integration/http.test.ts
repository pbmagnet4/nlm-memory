/**
 * HTTP adapter integration. Exercises the AppInstance app via app.request() against
 * a real SqliteSessionStore + RecallService. No network, no port binding.
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { resetForTests, setCorpusSnapshot } from "../../src/core/health/corpus-state.js";
import { RecallService } from "../../src/core/recall/recall-service.js";
import { FactRecallService } from "../../src/core/recall-facts/fact-recall-service.js";
import type { SqliteFactStore } from "../../src/core/storage/sqlite-fact-store.js";
import type { SqliteSessionStore } from "../../src/core/storage/sqlite-session-store.js";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import { createApp } from "../../src/http/app.js";
import { ClassifierBox } from "../../src/llm/classifier-box.js";
import { resolveClassifierTuning } from "../../src/core/classifier/tuning.js";
type AppInstance = ReturnType<typeof createApp>;
import type { Session } from "../../src/shared/types.js";
import type { JobSnapshot } from "../../src/core/jobs/job-supervisor.js";
import { makeFact } from "../fixtures/facts.js";
import { makeSession } from "../fixtures/sessions.js";
import { FixedEmbedder, StubClassifier, StubEmbedder } from "../fixtures/llm-stubs.js";
import { DEFAULT_TEAM_ID } from "../../src/core/tenancy/default-team.js";
import { hashTeamToken } from "../../src/core/tenancy/team-auth.js";
import { makeOwnerOnlyBackupScratchDir } from "../../src/core/storage/db-restore.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../migrations");

async function waitForLines(path: string, minLines: number, maxMs = 2000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(path, "utf8");
      if (content.split("\n").filter((l) => l.trim()).length >= minLines) return;
    } catch { /* file not yet created */ }
    await new Promise((r) => setTimeout(r, 20));
  }
}

function unit(values: number[]): Float32Array {
  const padded = new Float32Array(768);
  values.forEach((v, i) => {
    padded[i] = v;
  });
  let sum = 0;
  for (const v of padded) sum += v * v;
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < padded.length; i++) padded[i] = (padded[i] ?? 0) / norm;
  return padded;
}

const seed: ReadonlyArray<{ session: Session; embedding: Float32Array }> = [
  {
    session: makeSession({
      id: "sess_a",
      label: "AppInstance router setup",
      summary: "Wired AppInstance routes to RecallService",
      entities: ["NLM"],
      decisions: ["chose AppInstance"],
    }),
    embedding: unit([1, 0, 0]),
  },
  {
    session: makeSession({
      id: "sess_b",
      label: "pgvector migration plan",
      entities: ["NLM", "Postgres"],
      open: ["cutover timing"],
    }),
    embedding: unit([0, 1, 0]),
  },
];

describe("HTTP adapter", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let store: SqliteSessionStore;
  let app: AppInstance;
  let queryLogPath: string;
  let updateCheckCachePath: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-http-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    store = storage.sessions;
    for (const { session, embedding } of seed) {
      store.insertSessionForTest(session);
      store.insertEmbeddingForTest(session.id, embedding);
    }
    const recall = new RecallService({
      store,
      llm: new FixedEmbedder(unit([0, 1, 0])),
    });
    queryLogPath = join(tmp, "query_log.jsonl");
    // Redirected into the per-test tmpdir so /api/health's update field never
    // touches the host's real ~/.nlm/update-check.json or the npm registry.
    updateCheckCachePath = join(tmp, "update-check-cache.json");
    app = createApp({
      recall,
      store,
      liveStore: store,
      queryLogPath,
      updateCheckDeps: { cachePath: updateCheckCachePath },
    });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("GET /api/health returns ok with warmup readiness fields", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; warmup: { fts5: boolean; textEmbedder: boolean; ready: boolean } };
    expect(body.status).toBe("ok");
    expect(typeof body.warmup.fts5).toBe("boolean");
    expect(typeof body.warmup.textEmbedder).toBe("boolean");
    expect(typeof body.warmup.ready).toBe("boolean");
  });

  it("GET /api/health includes version matching package.json", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: string };
    expect(body.version).toBe(pkg.version);
  });

  describe("corpus field in /api/health", () => {
    afterEach(() => resetForTests());

    it("corpus is null before any snapshot is set", async () => {
      resetForTests();
      const res = await app.request("/api/health");
      const body = (await res.json()) as { corpus: unknown };
      expect(body.corpus).toBeNull();
    });

    it("corpus reflects the snapshot when set", async () => {
      setCorpusSnapshot({
        state: "warn",
        dbBytes: 1_200_000_000,
        sessions: 100,
        bodyBytes: 50_000_000,
        cappedBodies: 3,
        entities: 500,
        hapaxEntities: 280,
        factsActive: 40,
        factsSuperseded: 5,
        factsRetired: 2,
        markers: 120,
        exemplars: 10,
        lastComputedAt: "2026-07-03T00:00:00.000Z",
      });
      const res = await app.request("/api/health");
      const body = (await res.json()) as { corpus: { state: string; dbBytes: number; sessions: number; entities: number; lastComputedAt: string } };
      expect(body.corpus).not.toBeNull();
      expect(body.corpus.state).toBe("warn");
      expect(body.corpus.dbBytes).toBe(1_200_000_000);
      expect(body.corpus.sessions).toBe(100);
      expect(body.corpus.entities).toBe(500);
      expect(body.corpus.lastComputedAt).toBe("2026-07-03T00:00:00.000Z");
    });
  });

  describe("job field in /api/health", () => {
    function appWithJobSupervisor(snapshot: JobSnapshot): AppInstance {
      return createApp({
        recall: { search: async () => ({ query: "", mode: "keyword", limit: 0, total: 0, results: [] }) },
        store: {},
        jobSupervisor: { start: () => {}, stop: () => {}, snapshot: () => snapshot },
      } as never);
    }

    it("is null when no job supervisor is wired", async () => {
      const res = await app.request("/api/health");
      const body = (await res.json()) as { job: JobSnapshot | null };
      expect(body.job).toBeNull();
    });

    it("is null when the job supervisor is wired but idle (never started)", async () => {
      const idleApp = appWithJobSupervisor({
        name: "reprocess",
        state: "idle",
        processed: 0,
        total: 0,
        startedAt: null,
        lastAdvanceAt: null,
        restarts: 0,
        restartsTotal: 0,
      });
      const res = await idleApp.request("/api/health");
      const body = (await res.json()) as { job: JobSnapshot | null };
      expect(body.job).toBeNull();
    });

    it("reflects a running snapshot", async () => {
      const runningSnap: JobSnapshot = {
        name: "reprocess",
        state: "running",
        processed: 4,
        total: 20,
        startedAt: "2026-08-03T00:00:00.000Z",
        lastAdvanceAt: "2026-08-03T00:00:10.000Z",
        restarts: 1,
        restartsTotal: 1,
      };
      const runningApp = appWithJobSupervisor(runningSnap);
      const res = await runningApp.request("/api/health");
      const body = (await res.json()) as { job: JobSnapshot | null };
      expect(body.job).toEqual(runningSnap);
    });
  });

  describe("update field in /api/health", () => {
    afterEach(() => {
      delete process.env["NLM_DISABLE_UPDATE_CHECK"];
    });

    it("reports latest: null, behind: false when no update-check cache exists yet", async () => {
      const res = await app.request("/api/health");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        update: { current: string; latest: string | null; behind: boolean };
      };
      expect(body.update.current).toBe(pkg.version);
      expect(body.update.latest).toBeNull();
      expect(body.update.behind).toBe(false);
    });

    it("reflects a cached newer version as behind: true", async () => {
      writeFileSync(
        updateCheckCachePath,
        JSON.stringify({
          current: pkg.version,
          latest: "999.0.0",
          checkedAt: new Date().toISOString(),
        }),
      );
      const res = await app.request("/api/health");
      const body = (await res.json()) as {
        update: { current: string; latest: string | null; behind: boolean };
      };
      expect(body.update.latest).toBe("999.0.0");
      expect(body.update.behind).toBe(true);
    });

    it("reports behind: false with latest populated when the fresh cache matches current", async () => {
      writeFileSync(
        updateCheckCachePath,
        JSON.stringify({
          current: pkg.version,
          latest: pkg.version,
          checkedAt: new Date().toISOString(),
        }),
      );
      const res = await app.request("/api/health");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        update: { current: string; latest: string | null; behind: boolean };
      };
      expect(body.update).toEqual({
        current: pkg.version,
        latest: pkg.version,
        behind: false,
      });
    });

    it("never blocks or fails health when the update-check is opted out (npm unreachable equivalent)", async () => {
      process.env["NLM_DISABLE_UPDATE_CHECK"] = "1";
      const res = await app.request("/api/health");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        update: { current: string; latest: string | null; behind: boolean };
      };
      expect(body.status).toBe("ok");
      expect(body.update.latest).toBeNull();
      expect(body.update.behind).toBe(false);
    });
  });

  it("GET /api/recall?q=pgvector returns the matching session", async () => {
    const res = await app.request("/api/recall?q=pgvector&mode=keyword");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: number; results: { id: string }[] };
    expect(body.total).toBe(1);
    expect(body.results[0]?.id).toBe("sess_b");
  });

  it("GET /api/recall rejects invalid mode", async () => {
    const res = await app.request("/api/recall?q=x&mode=banana");
    expect(res.status).toBe(400);
  });

  it("GET /api/recall rejects out-of-range limit", async () => {
    const res = await app.request("/api/recall?q=x&limit=9999");
    expect(res.status).toBe(400);
  });

  it("GET /api/recall threads entity filter through to RecallService", async () => {
    const res = await app.request("/api/recall?q=hono&entity=NLM&mode=keyword");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      entity: string | null;
      results: { entities: string[] }[];
    };
    expect(body.entity).toBe("NLM");
    expect(body.results.every((r) => r.entities.includes("NLM"))).toBe(true);
  });

  it("GET /api/recall with x-recall-source: hook forces rewrite off (hot-path protection)", async () => {
    // Even if the caller passes ?rewrite=true, the hook source header
    // must force rewrite=false. The stub LLM here throws on rewrite, so a
    // forwarded rewrite would surface as an error. Success indicates the
    // server-side override fired.
    const res = await app.request("/api/recall?q=anything&mode=keyword&rewrite=true", {
      headers: { "x-recall-source": "hook" },
    });
    expect(res.status).toBe(200);
  });

  describe("include_superseded (#303)", () => {
    // sess_b is "pgvector migration plan"; sess_a is "AppInstance router setup".
    // Supersede sess_b by sess_a so a pgvector query has a superseded best hit.
    beforeEach(async () => {
      await store.markSuperseded("team_local", "sess_b", "sess_a");
    });

    it("default (no param) excludes superseded — hook-path strict exclusion preserved", async () => {
      const res = await app.request("/api/recall?q=pgvector&mode=keyword");
      const body = (await res.json()) as { results: { id: string }[] };
      expect(body.results.map((r) => r.id)).not.toContain("sess_b");
    });

    it("hook-shaped call (x-recall-source: hook, no include_superseded) excludes superseded", async () => {
      const res = await app.request("/api/recall?q=pgvector&mode=keyword", {
        headers: { "x-recall-source": "hook" },
      });
      const body = (await res.json()) as { results: { id: string }[] };
      expect(body.results.map((r) => r.id)).not.toContain("sess_b");
    });

    it("include_superseded=true surfaces the superseded hit with status + superseded_by", async () => {
      const res = await app.request("/api/recall?q=pgvector&mode=keyword&include_superseded=true");
      const body = (await res.json()) as {
        results: { id: string; status: string; supersededBy: string | null }[];
      };
      const hit = body.results.find((r) => r.id === "sess_b");
      expect(hit).toBeDefined();
      expect(hit!.status).toBe("superseded");
      expect(hit!.supersededBy).toBe("sess_a");
    });
  });

  it("GET /api/recall semantic mode goes through the embedder + vec0", async () => {
    const res = await app.request("/api/recall?q=anything&mode=semantic&limit=2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { id: string; matchScore: number }[] };
    expect(body.results[0]?.id).toBe("sess_b"); // embedder aligned with [0,1,0]
    expect(body.results[0]?.matchScore).toBeCloseTo(1, 4);
  });

  it("GET /api/update-status returns a structured status payload", async () => {
    // Force opt-out so the endpoint doesn't hit the real npm registry from CI.
    process.env["NLM_DISABLE_UPDATE_CHECK"] = "1";
    try {
      const res = await app.request("/api/update-status");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        current: string;
        latest: string | null;
        behind: boolean;
        disabled?: string;
      };
      expect(typeof body.current).toBe("string");
      expect(body.behind).toBe(false);
      expect(body.disabled).toBe("user-opt-out");
    } finally {
      delete process.env["NLM_DISABLE_UPDATE_CHECK"];
    }
  });

  it("GET /api/session/:id returns the full session", async () => {
    const res = await app.request("/api/session/sess_a");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; entities: string[] };
    expect(body.id).toBe("sess_a");
    expect(body.entities).toContain("NLM");
  });

  it("GET /api/session/:id 404s on unknown id", async () => {
    const res = await app.request("/api/session/does_not_exist");
    expect(res.status).toBe(404);
  });

  describe("POST /api/session/:id/supersede", () => {
    beforeEach(() => {
      process.env["NLM_SUPERSEDENCE_LOG"] = join(tmp, "supersedence-log.jsonl");
    });
    afterEach(() => {
      delete process.env["NLM_SUPERSEDENCE_LOG"];
    });

    it("marks the predecessor and links to the successor", async () => {
      const res = await app.request("/api/session/sess_a/supersede", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ successor_id: "sess_b", reason: "newer plan" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { marked: boolean; predecessor_id: string };
      expect(body.marked).toBe(true);
      expect(body.predecessor_id).toBe("sess_a");

      const after = await app.request("/api/session/sess_a");
      const ses = (await after.json()) as { status: string; supersededBy: string | null };
      expect(ses.status).toBe("superseded");
      expect(ses.supersededBy).toBe("sess_b");
    });

    it("400s when successor_id is missing", async () => {
      const res = await app.request("/api/session/sess_a/supersede", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("successor_id");
    });

    it("400s when request body is not JSON", async () => {
      const res = await app.request("/api/session/sess_a/supersede", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "not json",
      });
      expect(res.status).toBe(400);
    });

    it("400s when the predecessor is unknown", async () => {
      const res = await app.request("/api/session/ghost/supersede", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ successor_id: "sess_b" }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("predecessor");
    });

    it("400s when predecessor equals successor", async () => {
      const res = await app.request("/api/session/sess_a/supersede", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ successor_id: "sess_a" }),
      });
      expect(res.status).toBe(400);
    });

    it("is idempotent — re-POST on the same pair stays clean", async () => {
      await app.request("/api/session/sess_a/supersede", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ successor_id: "sess_b" }),
      });
      const res = await app.request("/api/session/sess_a/supersede", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ successor_id: "sess_b" }),
      });
      expect(res.status).toBe(200);
      // sess_b should still report only one supersedes link
      const after = await app.request("/api/session/sess_b");
      const ses = (await after.json()) as { supersedes: string[] };
      expect(ses.supersedes).toEqual(["sess_a"]);
    });
  });

  it("GET /api/recall/stats returns zero-totals when log is absent", async () => {
    const res = await app.request("/api/recall/stats?days=14");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      days: number;
      total: number;
      log_present: boolean;
    };
    expect(body.days).toBe(14);
    expect(body.total).toBe(0);
    expect(body.log_present).toBe(false);
  });

  it("GET /api/recall writes a query-log entry; /api/recall/stats aggregates it", async () => {
    // Drive two recall calls
    await app.request("/api/recall?q=pgvector&mode=keyword", {
      headers: { "x-recall-source": "test-source" },
    });
    await app.request("/api/recall?q=hono&mode=keyword");
    await waitForLines(queryLogPath, 2);

    const res = await app.request("/api/recall/stats?days=7");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      total: number;
      with_results: number;
      hit_rate: number;
      by_source: Record<string, number>;
      log_present: boolean;
    };
    expect(body.log_present).toBe(true);
    expect(body.total).toBe(2);
    expect(body.with_results).toBeGreaterThanOrEqual(1);
    expect(body.by_source["test-source"]).toBe(1);
    expect(body.by_source["http"]).toBe(1);
  });

  it("GET /api/live/recent-writes returns persisted sessions ordered by recency", async () => {
    const res = await app.request("/api/live/recent-writes?limit=10");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { writes: { id: string; label: string }[] };
    expect(body.writes.length).toBeGreaterThanOrEqual(2);
    expect(body.writes.map((w) => w.id)).toEqual(
      expect.arrayContaining(["sess_a", "sess_b"]),
    );
  });

  it("GET /api/live/recent-markers returns decision + open markers", async () => {
    const res = await app.request("/api/live/recent-markers?limit=10");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      markers: { kind: string; text: string; sessionId: string }[];
    };
    expect(body.markers.length).toBeGreaterThanOrEqual(2);
    expect(body.markers.some((m) => m.kind === "decision")).toBe(true);
    expect(body.markers.some((m) => m.kind === "open")).toBe(true);
  });

  it("GET /api/live/recent-writes awaits an async liveStore (pg-shaped) instead of serializing an unresolved Promise", async () => {
    // Regression for C2's carried fix: PgSessionStore.recentWrites/
    // recentMarkers are async, but the route handlers used to call them
    // without await — under pg that returns a Promise, which AppInstance's c.json
    // serializes as `{}`, silently losing every write/marker. This fake
    // reproduces the pg-shaped (async) return without needing a real pg
    // connection.
    const fakeAsyncLiveStore = {
      recentWrites: async (_tenantId: string, _limit: number) => [
        { id: "sess_async", label: "async write", runtime: "claude-code", startedAt: "2026-07-22T00:00:00Z" },
      ],
      recentMarkers: async (_tenantId: string, _limit: number) => [
        { kind: "decision", text: "async marker", sessionId: "sess_async" },
      ],
    } as unknown as SqliteSessionStore;
    const recallForAsyncApp = new RecallService({ store, llm: new FixedEmbedder(unit([0, 1, 0])) });
    const asyncApp = createApp({ recall: recallForAsyncApp, store, liveStore: fakeAsyncLiveStore });

    const writesRes = await asyncApp.request("/api/live/recent-writes?limit=10");
    expect(writesRes.status).toBe(200);
    const writesBody = (await writesRes.json()) as { writes: { id: string }[] };
    expect(writesBody.writes).toHaveLength(1);
    expect(writesBody.writes[0]?.id).toBe("sess_async");

    const markersRes = await asyncApp.request("/api/live/recent-markers?limit=10");
    expect(markersRes.status).toBe(200);
    const markersBody = (await markersRes.json()) as { markers: { kind: string }[] };
    expect(markersBody.markers).toHaveLength(1);
    expect(markersBody.markers[0]?.kind).toBe("decision");
  });

  it("GET /api/recall/recent returns tailed log entries", async () => {
    await app.request("/api/recall?q=pgvector&mode=keyword");
    await waitForLines(queryLogPath, 1);
    const res = await app.request("/api/recall/recent?limit=5");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: { source: string; query: string }[] };
    expect(body.entries.length).toBeGreaterThanOrEqual(1);
    expect(body.entries[0]?.query).toBe("pgvector");
  });
});

const listScratchFiles = (dir: string): string[] =>
  readdirSync(dir).filter((f) => f.startsWith(".backup-"));

async function waitForScratchCleanup(dir: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (listScratchFiles(dir).length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("HTTP adapter — data management", () => {
  let tmp: string;
  let dbPath: string;
  let storage: SqliteStorage;
  let store: SqliteSessionStore;
  let app: AppInstance;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-http-data-"));
    dbPath = join(tmp, "canonical.sqlite");
    storage = SqliteStorage.create({ dbPath, migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    store = storage.sessions;
    for (const { session, embedding } of seed) {
      store.insertSessionForTest(session);
      store.insertEmbeddingForTest(session.id, embedding);
    }
    const recall = new RecallService({ store, llm: new FixedEmbedder(unit([0, 1, 0])) });
    app = createApp({ recall, store, liveStore: store, dbPath });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("GET /api/data/stats reports table counts, runtimes, and schema version", async () => {
    const res = await app.request("/api/data/stats");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      dbPath: string;
      dbBytes: number;
      schemaVersion: number;
      tables: { name: string; rows: number }[];
      runtimes: { runtime: string; n: number }[];
    };
    expect(body.dbPath).toBe(dbPath);
    expect(body.dbBytes).toBeGreaterThan(0);
    expect(body.schemaVersion).toBeGreaterThanOrEqual(0);
    expect(body.tables.find((t) => t.name === "sessions")?.rows).toBe(2);
    expect(body.runtimes.reduce((sum, r) => sum + r.n, 0)).toBe(2);
  });

  it("GET /api/data/stats 503s without dbPath", async () => {
    const recall = new RecallService({ store, llm: new FixedEmbedder(unit([0, 1, 0])) });
    const noPath = createApp({ recall, store, liveStore: store });
    const res = await noPath.request("/api/data/stats");
    expect(res.status).toBe(503);
  });

  it("GET /api/data/backup streams a restorable SQLite snapshot", async () => {
    const res = await app.request("/api/data/backup");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/nlm-memory-backup-.*\.sqlite/);
    const bytes = Buffer.from(await res.arrayBuffer());
    // SQLite files start with the "SQLite format 3\0" magic header.
    expect(bytes.subarray(0, 15).toString("latin1")).toBe("SQLite format 3");
    expect(bytes.length).toBeGreaterThan(0);
  });

  it("GET /api/data/backup serves the full file with bounded streaming headers", async () => {
    const res = await app.request("/api/data/backup");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-sqlite3");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 15).toString("latin1")).toBe("SQLite format 3");
    expect(res.headers.get("content-length")).toBe(String(bytes.length));
  });

  it("GET /api/data/backup leaves no scratch file behind after a full download", async () => {
    const res = await app.request("/api/data/backup");
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).length).toBeGreaterThan(0);
    await waitForScratchCleanup(tmp);
    expect(listScratchFiles(tmp)).toEqual([]);
  });

  it("GET /api/data/backup removes its scratch file when the client cancels mid-stream", async () => {
    const res = await app.request("/api/data/backup");
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect((first.value as Uint8Array).length).toBeGreaterThan(0);
    await reader.cancel();
    await waitForScratchCleanup(tmp);
    expect(listScratchFiles(tmp)).toEqual([]);
  });

  it("an already-aborted request cleans up and keeps the JSON error contract", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const res = await app.request("/api/data/backup", { signal: ctl.signal });
    expect(res.status).toBe(500);
    expect((await res.json()) as { error: string }).toMatchObject({
      error: expect.stringContaining("disconnected"),
    });
    await waitForScratchCleanup(tmp);
    expect(listScratchFiles(tmp)).toEqual([]);
  });

  it("makeOwnerOnlyBackupScratchDir is unique per call and owner-only", () => {
    const a = makeOwnerOnlyBackupScratchDir(dbPath);
    const b = makeOwnerOnlyBackupScratchDir(dbPath);
    try {
      expect(a).not.toBe(b);
      expect(statSync(a).mode & 0o777).toBe(0o700);
      expect(statSync(b).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("network disconnect aborts the download and removes the scratch dir", async () => {
    // Bloat the store so the download cannot finish before we kill it:
    // with the body held unread, backpressure stalls the server mid-stream
    // and the scratch dir stays observable while the download is in flight.
    store.insertSessionForTest(makeSession({ id: "sess_big", summary: "y".repeat(10 * 1024 * 1024) }));
    const { serve } = await import("@hono/node-server");
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const ctl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/api/data/backup`, { signal: ctl.signal });
      expect(res.status).toBe(200);
      expect(listScratchFiles(tmp).length).toBe(1);
      // A real socket teardown (not app.request cancellation) must tear the
      // file stream down and remove the scratch dir.
      ctl.abort();
      await res.body?.cancel().catch(() => undefined);
      await waitForScratchCleanup(tmp);
      expect(listScratchFiles(tmp)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("POST /api/data/restore stages a valid backup and reports restartRequired", async () => {
    const backup = Buffer.from(await (await app.request("/api/data/backup")).arrayBuffer());
    const fd = new FormData();
    fd.append("file", new Blob([backup]), "backup.sqlite");
    const res = await app.request("/api/data/restore", { method: "POST", body: fd });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { staged: boolean; restartRequired: boolean; sessions: number };
    expect(body.staged).toBe(true);
    expect(body.restartRequired).toBe(true);
    expect(body.sessions).toBe(2);
  });

  it("POST /api/data/restore rejects a non-SQLite upload", async () => {
    const fd = new FormData();
    fd.append("file", new Blob(["not a database"]), "junk.sqlite");
    const res = await app.request("/api/data/restore", { method: "POST", body: fd });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/rejected/);
  });

  it("POST /api/data/restore 400s when no file field is present", async () => {
    const res = await app.request("/api/data/restore", { method: "POST", body: new FormData() });
    expect(res.status).toBe(400);
  });
});

describe("HTTP adapter — fact recall", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let store: SqliteSessionStore;
  let factStore: SqliteFactStore;
  let app: AppInstance;
  let factQueryLogPath: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-http-facts-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    store = storage.sessions;
    store.insertSessionForTest(makeSession({ id: "sess_p" }));
    factStore = storage.facts;
    await factStore.insertMany("team_local", [
      makeFact({
        id: "f_hono", subject: "nlm-memory-ts", predicate: "framework",
        value: "AppInstance", confidence: 0.9, sourceSessionId: "sess_p",
      }),
      makeFact({
        id: "f_fastify", subject: "nlm-memory-ts", predicate: "framework",
        value: "Fastify", confidence: 0.9, sourceSessionId: "sess_p",
        createdAt: "2026-05-01T00:00:00Z", supersededBy: "f_hono",
      }),
    ]);
    const recall = new RecallService({ store, llm: new FixedEmbedder(unit([1, 0, 0])) });
    const factRecall = new FactRecallService({
      factStore,
      llm: new FixedEmbedder(unit([1, 0, 0])),
    });
    factQueryLogPath = join(tmp, "fact_query_log.jsonl");
    app = createApp({ recall, store, factRecall, factStore, factQueryLogPath });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("GET /api/recall/facts returns the current fact for subject+predicate", async () => {
    const res = await app.request("/api/recall/facts?subject=nlm-memory-ts&predicate=framework");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: number; results: { id: string; value: string }[] };
    expect(body.total).toBe(1);
    expect(body.results[0]?.id).toBe("f_hono");
    expect(body.results[0]?.value).toBe("AppInstance");
  });

  it("GET /api/recall/facts excludes superseded by default, includes with flag", async () => {
    const def = await app.request("/api/recall/facts?subject=nlm-memory-ts");
    expect(((await def.json()) as { total: number }).total).toBe(1);
    const all = await app.request("/api/recall/facts?subject=nlm-memory-ts&includeSuperseded=true");
    expect(((await all.json()) as { total: number }).total).toBe(2);
  });

  it("GET /api/recall/facts rejects invalid kind + mode", async () => {
    expect((await app.request("/api/recall/facts?kind=banana")).status).toBe(400);
    expect((await app.request("/api/recall/facts?subject=x&mode=banana")).status).toBe(400);
  });

  it("GET /api/facts/history walks the supersedence chain", async () => {
    const res = await app.request("/api/facts/history?subject=nlm-memory-ts&predicate=framework");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chains: { history: { id: string }[] }[] };
    expect(body.chains[0]?.history.map((f) => f.id)).toEqual(["f_hono", "f_fastify"]);
  });

  it("GET /api/facts/history 400s without a subject", async () => {
    expect((await app.request("/api/facts/history")).status).toBe(400);
  });

  it("GET /api/recall/facts records a fact query-log entry", async () => {
    await app.request("/api/recall/facts?subject=nlm-memory-ts&predicate=framework");
    await waitForLines(factQueryLogPath, 1);
    const stats = await app.request("/api/recall/facts/stats?days=7");
    const body = (await stats.json()) as {
      total: number;
      hit_rate: number;
      log_present: boolean;
    };
    expect(body.log_present).toBe(true);
    expect(body.total).toBe(1);
    expect(body.hit_rate).toBe(1);
  });

  it("GET /api/recall/facts 503s when factRecall is not wired", async () => {
    const bare = createApp({
      recall: new RecallService({ store, llm: new FixedEmbedder(unit([1, 0, 0])) }),
      store,
    });
    expect((await bare.request("/api/recall/facts?subject=x")).status).toBe(503);
  });
});

// Spec G.2 end-to-end: confirm the HTTP layer attaches relatedFacts when
// the caller asks for it (or is a hook source). This is the cross-runtime
// contract that ALL four hook-bearing runtimes rely on: Claude Code,
// Codex CLI, Hermes Agent, pi.dev. If this test passes, every hook runtime
// that POSTs to /api/recall with `x-recall-source: hook` will get facts
// without per-runtime changes.
describe("HTTP adapter — Spec G.2 fact injection contract", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let app: AppInstance;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-http-g2-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    const store = storage.sessions;
    const factStore = storage.facts;

    // Seed: two sessions tagged with the same entity, three corroborating
    // facts about it — should surface in the recall response when a hook
    // source asks for facts.
    const today = new Date().toISOString();
    store.insertSessionForTest({
      id: "sess_g2_a",
      runtime: "claude-code",
      runtimeSessionId: "g2-a",
      startedAt: today,
      endedAt: today,
      durationMin: 5,
      label: "Beacon trade execution",
      summary: "trade execution debugging",
      status: "closed",
      transcriptKind: "claude-code-jsonl",
      transcriptPath: null,
      body: "Beacon trade execution flow",
      entities: ["beacon"],
      decisions: [],
      open: [],
    });
    store.insertSessionForTest({
      id: "sess_g2_b",
      runtime: "claude-code",
      runtimeSessionId: "g2-b",
      startedAt: today,
      endedAt: today,
      durationMin: 8,
      label: "Beacon pipeline rewrite",
      summary: "pipeline refactor",
      status: "closed",
      transcriptKind: "claude-code-jsonl",
      transcriptPath: null,
      body: "Beacon pipeline rewrite",
      entities: ["beacon"],
      decisions: [],
      open: [],
    });

    await factStore.insertMany("team_local", [
      makeFact({ id: "f_g2_1", subject: "beacon", predicate: "uses", value: "duckdb", confidence: 0.9, sourceSessionId: "sess_g2_a" }),
      makeFact({ id: "f_g2_2", subject: "beacon", predicate: "uses", value: "duckdb", confidence: 0.9, sourceSessionId: "sess_g2_b" }),
      makeFact({ id: "f_g2_3", subject: "beacon", predicate: "framework", value: "hono", confidence: 0.9, sourceSessionId: "sess_g2_a" }),
      makeFact({ id: "f_g2_4", subject: "beacon", predicate: "framework", value: "hono", confidence: 0.9, sourceSessionId: "sess_g2_b" }),
    ]);

    const recall = new RecallService({
      store,
      llm: new FixedEmbedder(unit([1, 0, 0])),
      factStore,
    });
    app = createApp({ recall, store, factStore });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("attaches relatedFacts when x-recall-source: hook is set", async () => {
    const res = await app.request("/api/recall?q=beacon&mode=keyword", {
      headers: { "x-recall-source": "hook", "x-recall-runtime": "claude-code" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: { id: string }[];
      relatedFacts?: { subject: string; predicate: string; value: string; corroborationCount: number }[];
    };
    expect(body.results.length).toBeGreaterThan(0);
    expect(body.relatedFacts).toBeDefined();
    expect(body.relatedFacts!.length).toBeGreaterThanOrEqual(2);
    const usesFact = body.relatedFacts!.find((f) => f.predicate === "uses");
    expect(usesFact?.value).toBe("duckdb");
    expect(usesFact?.corroborationCount).toBe(2);
  });

  it("attaches relatedFacts when ?withFacts=true is explicit", async () => {
    const res = await app.request("/api/recall?q=beacon&mode=keyword&withFacts=true");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { relatedFacts?: unknown[] };
    expect(Array.isArray(body.relatedFacts)).toBe(true);
    expect(body.relatedFacts!.length).toBeGreaterThan(0);
  });

  it("omits relatedFacts for default HTTP callers (no header, no flag)", async () => {
    const res = await app.request("/api/recall?q=beacon&mode=keyword");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { relatedFacts?: unknown[] };
    expect(body.relatedFacts).toBeUndefined();
  });

  it("respects ?withFacts=false even from a hook source", async () => {
    const res = await app.request("/api/recall?q=beacon&mode=keyword&withFacts=false", {
      headers: { "x-recall-source": "hook" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { relatedFacts?: unknown[] };
    expect(body.relatedFacts).toBeUndefined();
  });

  it("Hermes Agent pre-turn endpoint renders facts in its context block", async () => {
    const res = await app.request("/api/hook/hermes-agent/pre-turn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        session_id: "hermes_test_session_xxxxxx",
        user_message: "what did we decide about beacon storage",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { context: string | null };
    expect(typeof body.context).toBe("string");
    expect(body.context).toContain("## Known facts about top entities");
    expect(body.context).toContain("beacon uses: duckdb");
  });

  it("NLM_HOOK_INJECT_FACTS=0 disables fact attachment even on hook source", async () => {
    process.env["NLM_HOOK_INJECT_FACTS"] = "0";
    try {
      const res = await app.request("/api/recall?q=beacon&mode=keyword", {
        headers: { "x-recall-source": "hook" },
      });
      const body = (await res.json()) as { relatedFacts?: unknown[] };
      expect(body.relatedFacts).toBeUndefined();
    } finally {
      delete process.env["NLM_HOOK_INJECT_FACTS"];
    }
  });
});

// Local-only middleware. The default test setup skips the gate via VITEST.
// This block exercises the gate explicitly by unsetting both env signals so
// the browser-fetch heuristics (Origin / Sec-Fetch-Site) actually run.
describe("HTTP local-only gate", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let app: AppInstance;
  let savedVitest: string | undefined;
  let savedNodeEnv: string | undefined;
  let savedToken: string | undefined;
  let savedUiAuth: string | undefined;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-http-gate-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    const store = storage.sessions;
    savedVitest = process.env["VITEST"];
    savedNodeEnv = process.env["NODE_ENV"];
    savedToken = process.env["NLM_MCP_TOKEN"];
    savedUiAuth = process.env["NLM_UI_AUTH"];
    delete process.env["VITEST"];
    delete process.env["NODE_ENV"];
    process.env["NLM_MCP_TOKEN"] = "test-token";
    process.env["NLM_UI_AUTH"] = "cookie";
    // Mirrors nlm.ts's boot-time continuity (M3 §3): the general gate no
    // longer compares a Bearer token against NLM_MCP_TOKEN directly, so the
    // "valid Bearer" test below needs its hash seeded in team_tokens.
    await storage.teamTokens.ensureActive(hashTeamToken("test-token"), DEFAULT_TEAM_ID);
    const recall = new RecallService({ store, llm: new FixedEmbedder(unit([1, 0, 0])) });
    app = createApp({ recall, store, liveStore: store, teamTokens: storage.teamTokens });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    if (savedVitest === undefined) delete process.env["VITEST"];
    else process.env["VITEST"] = savedVitest;
    if (savedNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = savedNodeEnv;
    if (savedToken === undefined) delete process.env["NLM_MCP_TOKEN"];
    else process.env["NLM_MCP_TOKEN"] = savedToken;
    if (savedUiAuth === undefined) delete process.env["NLM_UI_AUTH"];
    else process.env["NLM_UI_AUTH"] = savedUiAuth;
  });

  it("allows /api/health with no auth headers (liveness probe)", async () => {
    const res = await app.request("/api/health", { headers: { host: "localhost:3940" } });
    expect(res.status).toBe(200);
  });

  it("rejects /api/dataset without Origin and without Bearer (the original bug surface)", async () => {
    const res = await app.request("/api/dataset", { headers: { host: "localhost:3940" } });
    expect(res.status).toBe(401);
  });

  it("rejects /api/dataset when a Sec-Fetch-Site header alone is set (no cookie, no Bearer)", async () => {
    // Sec-Fetch-Site is spoofable by any HTTP client reaching the port.
    // The gate must NOT treat it as auth — that would re-open the
    // port-forward bypass we just closed.
    const res = await app.request("/api/dataset", {
      headers: { host: "localhost:3940", "sec-fetch-site": "same-origin" },
    });
    expect(res.status).toBe(401);
  });

  it("allows /api/dataset with a valid session cookie (UI path)", async () => {
    const { deriveSessionValue, SESSION_COOKIE_NAME } = await import("../../src/http/ui-auth.js");
    const cookieValue = deriveSessionValue("test-token");
    const res = await app.request("/api/dataset", {
      headers: {
        host: "localhost:3940",
        cookie: `${SESSION_COOKIE_NAME}=${cookieValue}`,
      },
    });
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });

  it("allows /api/dataset with a valid Bearer (programmatic path)", async () => {
    const res = await app.request("/api/dataset", {
      headers: { host: "localhost:3940", authorization: "Bearer test-token" },
    });
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });

  it("rejects /api/dataset with a forged cookie (different token)", async () => {
    const { deriveSessionValue, SESSION_COOKIE_NAME } = await import("../../src/http/ui-auth.js");
    const cookieValue = deriveSessionValue("attacker-guess");
    const res = await app.request("/api/dataset", {
      headers: {
        host: "localhost:3940",
        cookie: `${SESSION_COOKIE_NAME}=${cookieValue}`,
      },
    });
    expect(res.status).toBe(401);
  });
});

// UI gate. The static SPA used to be served without auth — any port-forward
// attacker could fetch /ui/index.html and the JS bundle. The gate now
// requires a session cookie minted from NLM_MCP_TOKEN via /ui/auth.
describe("HTTP UI gate", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let app: AppInstance;
  let savedVitest: string | undefined;
  let savedNodeEnv: string | undefined;
  let savedToken: string | undefined;
  let savedUiAuth: string | undefined;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-ui-gate-"));
    // A built SPA stand-in: the gate runs on a clean tree, before any `npm run build`.
    const uiDist = join(tmp, "ui");
    mkdirSync(uiDist);
    writeFileSync(join(uiDist, "index.html"), "<!doctype html><title>nlm</title>");
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    const store = storage.sessions;
    savedVitest = process.env["VITEST"];
    savedNodeEnv = process.env["NODE_ENV"];
    savedToken = process.env["NLM_MCP_TOKEN"];
    savedUiAuth = process.env["NLM_UI_AUTH"];
    delete process.env["VITEST"];
    delete process.env["NODE_ENV"];
    process.env["NLM_MCP_TOKEN"] = "test-token";
    process.env["NLM_UI_AUTH"] = "cookie";
    // Mirrors nlm.ts's boot-time continuity (M3 §3): the bootstrap-nonce
    // Bearer calls below resolve through team_tokens now, not a raw compare.
    await storage.teamTokens.ensureActive(hashTeamToken("test-token"), DEFAULT_TEAM_ID);
    const recall = new RecallService({ store, llm: new FixedEmbedder(unit([1, 0, 0])) });
    app = createApp({ recall, store, liveStore: store, uiDist, teamTokens: storage.teamTokens });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    if (savedVitest === undefined) delete process.env["VITEST"];
    else process.env["VITEST"] = savedVitest;
    if (savedNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = savedNodeEnv;
    if (savedToken === undefined) delete process.env["NLM_MCP_TOKEN"];
    else process.env["NLM_MCP_TOKEN"] = savedToken;
    if (savedUiAuth === undefined) delete process.env["NLM_UI_AUTH"];
    else process.env["NLM_UI_AUTH"] = savedUiAuth;
  });

  it("redirects /ui/pulse to /ui/auth when no cookie is present", async () => {
    const res = await app.request("/ui/pulse");
    expect([301, 302, 303, 307, 308]).toContain(res.status);
    expect(res.headers.get("location")).toContain("/ui/auth");
    expect(res.headers.get("location")).toContain("next=");
  });

  it("serves /ui/auth without a cookie (bootstrap entrypoint must be reachable)", async () => {
    const res = await app.request("/ui/auth");
    expect(res.status).toBe(200);
    const body = await res.text();
    // Instructional page directs users to the CLI bootstrap. No paste form.
    expect(body).toContain("nlm ui");
    expect(body).not.toMatch(/<input[^>]*name="t"/);
  });

  it("/ui/auth?nonce=<valid> mints a cookie, redirects, and is single-use", async () => {
    // Mint via the Bearer-protected nonce endpoint, then redeem via browser path.
    const mintRes = await app.request("/api/ui-bootstrap-nonce", {
      method: "POST",
      headers: { host: "localhost:3940", authorization: "Bearer test-token" },
    });
    expect(mintRes.status).toBe(200);
    const { nonce } = (await mintRes.json()) as { nonce: string };

    const first = await app.request(`/ui/auth?nonce=${encodeURIComponent(nonce)}&next=/ui/pulse`);
    expect([301, 302, 303, 307, 308]).toContain(first.status);
    expect(first.headers.get("location")).toBe("/ui/pulse");
    const setCookie = first.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^nlm_ui_session=/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");

    // Second attempt with the same nonce must NOT mint a cookie.
    const second = await app.request(`/ui/auth?nonce=${encodeURIComponent(nonce)}`);
    expect(second.headers.get("set-cookie")).toBeNull();
    expect(second.status).toBe(200);
  });

  it("/ui/auth?nonce=<wrong> returns the same instructions page as no-nonce (no oracle)", async () => {
    const wrongRes = await app.request("/ui/auth?nonce=fake-nonce-value");
    const emptyRes = await app.request("/ui/auth");
    expect(wrongRes.status).toBe(emptyRes.status);
    expect(await wrongRes.text()).toBe(await emptyRes.text());
    expect(wrongRes.headers.get("set-cookie")).toBeNull();
  });

  it("nonce endpoint requires Bearer (or cookie) — anonymous callers can't mint", async () => {
    const res = await app.request("/api/ui-bootstrap-nonce", {
      method: "POST",
      headers: { host: "localhost:3940" },
    });
    expect(res.status).toBe(401);
  });

  it("/ui/auth?nonce=<valid>&next=https://evil.com collapses to /ui/ (open-redirect guard)", async () => {
    const mintRes = await app.request("/api/ui-bootstrap-nonce", {
      method: "POST",
      headers: { host: "localhost:3940", authorization: "Bearer test-token" },
    });
    const { nonce } = (await mintRes.json()) as { nonce: string };
    const res = await app.request(`/ui/auth?nonce=${encodeURIComponent(nonce)}&next=https://evil.com`);
    expect(res.headers.get("location")).toBe("/ui/");
  });

  it("allows /ui/pulse with a valid session cookie", async () => {
    const { deriveSessionValue, SESSION_COOKIE_NAME } = await import("../../src/http/ui-auth.js");
    const cookieValue = deriveSessionValue("test-token");
    const res = await app.request("/ui/pulse", {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookieValue}` },
    });
    expect(res.status).toBe(200);
  });

  it("rejects /ui/pulse with a cookie forged under a different token", async () => {
    const { deriveSessionValue, SESSION_COOKIE_NAME } = await import("../../src/http/ui-auth.js");
    const cookieValue = deriveSessionValue("attacker-guess");
    const res = await app.request("/ui/pulse", {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookieValue}` },
    });
    expect([301, 302, 303, 307, 308]).toContain(res.status);
    expect(res.headers.get("location")).toContain("/ui/auth");
  });

  it("/ui/logout clears the cookie", async () => {
    const res = await app.request("/ui/logout", { method: "POST" });
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("Max-Age=0");
  });

  it("rolls the cookie forward on every authenticated /ui/* hit (no fixed expiry)", async () => {
    const { deriveSessionValue, SESSION_COOKIE_NAME } = await import("../../src/http/ui-auth.js");
    const cookieValue = deriveSessionValue("test-token");
    const res = await app.request("/ui/pulse", {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookieValue}` },
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    // Re-issued with fresh Max-Age so an actively-used session never expires.
    expect(setCookie).toMatch(/^nlm_ui_session=/);
    expect(setCookie).toMatch(/Max-Age=\d{6,}/);
  });

  it("rolls the cookie forward on every authenticated /api/* hit too (SPA single-tab use)", async () => {
    const { deriveSessionValue, SESSION_COOKIE_NAME } = await import("../../src/http/ui-auth.js");
    const cookieValue = deriveSessionValue("test-token");
    const res = await app.request("/api/dataset", {
      headers: {
        host: "localhost:3940",
        cookie: `${SESSION_COOKIE_NAME}=${cookieValue}`,
      },
    });
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/Max-Age=\d{6,}/);
  });
});

// Default config: NLM_UI_AUTH unset. /ui/* and /api/* should pass through
// the loopback Host/Origin check without requiring a cookie or Bearer.
describe("HTTP gate — default off (NLM_UI_AUTH unset)", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let app: AppInstance;
  let savedVitest: string | undefined;
  let savedNodeEnv: string | undefined;
  let savedToken: string | undefined;
  let savedUiAuth: string | undefined;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-default-"));
    // A built SPA stand-in: the gate runs on a clean tree, before any `npm run build`.
    const uiDist = join(tmp, "ui");
    mkdirSync(uiDist);
    writeFileSync(join(uiDist, "index.html"), "<!doctype html><title>nlm</title>");
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    const store = storage.sessions;
    savedVitest = process.env["VITEST"];
    savedNodeEnv = process.env["NODE_ENV"];
    savedToken = process.env["NLM_MCP_TOKEN"];
    savedUiAuth = process.env["NLM_UI_AUTH"];
    delete process.env["VITEST"];
    delete process.env["NODE_ENV"];
    // Token set but UI auth NOT enabled — this is the default install state
    // once the new release lands.
    process.env["NLM_MCP_TOKEN"] = "test-token";
    delete process.env["NLM_UI_AUTH"];
    const recall = new RecallService({ store, llm: new FixedEmbedder(unit([1, 0, 0])) });
    app = createApp({ recall, store, liveStore: store, uiDist });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    if (savedVitest === undefined) delete process.env["VITEST"];
    else process.env["VITEST"] = savedVitest;
    if (savedNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = savedNodeEnv;
    if (savedToken === undefined) delete process.env["NLM_MCP_TOKEN"];
    else process.env["NLM_MCP_TOKEN"] = savedToken;
    if (savedUiAuth === undefined) delete process.env["NLM_UI_AUTH"];
    else process.env["NLM_UI_AUTH"] = savedUiAuth;
  });

  it("/ui/pulse loads without a cookie", async () => {
    const res = await app.request("/ui/pulse", { headers: { host: "localhost:3940" } });
    expect(res.status).toBe(200);
  });

  it("/api/dataset is reachable without Bearer or cookie", async () => {
    const res = await app.request("/api/dataset", { headers: { host: "localhost:3940" } });
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });

  it("non-loopback Host still rejected (loopback bind defense remains)", async () => {
    const res = await app.request("/api/dataset", { headers: { host: "evil.com" } });
    expect(res.status).toBe(403);
  });

  it("does NOT issue a session cookie (nothing to roll)", async () => {
    const res = await app.request("/ui/pulse", { headers: { host: "localhost:3940" } });
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});

describe("HTTP gate — misconfig (NLM_UI_AUTH=cookie without NLM_MCP_TOKEN)", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let app: AppInstance;
  let saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-misconfig-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    const store = storage.sessions;
    for (const k of ["VITEST", "NODE_ENV", "NLM_MCP_TOKEN", "NLM_UI_AUTH"]) {
      saved[k] = process.env[k];
    }
    delete process.env["VITEST"];
    delete process.env["NODE_ENV"];
    delete process.env["NLM_MCP_TOKEN"];
    process.env["NLM_UI_AUTH"] = "cookie";
    const recall = new RecallService({ store, llm: new FixedEmbedder(unit([1, 0, 0])) });
    app = createApp({ recall, store, liveStore: store });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("/api/* fails closed with a 500 (better than silent pass-through)", async () => {
    const res = await app.request("/api/dataset", { headers: { host: "localhost:3940" } });
    expect(res.status).toBe(500);
  });
});

describe("POST /api/citation/explicit", () => {
  let tmp: string;
  let storage: SqliteStorage;
  let app: AppInstance;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-cite-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    const store = storage.sessions;
    // Seed with test sessions
    for (const { session, embedding } of seed) {
      store.insertSessionForTest(session);
      store.insertEmbeddingForTest(session.id, embedding);
    }
    process.env["NLM_CITATION_LOG"] = join(tmp, "citation-log.jsonl");
    const recall = new RecallService({
      store,
      llm: new FixedEmbedder(unit([0, 1, 0])),
    });
    app = createApp({ recall, store, liveStore: store });
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    delete process.env["NLM_CITATION_LOG"];
  });

  it("logs an explicit citation", async () => {
    const res = await app.request("/api/citation/explicit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "sess_a", reason: "referenced in response" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { logged: boolean; id: string; source: string };
    expect(body.logged).toBe(true);
    expect(body.id).toBe("sess_a");
    expect(body.source).toBe("mcp_tool");
  });

  it("400s when id is missing", async () => {
    const res = await app.request("/api/citation/explicit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("id");
  });

  it("400s when body is not JSON", async () => {
    const res = await app.request("/api/citation/explicit", {
      method: "POST",
      body: "not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("JSON");
  });
});

describe("GET /api/recall/facts empty hint", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-facts-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    const store = storage.sessions;
    // Seed with test sessions
    for (const { session, embedding } of seed) {
      store.insertSessionForTest(session);
      store.insertEmbeddingForTest(session.id, embedding);
    }
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("includes hint field when fact store is empty", async () => {
    const app = createApp({
      recall: new RecallService({
        store: storage.sessions,
        llm: new FixedEmbedder(unit([0, 1, 0])),
      }),
      store: storage.sessions,
      liveStore: storage.sessions,
      factRecall: new FactRecallService({
        factStore: storage.facts,
        llm: new FixedEmbedder(unit([0, 1, 0])),
      }),
      factStore: storage.facts as SqliteFactStore,
      factQueryLogPath: join(tmp, "fact_query_log.jsonl"),
      queryLogPath: join(tmp, "query_log.jsonl"),
    });

    const res = await app.request("/api/recall/facts?q=anything");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: number; hint?: string };
    expect(body.total).toBe(0);
    expect(body.hint).toBe("fact store empty - run nlm backfill-facts to populate");
  });

  it("omits hint field when facts exist", async () => {
    const factStore = storage.facts as SqliteFactStore;
    // Insert a fact
    await factStore.insert("team_local", {
      id: "fact_test",
      kind: "decision",
      subject: "TestEntity",
      predicate: "framework",
      value: "chose postgres",
      sourceSessionId: "sess_a",
      sourceQuote: null,
      createdAt: new Date().toISOString(),
      supersededBy: null,
      confidence: 0.9,
    });

    const app = createApp({
      recall: new RecallService({
        store: storage.sessions,
        llm: new FixedEmbedder(unit([0, 1, 0])),
      }),
      store: storage.sessions,
      liveStore: storage.sessions,
      factRecall: new FactRecallService({
        factStore,
        llm: new FixedEmbedder(unit([0, 1, 0])),
      }),
      factStore,
      factQueryLogPath: join(tmp, "fact_query_log.jsonl"),
      queryLogPath: join(tmp, "query_log.jsonl"),
    });

    // Query by subject to find the fact
    const res = await app.request("/api/recall/facts?subject=TestEntity");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: number; hint?: string };
    expect(body.total).toBeGreaterThan(0);
    expect(body.hint).toBeUndefined();
  });
});

describe("HTTP adapter: POST /api/ingest classifier provenance wiring", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-http-ingest-prov-"));
    storage = SqliteStorage.create({
      dbPath: join(tmp, "canonical.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("stores non-NULL classifier provenance when classifierDescriptor mirrors nlm.ts webhook ingest composition", async () => {
    // Mirrors how nlm.ts builds ingest deps: classifierDescriptor is read from
    // classifier.provider and classifier.model (ClassifierBox getters) and passed
    // alongside the classifier itself. This test catches the bug where those fields
    // are omitted and every ingested session writes NULL provenance.

    const webhookSource = await storage.sources.insert(DEFAULT_TEAM_ID, {
      kind: "webhook",
      name: "test-hook",
      runtimeLabel: "hermes",
      enabled: true,
    });
    const token = webhookSource.token!;

    // Stub with .provider/.model to match ClassifierBox contract nlm.ts reads from.
    const stubClassifier = Object.assign(new StubClassifier(), {
      provider: "ollama" as const,
      model: "deepseek-r1:7b",
    });

    const app = createApp({
      recall: new RecallService({ store: storage.sessions, llm: new FixedEmbedder(unit([0, 1, 0])) }),
      store: storage.sessions,
      liveStore: storage.sessions,
      sources: storage.sources,
      ingest: {
        classifier: stubClassifier,
        embedder: new StubEmbedder(),
        store: storage.sessions,
        classifierDescriptor: { provider: stubClassifier.provider, model: stubClassifier.model },
      },
    });

    const res = await app.request("/api/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        id: "wh_prov_test",
        text: "session content for provenance test",
        startedAt: "2026-04-14T10:00:00.000Z",
      }),
    });
    expect(res.status).toBe(202);

    // Poll until the background ingest resolves (fire-and-forget in the HTTP handler).
    const deadline = Date.now() + 3000;
    let sess = null;
    while (Date.now() < deadline) {
      sess = await storage.sessions.getById("team_local", "wh_prov_test");
      if (sess) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(sess).not.toBeNull();
    expect(sess!.classifierProvider).toBe("ollama");
    expect(sess!.classifierModel).toBe("deepseek-r1:7b");
    expect(sess!.classifierConfidence).toBeCloseTo(0.9);
  });
});

describe("HTTP adapter: POST /api/classifier openai/openai-compatible swap", () => {
  const minimalDeps = {
    recall: { search: async () => ({ query: "", mode: "keyword", limit: 0, total: 0, results: [] }) },
    store: {},
  };

  it("swaps to a new model on the 'openai' provider kind when a baseUrl is already configured", async () => {
    const classifier = new ClassifierBox({
      provider: "openai",
      model: "google/gemma-4-26b-a4b-qat",
      baseUrl: "http://lm-studio.example:1234/v1",
    });
    const app = createApp({ ...minimalDeps, classifier } as never);

    const res = await app.request("/api/classifier", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai", model: "meta/muse-glimmer" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { provider: string; model: string };
    expect(body.provider).toBe("openai");
    expect(body.model).toBe("meta/muse-glimmer");
    expect(classifier.model).toBe("meta/muse-glimmer");
  });

  it("accepts the 'openai-compatible' provider kind from the Providers registry as an alias for 'openai'", async () => {
    const classifier = new ClassifierBox({
      provider: "openai",
      model: "google/gemma-4-26b-a4b-qat",
      baseUrl: "http://lm-studio.example:1234/v1",
    });
    const app = createApp({ ...minimalDeps, classifier } as never);

    const res = await app.request("/api/classifier", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai-compatible", model: "meta/muse-glimmer" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { provider: string; model: string };
    expect(body.provider).toBe("openai");
    expect(classifier.model).toBe("meta/muse-glimmer");
  });

  it("rejects an openai-kind swap when the classifier was never configured with a baseUrl", async () => {
    const classifier = new ClassifierBox({ provider: "ollama", model: "qwen3.5:4b" });
    const app = createApp({ ...minimalDeps, classifier } as never);

    const res = await app.request("/api/classifier", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai", model: "meta/muse-glimmer" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/baseUrl/);
    expect(classifier.provider).toBe("ollama");
  });

  it("accepts an openai-kind swap on a daemon already running on openai with no swap baseUrl (T1708)", async () => {
    // A daemon that resolved its own endpoint (Providers registry, or a
    // hosted config that set no NLM_CLASSIFIER_BASE_URL) reports provider
    // 'openai' with openAiSwapAvailable false — and GET /api/classifier/info
    // already lists 'openai' in available_providers for exactly that state.
    // POST used to refuse it: the page could see the provider it could not set.
    const swapped: Array<[string, string]> = [];
    const classifier = {
      provider: "openai",
      model: "google/gemma-4-26b-a4b-qat",
      openAiSwapAvailable: false,
      swap: (provider: string, model: string) => {
        swapped.push([provider, model]);
        classifier.model = model;
      },
    };
    const app = createApp({ ...minimalDeps, classifier } as never);

    const info = await app.request("/api/classifier/info");
    expect(((await info.json()) as { available_providers: string[] }).available_providers).toContain("openai");

    const res = await app.request("/api/classifier", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai", model: "meta/muse-glimmer" }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { provider: string; model: string }).model).toBe("meta/muse-glimmer");

    // Same validation as the others: still a model required, and the
    // 'openai-compatible' alias rides the same branch.
    const noModel = await app.request("/api/classifier", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai" }),
    });
    expect(noModel.status).toBe(400);
    const alias = await app.request("/api/classifier", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai-compatible", model: "meta/muse-glimmer-2" }),
    });
    expect(alias.status).toBe(200);
    expect(swapped).toEqual([["openai", "meta/muse-glimmer"], ["openai", "meta/muse-glimmer-2"]]);
  });

  it("reports openai_swap_available and includes 'openai' in available_providers once baseUrl is configured", async () => {
    const classifier = new ClassifierBox({
      provider: "openai",
      model: "google/gemma-4-26b-a4b-qat",
      baseUrl: "http://lm-studio.example:1234/v1",
    });
    const app = createApp({ ...minimalDeps, classifier } as never);

    const res = await app.request("/api/classifier/info");
    const body = (await res.json()) as { openai_swap_available: boolean; available_providers: string[] };
    expect(body.openai_swap_available).toBe(true);
    expect(body.available_providers).toContain("openai");
  });

  it("omits 'openai' from available_providers and reports openai_swap_available false without a baseUrl", async () => {
    const classifier = new ClassifierBox({ provider: "ollama", model: "qwen3.5:4b" });
    const app = createApp({ ...minimalDeps, classifier } as never);

    const res = await app.request("/api/classifier/info");
    const body = (await res.json()) as { openai_swap_available: boolean; available_providers: string[] };
    expect(body.openai_swap_available).toBe(false);
    expect(body.available_providers).not.toContain("openai");
  });
});

describe("HTTP adapter: classifier tuning settings", () => {
  async function setup() {
    const storage = SqliteStorage.create({
      dbPath: join(mkdtempSync(join(tmpdir(), "nlm-http-cs-")), "c.sqlite"),
      migrationsDir: resolve(__dirname, "../../migrations"),
    });
    await storage.init();
    const classifier = new ClassifierBox({
      provider: "openai",
      model: "gemma",
      baseUrl: "http://gw.example/v1",
      tuning: resolveClassifierTuning(await storage.classifierSettings.get(), {}),
    });
    const app = createApp({
      recall: { search: async () => ({ query: "", mode: "keyword", limit: 0, total: 0, results: [] }) },
      store: {},
      classifier,
      classifierSettings: storage.classifierSettings,
    } as never);
    const put = (body: unknown) =>
      app.request("/api/classifier/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    return { app, classifier, storage, put };
  }

  it("GET info reports tuning with a source per value, defaulting to off/120000", async () => {
    const { app } = await setup();
    const body = (await (await app.request("/api/classifier/info")).json()) as { tuning: unknown; available_providers: string[] };
    expect(body.tuning).toEqual({
      thinking: { value: "off", source: "default" },
      timeout_ms: { value: 120_000, source: "default" },
      max_tokens: { value: 8192, source: "default" },
    });
    expect(body.available_providers).toContain("openai");
  });

  it("PUT persists, applies live to the box, and is reflected by GET info", async () => {
    const { app, classifier, storage, put } = await setup();
    const res = await put({ thinking: "on", timeout_ms: 300_000, max_tokens: 2048 });
    expect(res.status).toBe(200);
    const { tuning } = (await res.json()) as { tuning: Record<string, unknown> };
    expect(tuning).toEqual({
      thinking: { value: "on", source: "setting" },
      timeout_ms: { value: 300_000, source: "setting" },
      max_tokens: { value: 2048, source: "setting" },
    });
    expect(classifier.timeoutMs).toBe(300_000);
    expect(classifier.tuning.thinking.value).toBe("on");
    expect(await storage.classifierSettings.get()).toEqual({ thinking: "on", timeoutMs: 300_000, maxTokens: 2048 });
    const info = (await (await app.request("/api/classifier/info")).json()) as { tuning: unknown };
    expect(info.tuning).toEqual(tuning);
  });

  it("a partial PUT leaves other settings alone; null clears back to default", async () => {
    const { classifier, put } = await setup();
    await put({ thinking: "on", timeout_ms: 300_000 });
    await put({ timeout_ms: null });
    expect(classifier.tuning.thinking).toEqual({ value: "on", source: "setting" });
    expect(classifier.tuning.timeoutMs).toEqual({ value: 120_000, source: "default" });
  });

  it.each([
    [{ thinking: "maybe" }],
    [{ thinking: 1 }],
    [{ timeout_ms: 9_999 }],
    [{ timeout_ms: 900_001 }],
    [{ timeout_ms: 15_000.5 }],
    [{ timeout_ms: "30000" }],
    [{ max_tokens: 255 }],
    [{ max_tokens: 65_537 }],
    [[1, 2]],
  ])("PUT rejects %j with 400 and persists nothing", async (body) => {
    const { classifier, storage, put } = await setup();
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await storage.classifierSettings.get()).toEqual({ thinking: null, timeoutMs: null, maxTokens: null });
    expect(classifier.timeoutMs).toBe(120_000);
  });

  it("PUT requires a classifier box and settings store", async () => {
    const app = createApp({ recall: {}, store: {} } as never);
    const res = await app.request("/api/classifier/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(503);
  });
});
