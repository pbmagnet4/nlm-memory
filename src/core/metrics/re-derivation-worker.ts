import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { computeReDerivationRate, sqliteReDerivationDeps } from "./re-derivation.js";

import type { ReDerivationWorkerReply } from "./re-derivation-offloop.js";

let db: Database.Database | undefined;
let reply: ReDerivationWorkerReply;
try {
  db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  db.pragma("query_only = ON");
  reply = { report: await computeReDerivationRate(sqliteReDerivationDeps(db, workerData.tenantId), workerData.windowDays) };
} catch (error) {
  reply = { error: error instanceof Error ? error.message : String(error) };
} finally {
  try { db?.close(); } catch { /* Best effort; preserve the computation outcome. */ }
}
parentPort!.postMessage(reply);
