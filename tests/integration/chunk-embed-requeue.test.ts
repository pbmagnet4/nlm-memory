/**
 * T2888 — the operator requeue for chunks the retry sweep refuses. A provider
 * outage burns all MAX_CHUNK_EMBED_ATTEMPTS on a chunk; the sweep then skips it
 * for good. `nlm requeue-chunks` reopens that attempt budget on a bounded,
 * tenant-scoped, capped row set and leaves the embedding to the daemon sweep,
 * so this command itself writes no vector.
 *
 * Acceptance covered here: dry run writes nothing; apply requeues only capped
 * rows still lacking a vector; chunks with a healthy vector and other tenants'
 * rows are untouched; a repeat apply is a no-op; queued and repaired are
 * reported separately (the sweep is what repairs).
 * Real SQLite + sqlite-vec; a stub LLMClient stands in for the embedder.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import type { IngestRecord } from "../../src/core/storage/sqlite-session-store.js";
import {
  CHUNK_REQUEUE_DEFAULT_LIMIT,
  MAX_CHUNK_EMBED_ATTEMPTS,
  requeueExhaustedChunks,
  stuckChunksOnSqlite,
  sweepChunkEmbeddings,
} from "../../src/core/embedding/chunk-retry.js";
import { resetForTests as resetInflight } from "../../src/core/health/embed-inflight.js";
import { LLMUnreachableError } from "../../src/ports/llm-client.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../migrations");
const TENANT = "team_local";
const OTHER_TENANT = "team_other";
const NOW = new Date("2026-11-30T12:00:00Z");

/** > MAX_CHUNK_CHARS, so ingest chunks it into exactly two. */
const LONG_BODY = "x".repeat(7_000);

function vec(seed: number): Float32Array {
  const v = new Float32Array(768);
  v[seed % 768] = 1;
  return v;
}

class StubEmbedder {
  constructor(readonly failing = false) {}
  async embed(_text: string, _role: string): Promise<{ vector: Float32Array; dim: number }> {
    if (this.failing) throw new LLMUnreachableError("embedder unreachable");
    return { vector: vec(1), dim: 768 };
  }
}

function record(id: string, body = "a short body that makes exactly one chunk"): IngestRecord {
  return {
    id,
    runtime: "claude-code",
    runtimeSessionId: id,
    startedAt: "2026-10-01T00:00:00Z",
    endedAt: "2026-10-01T00:05:00Z",
    durationMin: 5,
    label: "L",
    summary: "S",
    body,
    status: "closed",
    transcriptKind: "claude-code-jsonl",
    transcriptPath: null,
    transcriptOffset: null,
    transcriptLength: null,
    entities: [],
    decisions: [],
    openQuestions: [],
    scope: null,
  };
}

