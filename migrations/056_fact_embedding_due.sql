ALTER TABLE facts ADD COLUMN embedded_at TEXT;
UPDATE facts SET embedded_at = 'existing' WHERE id IN (SELECT id FROM fact_embeddings_rowids);
CREATE INDEX idx_facts_embedding_due ON facts(tenant_id, created_at)
  WHERE superseded_by IS NULL AND retired_at IS NULL AND embedded_at IS NULL;
