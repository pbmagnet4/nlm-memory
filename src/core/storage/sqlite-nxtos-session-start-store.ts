import type Database from "better-sqlite3";
import type { NxtosSessionStartStore } from "@ports/nxtos-session-start-store.js";

export class SqliteNxtosSessionStartStore implements NxtosSessionStartStore {
  constructor(private readonly db: Database.Database) {}

  async record(tenantId: string, sessionId: string): Promise<void> {
    this.db.prepare("INSERT INTO nxtos_session_starts (tenant_id, session_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(tenantId, sessionId);
  }
}