describe("chunk-embed operator requeue", () => {
  let dir: string;
  let storage: SqliteStorage;
  const down = new StubEmbedder(true);
  const up = new StubEmbedder(false);
  const later = (hours: number) => () => new Date(NOW.getTime() + hours * 3_600_000);
  const count = (table: string) =>
    (storage.rawDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const pendingRows = () =>
    storage
      .rawDb()
      .prepare<[], { session_id: string; chunk_idx: number; attempts: number; next_attempt_at: string }>(
        "SELECT session_id, chunk_idx, attempts, next_attempt_at FROM chunk_embed_pending ORDER BY session_id, chunk_idx",
      )
      .all();

  /** Ingest while the embedder is down, then burn the sweep's attempts on it. */
  async function exhaust(id: string, tenant = TENANT, body?: string): Promise<void> {
    await storage.sessions.insertSession(tenant, record(id, body), down as never, null);
    // Initial enqueue uses the wall clock. Start the deterministic sweep clock
    // from the same reference point without changing what ingest enqueued.
    const initial = storage.rawDb()
      .prepare("UPDATE chunk_embed_pending SET next_attempt_at = ? WHERE session_id = ?")
      .run(NOW.toISOString(), id);
    expect(initial.changes).toBeGreaterThan(0);
    for (let i = 1; i < MAX_CHUNK_EMBED_ATTEMPTS; i++) {
      const r = await sweepChunkEmbeddings({ store: storage.sessions, embedder: down as never, now: later(24 * i) });
      expect(r.attempted).toBeGreaterThan(0);
      expect(r.failed).toBe(r.attempted); // nothing recoverable while the lane is down
    }
  }

  const requeue = (opts: Omit<Parameters<typeof requeueExhaustedChunks>[0], "store" | "tenantId">) =>
    requeueExhaustedChunks({ store: storage.sessions, tenantId: TENANT, now: () => NOW, ...opts });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    dir = mkdtempSync(join(tmpdir(), "nlm-chunk-requeue-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "canonical.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    resetInflight();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports the default bound so a run is always bounded", () => {
    expect(CHUNK_REQUEUE_DEFAULT_LIMIT).toBeGreaterThan(0);
  });

  it("a dry run names the capped chunks and writes nothing", async () => {
    await exhaust("s1");
    await exhaust("s-multi", TENANT, LONG_BODY);
    const before = pendingRows();

    const report = await requeue({ limit: 10 });
    expect(report).toMatchObject({ dryRun: true, tenantId: TENANT, limit: 10, candidates: 3, queued: 0 });
    expect(report.chunks.map((c) => `${c.sessionId}/${c.chunkIdx}`).sort()).toEqual(["s-multi/0", "s-multi/1", "s1/0"]);
    expect(report.chunks[2]).toMatchObject({ attempts: MAX_CHUNK_EMBED_ATTEMPTS, lastError: expect.stringContaining("unreachable") });

    expect(pendingRows()).toEqual(before);
    expect(count("session_embedding_chunks_rowids")).toBe(0);
  });

  it("--apply requeues capped rows, and it is the sweep that repairs them", async () => {
    await exhaust("s1");

    const report = await requeue({ dryRun: false, limit: 10 });
    expect(report).toMatchObject({ dryRun: false, candidates: 1, queued: 1 });
    // queued, not repaired: nothing was embedded here
    expect(count("session_embedding_chunks_rowids")).toBe(0);
    expect(pendingRows()).toEqual([{ session_id: "s1", chunk_idx: 0, attempts: 0, next_attempt_at: NOW.toISOString() }]);
    expect(stuckChunksOnSqlite(storage.rawDb())).toEqual([]);

    // the daemon sweep now treats it as due again and restores the vector
    expect(await sweepChunkEmbeddings({ store: storage.sessions, embedder: up as never, now: () => NOW })).toMatchObject({
      attempted: 1,
      repaired: 1,
      failed: 0,
    });
    expect(count("session_embedding_chunks_rowids")).toBe(1);
    expect(count("session_chunk_map")).toBe(1);
    expect(count("chunk_embed_pending")).toBe(0);
  });

  it("leaves a capped row whose chunk already has a vector alone", async () => {
    await exhaust("s1");
    const before = pendingRows();
    // A vector appeared for that chunk by some other path, retry row still capped.
    const db = storage.rawDb();
    const chunkId = Number(
      db
        .prepare("INSERT INTO session_embedding_chunks (embedding, session_id, chunk_idx) VALUES (?, ?, ?)")
        .run(Buffer.from(vec(9).buffer), "s1", BigInt(0)).lastInsertRowid,
    );
    db.prepare("INSERT INTO session_chunk_map (chunk_id, session_id, chunk_idx) VALUES (?, ?, ?)").run(chunkId, "s1", BigInt(0));

    expect(await requeue({ limit: 10 })).toMatchObject({ candidates: 0, queued: 0 });
    expect(await requeue({ dryRun: false, limit: 10 })).toMatchObject({ candidates: 0, queued: 0 });
    expect(pendingRows()).toEqual(before);
    expect(count("session_embedding_chunks_rowids")).toBe(1);
  });

  it("never reaches into another tenant's capped chunks", async () => {
    await exhaust("mine");
    await exhaust("theirs", OTHER_TENANT);
    const theirsBefore = pendingRows()[1]!;

    const dry = await requeue({ limit: 10 });
    expect(dry.chunks.map((c) => c.sessionId)).toEqual(["mine"]);

    expect(await requeue({ dryRun: false, limit: 10 })).toMatchObject({ queued: 1 });
    expect(pendingRows()).toEqual([
      { session_id: "mine", chunk_idx: 0, attempts: 0, next_attempt_at: NOW.toISOString() },
      theirsBefore,
    ]);
  });

  it("is bounded per run and repeatable until the backlog is drained", async () => {
    await exhaust("s1");
    await exhaust("s2");
    await exhaust("s3");

    expect(await requeue({ dryRun: false, limit: 2 })).toMatchObject({ candidates: 2, queued: 2 });
    expect(await requeue({ dryRun: false, limit: 2 })).toMatchObject({ candidates: 1, queued: 1 });
    // a third apply finds nothing left to do: requeued rows are no longer capped
    expect(await requeue({ dryRun: false, limit: 2 })).toMatchObject({ candidates: 0, queued: 0 });
    expect(pendingRows().filter((r) => r.attempts === MAX_CHUNK_EMBED_ATTEMPTS)).toEqual([]);
  });

  it("--session scopes the run to one session", async () => {
    await exhaust("s1");
    await exhaust("s2");
    const s1Before = pendingRows()[0]!;

    expect(await requeue({ sessionId: "s2" })).toMatchObject({ candidates: 1, queued: 0 });
    expect(await requeue({ sessionId: "s2", dryRun: false })).toMatchObject({ candidates: 1, queued: 1 });
    expect(pendingRows()).toEqual([
      s1Before,
      { session_id: "s2", chunk_idx: 0, attempts: 0, next_attempt_at: NOW.toISOString() },
    ]);
  });

  it("a scoped run still requeues when another session fills the bounded window", async () => {
    // "a-early" sorts first: if the session filter sat outside the bounded
    // window, this run would find nothing and requeue 0.
    await exhaust("a-early");
    await exhaust("z-late");
    const earlyBefore = pendingRows()[0]!;

    expect(await requeue({ sessionId: "z-late", dryRun: false, limit: 1 })).toMatchObject({ candidates: 1, queued: 1 });
    expect(pendingRows()).toEqual([
      earlyBefore,
      { session_id: "z-late", chunk_idx: 0, attempts: 0, next_attempt_at: NOW.toISOString() },
    ]);
  });

  it("a chunk that fails again after being requeued goes back on normal backoff", async () => {
    await exhaust("s1");
    await requeue({ dryRun: false, limit: 10 });

    expect(await sweepChunkEmbeddings({ store: storage.sessions, embedder: down as never, now: () => NOW })).toMatchObject({
      attempted: 1,
      failed: 1,
    });
    // attempts restart from 1, so the chunk gets the full budget and the
    // 1-minute backoff again instead of staying stranded at the cap.
    expect(pendingRows()).toEqual([
      { session_id: "s1", chunk_idx: 0, attempts: 1, next_attempt_at: new Date(NOW.getTime() + 60_000).toISOString() },
    ]);
  });

  it("refuses a nonsense bound instead of sweeping everything", async () => {
    await exhaust("s1");
    await expect(requeue({ dryRun: false, limit: 0 })).rejects.toThrow(/positive integer/);
    expect(pendingRows()[0]!.attempts).toBe(MAX_CHUNK_EMBED_ATTEMPTS);
  });
});
