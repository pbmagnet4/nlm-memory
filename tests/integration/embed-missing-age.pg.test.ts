/**
 * T1769 — pending-table backlog age sampling on PostgreSQL.
 *
 * Requires a pgvector database URL in NLM_PG_TEST_URL (see CONTRIBUTING for
 * the compose file and port). Skips when absent. Disposable schema per file
 * via usePgTestSchema; truncates nothing shared.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { PgStorage } from "../../src/core/storage/pg-storage.js";
import { oldestFactEmbedPendingOnPg } from "../../src/core/facts/embed-missing.js";
import { oldestChunkEmbedPendingOnPg } from "../../src/core/embedding/chunk-retry.js";
import { usePgTestSchema } from "../helpers/pg-test-schema.js";

const PG_TEST_URL = process.env["NLM_PG_TEST_URL"];
const MIGRATIONS_DIR = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../migrations/pg",
);

async function insertSession(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `INSERT INTO sessions (id, runtime, started_at, label, summary, status)
     VALUES ($1, 'claude-code', '2026-11-29T10:00:00Z', 'L', 'S', 'closed')`,
    [id],
  );
}

async function insertFact(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `INSERT INTO facts (id, kind, subject, predicate, value, source_session_id, confidence)
     VALUES ($1, 'decision', $2, 'uses', 'v', 'cc_test_1', 0.9)`,
    [id, `subj-${id}`],
  );
}

describe.skipIf(!PG_TEST_URL)("pending backlog age (PostgreSQL)", () => {
  const pgUrl = usePgTestSchema(PG_TEST_URL, import.meta.url);
  let storage: PgStorage;
  let pool: Pool;

  beforeEach(async () => {
    storage = PgStorage.create({ connectionString: pgUrl(), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    pool = storage.pgPool();
    await insertSession(pool, "cc_test_1");
  });

  afterEach(async () => {
    await storage.close();
  });

  it("facts: oldest first-enqueue wins and retries never rejuvenate", async () => {
    await insertFact(pool, "f0");
    await insertFact(pool, "f1");
    await storage.facts.markEmbedPending("f0", "boom", new Date("2026-11-29T11:30:00Z"));
    await storage.facts.markEmbedPending("f1", "boom", new Date("2026-11-29T11:00:00Z"));
    await storage.facts.markEmbedPending("f1", "boom again", new Date("2026-11-29T12:00:00Z"));
    // created_at is timestamptz; the sampler normalizes to strict ISO.
    expect(await oldestFactEmbedPendingOnPg(pool)).toEqual({
      pending: 2,
      oldestAt: "2026-11-29T11:00:00.000Z",
    });
  });

  it("chunks: legacy NULL rows read as unknown and mapped rows are excluded", async () => {
    await storage.sessions.markChunkEmbedPending("cc_test_1", 0, "boom", new Date("2026-11-29T11:00:00Z"));
    await storage.sessions.markChunkEmbedPending("cc_test_1", 1, "boom", new Date("2026-11-29T12:00:00Z"));
    // Pre-migration row: no enqueue time.
    await pool.query("UPDATE chunk_embed_pending SET created_at = NULL WHERE chunk_idx = 1");
    expect(await oldestChunkEmbedPendingOnPg(pool)).toEqual({
      pending: 2,
      oldestAt: "2026-11-29T11:00:00.000Z",
    });

    // Null out both: pending work with no timestamp is unknown, not idle.
    await pool.query("UPDATE chunk_embed_pending SET created_at = NULL");
    expect(await oldestChunkEmbedPendingOnPg(pool)).toEqual({ pending: 2, oldestAt: null });
  });

  it("is idle on empty pending tables", async () => {
    expect(await oldestFactEmbedPendingOnPg(pool)).toEqual({ pending: 0, oldestAt: null });
    expect(await oldestChunkEmbedPendingOnPg(pool)).toEqual({ pending: 0, oldestAt: null });
  });
});
