/**
 * T1770 dedup sampler worker: reads the dream pass's sample on a *separate*
 * file-backed SQLite connection, so the sampler's synchronous SQL (501 ms on
 * a cold page cache over a 2.1 GB corpus, 22–33 ms warm for 200 rows) no
 * longer blocks the daemon's main JS loop.
 *
 * Runs `sampleActiveFactsSqlite` itself — the pass's one sampler query, so
 * the tenant clause, the corroboration join and the active-fact filter are
 * shared with the direct path rather than restated here. Opened read-only +
 * `query_only = ON`: sampling never writes, and applying proposals stays on
 * the main thread with the store's write connection.
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { sampleActiveFactsSqlite } from "./dedup-pass.js";

let db: Database.Database | null = null;
try {
  const opened = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  db = opened;
  opened.pragma("query_only = ON");
  const facts = sampleActiveFactsSqlite(opened, workerData.tenantId, workerData.limit);
  parentPort!.postMessage({ facts });
} catch (e) {
  parentPort!.postMessage({
    error: e instanceof Error ? e.message : String(e),
  });
} finally {
  try {
    db?.close();
  } catch {
    // Close is best-effort: the reply above already carries the outcome.
  }
}
