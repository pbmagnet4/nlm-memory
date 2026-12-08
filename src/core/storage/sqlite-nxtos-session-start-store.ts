import type Database from "better-sqlite3";
import type { NxtosSessionStartStore } from "@ports/nxtos-session-start-store.js";
import type { SqliteWriteWorker } from "./sqlite-write-worker.js";

export class SqliteNxtosSessionStartStore implements NxtosSessionStartStore {
  constructor(private readonly db: Database.Database) {}

  /** T3401 follow-up: writer worker for the user-facing write (HTTP POST
   *  /api/nxtos/session-start). Wired by SqliteStorage.create. */
  writeWorker?: SqliteWriteWorker | undefined;

  async record(tenantId: string, sessionId: string): Promise<void> {
    // T3401 follow-up: user-facing write — writer worker.
    if (this.writeWorker) {
      await this.writeWorker.call<void>("nxtosStarts", "record", [tenantId, sessionId]);
      return;
    }
    this.db.prepare("INSERT INTO nxtos_session_starts (tenant_id, session_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(tenantId, sessionId);
  }
}
