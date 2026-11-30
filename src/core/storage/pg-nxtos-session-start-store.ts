import type { Pool } from "pg";
import type { NxtosSessionStartStore } from "@ports/nxtos-session-start-store.js";

export class PgNxtosSessionStartStore implements NxtosSessionStartStore {
  constructor(private readonly pool: Pool) {}

  async record(tenantId: string, sessionId: string): Promise<void> {
    await this.pool.query("INSERT INTO nxtos_session_starts (tenant_id, session_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [tenantId, sessionId]);
  }
}
