-- Migration 053: chunk_embed_pending.created_at — durable enqueue time (T1769).
--
-- The embedding-backlog alert pages on the oldest entry's age, and the only
-- honest age for a chunk retry is when the row was first queued: chunk vectors
-- are attempted inline right after the session insert, so a pending row's
-- birth is the moment the embedder first failed on it. `next_attempt_at` must
-- never be read as queue age — it is retry scheduling (now + backoff), not
-- entry time.
--
-- Nullable on purpose: rows queued before this migration (and any backfill)
-- have no recorded enqueue time. They read as unknown, never as new — see
-- oldestChunkEmbedPending in core/embedding/chunk-retry.ts. Writers pass the
-- value explicitly on first insert; the ON CONFLICT clause preserves it, so a
-- retry never rejuvenates the row.
ALTER TABLE chunk_embed_pending ADD COLUMN created_at TEXT;

INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (53, '053_chunk_embed_pending_created_at');
