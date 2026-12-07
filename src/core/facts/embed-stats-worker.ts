import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { computeFactEmbedStats } from "./embed-missing.js";
import type { FactEmbedStatsWorkerReply } from "./embed-stats-offloop.js";

let db: Database.Database | undefined;
let reply: FactEmbedStatsWorkerReply;
try {
  const opened = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  db = opened;
  opened.pragma("query_only = ON");
  reply = { stats: opened.transaction(() => computeFactEmbedStats(opened))() };
} catch (error) {
  reply = { error: error instanceof Error ? error.message : String(error) };
} finally {
  db?.close();
}
// The parent terminates the worker on reply, so close the read snapshot first.
parentPort!.postMessage(reply);
