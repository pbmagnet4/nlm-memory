ALTER TABLE facts ADD COLUMN embedded_at TIMESTAMPTZ;
UPDATE facts SET embedded_at = NOW() WHERE id IN (SELECT fact_id FROM fact_embeddings);
CREATE INDEX idx_facts_embedding_due ON facts(tenant_id, created_at)
  WHERE superseded_by IS NULL AND retired_at IS NULL AND embedded_at IS NULL;
CREATE FUNCTION sync_fact_embedding_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN -- trigger body
  IF TG_OP = 'DELETE' THEN
    UPDATE facts SET embedded_at = NULL WHERE id = OLD.fact_id;
    RETURN OLD;
  END IF;
  UPDATE facts SET embedded_at = NOW() WHERE id = NEW.fact_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_fact_embedding_state AFTER INSERT OR DELETE ON fact_embeddings
  FOR EACH ROW EXECUTE FUNCTION sync_fact_embedding_state();
