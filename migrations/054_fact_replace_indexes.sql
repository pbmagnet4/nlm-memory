-- Migration 054: fact replacement indexes (T1770).
--
-- Live-ingest replace deletes a session's stale facts, and every deleted
-- parent row forces an ON DELETE SET NULL reverse check on
-- facts(superseded_by). With no superseded_by-led index that check scans the
-- whole facts table (99,702-fact snapshot: p95 ~300ms per delete), and the
-- orphan lookup (superseded_by IN (SELECT id ... WHERE source_session_id))
-- falls back to a tenant-prefix scan. Reshaping idx_facts_session to lead
-- with source_session_id keeps source-only lookups working while serving the
-- tenant-scoped session queries; the partial composite on superseded_by
-- serves both the FK reverse check (leading column, no tenant needed) and
-- the orphan lookup (both columns), with zero index entries for the common
-- superseded_by IS NULL case. No application SQL changes.
DROP INDEX IF EXISTS idx_facts_session;
CREATE INDEX IF NOT EXISTS idx_facts_session
  ON facts(source_session_id, tenant_id);
CREATE INDEX IF NOT EXISTS idx_facts_superseded_by
  ON facts(superseded_by, tenant_id)
  WHERE superseded_by IS NOT NULL;

INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (54, '054_fact_replace_indexes');
