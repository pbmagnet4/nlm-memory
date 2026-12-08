import { parentPort, workerData } from "node:worker_threads";
import { SqliteFactStore } from "./sqlite-fact-store.js";
import { SqliteSessionStore } from "./sqlite-session-store.js";

/**
 * T3401 writer worker entry: owns the process's second write connection and
 * executes insertSession's atomic transaction off the loop. Runs the exact
 * same runInsertTxn code as the inline path, on its own connection;
 * SqliteSessionStore's constructor applies the same pragmas (WAL,
 * foreign_keys, 64MB cache, sqlite-vec) as the main thread's store.
 * busy_timeout is set here (and only here): this connection must wait out
 * the main connection's brief writes instead of failing with SQLITE_BUSY,
 * while the main connection stays fail-fast.
 */
const store = new SqliteSessionStore({
  dbPath: (workerData as { dbPath: string }).dbPath,
  migrationsDir: (workerData as { migrationsDir: string }).migrationsDir,
});
store.rawDb().pragma("busy_timeout = 30000");
const factStore = new SqliteFactStore(store.rawDb());

parentPort!.on("message", (msg: { id: number; op: string; payload?: any }) => {
  try {
    // Apply the main thread's env snapshot first: workers inherit a copy of
    // process.env at spawn, so without this a toggled lane would diverge.
    // The snapshot rides inside the payload (structured clone preserves it).
    const env = (msg.payload as { env?: Record<string, string | undefined> } | undefined)?.env;
    if (env) {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    if (msg.op === "ping") {
      parentPort!.postMessage({ id: msg.id, ok: true });
      return;
    }
    if (msg.op === "insertSession") {
      const p = msg.payload;
      store.runInsertTxn(
        p.tenantId,
        p.record,
        factStore,
        p.facts ?? null,
        p.supersedes ?? null,
        p.propertyOrigin,
        undefined,
        p.durable === true,
      );
      parentPort!.postMessage({ id: msg.id, ok: true });
      return;
    }
    throw new Error(`unknown write op: ${String(msg.op)}`);
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});
