import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { computeReDerivationRate, sqliteReDerivationDeps } from "./re-derivation.js";

let db: Database.Database | undefined;
try {
  db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  db.pragma("query_only = ON");
  const report = await computeReDerivationRate(sqliteReDerivationDeps(db, workerData.tenantId), workerData.windowDays);
  db.close();
  db = undefined;
  parentPort!.postMessage({ report });
} catch (error) {
  db?.close();
  parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
