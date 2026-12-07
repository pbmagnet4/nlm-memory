/**
 * Postgres twin of chunk-embed-requeue.test.ts: the operator requeue takes
 * capped, tenant-scoped rows that still lack a vector, in one bounded
 * statement, and leaves the embedding to the sweep. Requires NLM_PG_TEST_URL;
 * skips when absent.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PgStorage } from "../../src/core/storage/pg-storage.js";
import type { IngestRecord } from "../../src/core/storage/sqlite-session-store.js";
import {
  MAX_CHUNK_EMBED_ATTEMPTS,
  requeueExhaustedChunks,
  sweepChunkEmbeddings,
} from "../../src/core/embedding/chunk-retry.js";
import { resetForTests as resetInflight } from "../../src/core/health/embed-inflight.js";
import { StubEmbedder, FixedEmbedder } from "../fixtures/llm-stubs.js";
import { usePgTestSchema } from "../helpers/pg-test-schema.js";

const PG_TEST_URL = process.env["NLM_PG_TEST_URL"];
const MIGRATIONS_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "../../migrations/pg");
const TENANT = "team_local";
const OTHER_TENANT = "team_other";
const NOW = new Date("2026-11-30T12:00:00Z");

function makeRecord(id: string): IngestRecord {
  return {
    id,
    runtime: "claude-code",
    runtimeSessionId: null,
    startedAt: "2026-10-01T00:00:00Z",
    endedAt: "2026-10-01T00:05:00Z",
    durationMin: 5,
    label: "L",
    summary: "S",
    body: "a short body that makes exactly one chunk",
    status: "closed",
    transcriptKind: null,
    transcriptPath: null,
    transcriptOffset: null,
    transcriptLength: null,
    entities: [],
    decisions: [],
    openQuestions: [],
    scope: null,
  };
}

describe.skipIf(!PG_TEST_URL)("Postgres chunk-embed operator requeue", () => {
  const pgUrl = usePgTestSchema(PG_TEST_URL, import.meta.url);
  let storage: PgStorage;
  let pool: Pool;
  const down = new StubEmbedder({ fail: true });
  const later = (hours: number) => () => new Date(NOW.getTime() + hours * 3_600_000);
  const count = async (table: string) =>
    Number((await pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]!.n);
  const pendingRows = async () =>
    (
      await pool.query<{ session_id: string; chunk_idx: number; attempts: number; next_attempt_at: Date | string }>(
        "SELECT session_id, chunk_idx, attempts, next_attempt_at FROM chunk_embed_pending ORDER BY session_id, chunk_idx",
      )
    ).rows;
  const iso = (v: Date | string) => new Date(v).toISOString();

  async function exhaust(id: string, tenant = TENANT): Promise<void> {
    // sessions.tenant_id has an FK to teams in PG; team_local comes from a
    // migration, any other tenant has to be created (same as the other pg suites).
    await pool.query("INSERT INTO teams (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [tenant]);
    await storage.sessions.insertSession(tenant, makeRecord(id), down as never);
    // Align the wall-clock enqueue with the deterministic sweep clock.
    const initial = await pool.query(
      "UPDATE chunk_embed_pending SET next_attempt_at = $1 WHERE session_id = $2",
      [NOW, id],
    );
    expect(initial.rowCount).toBe(1);
    for (let i = 1; i < MAX_CHUNK_EMBED_ATTEMPTS; i++) {
      expect(await sweepChunkEmbeddings({ store: storage.sessions, embedder: down as never, now: later(24 * i) })).toMatchObject({ failed: 1 });
    }
  }

  const requeue = (opts: Omit<Parameters<typeof requeueExhaustedChunks>[0], "store" | "tenantId">) =>
    requeueExhaustedChunks({ store: storage.sessions, tenantId: TENANT, now: () => NOW, ...opts });

  beforeAll(async () => {
    storage = PgStorage.create({ connectionString: pgUrl(), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    pool = storage.pgPool();
  });

  afterAll(async () => {
    await storage.close();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    resetInflight();
    await pool.query("TRUNCATE TABLE session_chunk_map, session_embedding_chunks, chunk_embed_pending, sessions RESTART IDENTITY CASCADE");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dry run writes nothing; --apply requeues and lets the sweep repair", async () => {
    await exhaust("s1");

    expect(await requeue({ limit: 10 })).toMatchObject({ dryRun: true, candidates: 1, queued: 0 });
    expect((await pendingRows())[0]!.attempts).toBe(MAX_CHUNK_EMBED_ATTEMPTS);

    expect(await requeue({ dryRun: false, limit: 10 })).toMatchObject({ dryRun: false, candidates: 1, queued: 1 });
    expect(await count("session_embedding_chunks")).toBe(0);
    const after = (await pendingRows())[0]!;
    expect(after.attempts).toBe(0);
    expect(after.next_attempt_at === null ? null : iso(after.next_attempt_at)).toBe(NOW.toISOString());

    expect(await sweepChunkEmbeddings({ store: storage.sessions, embedder: new FixedEmbedder(), now: () => NOW })).toMatchObject({
      attempted: 1,
      repaired: 1,
    });
    expect(await count("session_embedding_chunks")).toBe(1);
    expect(await count("chunk_embed_pending")).toBe(0);
  });

  it("skips capped rows that already have a vector, another tenant's rows, and repeats safely", async () => {
    await exhaust("healthy");
    const mapped = await pool.query<{ chunk_id: number }>(
      `INSERT INTO session_embedding_chunks (session_id, chunk_idx, embedding) VALUES ('healthy', 0, $1::vector) RETURNING chunk_id`,
      [`[${new Array(768).fill(0).join(",")}]`],
    );
    await pool.query("INSERT INTO session_chunk_map (chunk_id, session_id, chunk_idx) VALUES ($1, 'healthy', 0)", [mapped.rows[0]!.chunk_id]);
    await exhaust("mine");
    await exhaust("theirs", OTHER_TENANT);
    const before = await pendingRows();

    expect(await requeue({ dryRun: false, limit: 10 })).toMatchObject({ candidates: 1, queued: 1 });
    expect((await pendingRows()).find((r) => r.session_id === "healthy")).toEqual(before.find((r) => r.session_id === "healthy"));
    expect((await pendingRows()).find((r) => r.session_id === "theirs")).toEqual(before.find((r) => r.session_id === "theirs"));
    expect(await count("session_embedding_chunks")).toBe(1);

    // a repeat apply has nothing left to do
    expect(await requeue({ dryRun: false, limit: 10 })).toMatchObject({ candidates: 0, queued: 0 });
  });

  it("is bounded per run", async () => {
    await exhaust("s1");
    await exhaust("s2");
    await exhaust("s3");

    expect(await requeue({ dryRun: false, limit: 2 })).toMatchObject({ candidates: 2, queued: 2 });
    expect(await requeue({ dryRun: false, limit: 2 })).toMatchObject({ candidates: 1, queued: 1 });
    expect((await pendingRows()).filter((r) => r.attempts === MAX_CHUNK_EMBED_ATTEMPTS)).toEqual([]);
  });

  it("--session scopes the run to one session", async () => {
    await exhaust("s1");
    await exhaust("s2");

    expect(await requeue({ sessionId: "s2", dryRun: false })).toMatchObject({ candidates: 1, queued: 1 });
    const rows = await pendingRows();
    expect(rows.find((r) => r.session_id === "s1")!.attempts).toBe(MAX_CHUNK_EMBED_ATTEMPTS);
    expect(rows.find((r) => r.session_id === "s2")!.attempts).toBe(0);
  });

  it("a scoped run still requeues when another session fills the bounded window", async () => {
    // The session filter has to sit inside the UPDATE's bounded subquery: with
    // "a-early" sorting first, a filter applied after LIMIT finds nothing to
    // requeue and the run reports 0 without touching either row.
    await exhaust("a-early");
    await exhaust("z-late");

    expect(await requeue({ sessionId: "z-late", dryRun: false, limit: 1 })).toMatchObject({ candidates: 1, queued: 1 });
    const rows = await pendingRows();
    expect(rows.find((r) => r.session_id === "a-early")!.attempts).toBe(MAX_CHUNK_EMBED_ATTEMPTS);
    expect(rows.find((r) => r.session_id === "z-late")!.attempts).toBe(0);
  });
});
