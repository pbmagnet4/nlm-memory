/**
 * T3358 generic read-only query worker: runs one SELECT (or PRAGMA read) on a
 * *separate* read-only connection, so recall/health queries no longer run on
 * the daemon's main JS loop (RC12: fts:keyword-search 277-476ms,
 * ingest-lag:adapter_state 295ms sync slices; recall_context p95 6.4s).
 *
 * One worker per query (T1770 one-shot pattern): the parent terminates it on
 * reply, so a wedged read can never stall the caller past the timeout. Only
 * plain-row SELECTs: params must be structured-cloneable primitives and rows
 * plain JSON objects (better-sqlite3 returns those for our schemas).
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";

interface ReadWorkerData {
  readonly dbPath: string;
  readonly sql: string;
  readonly params: ReadonlyArray<string | number | null>;
}

type ReadReply = { readonly rows: ReadonlyArray<Record<string, unknown>> } | { readonly error: string };

let db: Database.Database | null = null;
let reply: ReadReply;
try {
  const data = workerData as ReadWorkerData;
  const opened = new Database(data.dbPath, { readonly: true, fileMustExist: true });
  db = opened;
  opened.pragma("query_only = ON");
  try {
    sqliteVec.load(opened);
  } catch {
    // FTS/adapter_state reads do not need the vec extension; a load failure
    // must not fail the read.
  }
  const rows = opened
    .prepare<unknown[], Record<string, unknown>>(data.sql)
    .all(...([...data.params] as unknown[]));
  reply = { rows };
} catch (e) {
  reply = { error: e instanceof Error ? e.message : String(e) };
} finally {
  try {
    db?.close();
  } catch {
    // Close is best-effort: the reply below already carries the outcome.
  }
}
parentPort!.postMessage(reply);
