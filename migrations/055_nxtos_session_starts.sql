CREATE TABLE IF NOT EXISTS nxtos_session_starts (
  tenant_id TEXT NOT NULL REFERENCES teams(id),
  session_id TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, session_id)
);
