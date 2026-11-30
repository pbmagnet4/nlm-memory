-- Durable enqueue time for chunk embedding retries (T1769, PG mirror of
-- SQLite 053). Nullable: rows queued before this migration have no recorded
-- enqueue time and read as unknown, never as new. Writers pass the value
-- explicitly on first insert; the ON CONFLICT clause preserves it.
ALTER TABLE chunk_embed_pending ADD COLUMN created_at TIMESTAMPTZ;
