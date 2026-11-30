CREATE TABLE IF NOT EXISTS nxtos_session_starts (
  tenant_id TEXT NOT NULL REFERENCES teams(id),
  session_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id)
);
