/**
 * T1769 — pending-table backlog age sampling on PostgreSQL.
 *
 * Requires a pgvector database URL in NLM_PG_TEST_URL (see CONTRIBUTING for
 * the compose file and port). Skips when absent. Disposable per-file schema
 * via usePgTestSchema, truncated between tests; `public` is never touched.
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
    // Isolated fixtures: truncate before each test — the per-file schema is
    // shared across tests in one file, so re-inserting the same session id
    // without cleanup trips sessions_pkey.
    await pool.query(
      `TRUNCATE TABLE fact_embed_pending, chunk_embed_pending, fact_embeddings,
                      session_chunk_map, facts, sessions RESTART IDENTITY CASCADE`,
    );
    await insertSession(pool, "cc_test_1");
  });

  afterEach(async () => {
    await storage.close();
  });

  it("facts: oldest first-enqueue wins and retries never rejuvenate", async () => {
    await insertFact(pool, "f0");
    await insertFact(pool, "f1");
    // markEmbedPending stamps next_attempt_at from `now`, but created_at is
    // the server default — so pin stated enqueue timestamps explicitly and
    // assert on those, never conflating the two clocks.
    await storage.facts.markEmbedPending("f0", "boom");
    await storage.facts.markEmbedPending("f1", "boom");
    await pool.query("UPDATE fact_embed_pending SET created_at = '2026-11-29T11:30:00Z' WHERE fact_id = 'f0'");
    await pool.query("UPDATE fact_embed_pending SET created_at = '2026-11-29T11:00:00Z' WHERE fact_id = 'f1'");
    await storage.facts.markEmbedPending("f1", "boom again");
    // timestamptz round-trips as a Date, so strict ISO carries millis —
    // the sampler normalizes both backends to parseable ISO, not to one spelling.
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

  it("facts: superseded, retired, deleted, and healed rows read as idle, not backlog", async () => {
    for (const id of ["elig", "sup", "ret", "gone", "healed"]) await insertFact(pool, id);
    for (const id of ["elig", "sup", "ret", "gone", "healed"]) {
      await storage.facts.markEmbedPending(id, "boom");
    }
    await pool.query("UPDATE fact_embed_pending SET created_at = '2026-11-29T10:00:00Z'");
    await pool.query("UPDATE facts SET superseded_by = 'elig' WHERE id = 'sup'");
    await pool.query("UPDATE facts SET retired_at = '2026-11-29T10:00:00Z' WHERE id = 'ret'");
    // Deleted fact: the FK cascade removes its pending row.
    await pool.query("DELETE FROM facts WHERE id = 'gone'");
    // Healed and eligible facts carry vectors; stale pending rows beside
    // them must not age the alert. The rows already exist from markEmbedPending
    // above — backdate them instead of re-inserting (PK).
    const vec = `[${Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
    for (const id of ["healed", "elig"]) {
      await pool.query(`INSERT INTO fact_embeddings (fact_id, embedding) VALUES ($1, $2::vector)`, [id, vec]);
    }
    await pool.query(
      "UPDATE fact_embed_pending SET created_at = '2026-11-29T08:00:00Z' WHERE fact_id IN ('healed', 'elig')",
    );
    expect(await oldestFactEmbedPendingOnPg(pool)).toEqual({ pending: 0, oldestAt: null });
  });

  it("facts: older ineligible rows never mask the eligible oldest", async () => {
    await insertFact(pool, "elig");
    await insertFact(pool, "sup");
    await storage.facts.markEmbedPending("elig", "boom");
    await storage.facts.markEmbedPending("sup", "boom");
    await pool.query("UPDATE fact_embed_pending SET created_at = '2026-11-29T11:00:00Z' WHERE fact_id = 'elig'");
    await pool.query("UPDATE fact_embed_pending SET created_at = '2026-11-29T09:00:00Z' WHERE fact_id = 'sup'");
    await pool.query("UPDATE facts SET superseded_by = 'elig' WHERE id = 'sup'");
    // created_at is timestamptz: round-trips as a Date, so strict ISO
    // carries millis (unlike TEXT facts.created_at).
    expect(await oldestFactEmbedPendingOnPg(pool)).toEqual({
      pending: 1,
      oldestAt: "2026-11-29T11:00:00.000Z",
    });
  });
});
