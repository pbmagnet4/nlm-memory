/**
 * T1770 integrity check worker: runs the read-only cheap invariant sweep
 * (I1/I2/I6/I7/I7b) on a *separate* file-backed SQLite connection, so the
 * 1.6 s cold (113/125 ms warm) sweep no longer blocks the daemon's main JS
 * loop (prior daemon integrity log 519–961 ms on-loop).
 *
 * Opened read-only + `query_only = ON` — a check that could write to the
 * live DB it certifies is a bug. Mirrors the tsx-aware spawn pattern of
 * `backup-check.ts` / `sqlite-semantic-reader.ts`.
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { runCheapChecksOnSqlite } from "./check-invariants.js";

let db: Database.Database | null = null;
try {
  const opened = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
  db = opened;
  sqliteVec.load(opened);
  opened.pragma("query_only = ON");
  const violations = runCheapChecksOnSqlite(opened);
  parentPort!.postMessage({ violations });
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
