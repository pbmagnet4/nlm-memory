/**
 * T3358 persistent read worker: one read-only connection serving many
 * queries over its lifetime. One-shot workers pay a thread spawn plus (under
 * vitest/tsx) a module-graph compile per query — under full-suite load that
 * put recall lanes past their budgets. The pool below boots one worker per
 * slot once and reuses it; each query is just a message round-trip.
 *
 * Protocol: `{ sql, params }` in, `{ rows }` or `{ error }` out, one
 * in-flight query per worker (the pool never pipelines). The connection is
 * read-only with `query_only = ON`, so every query sees the latest committed
 * snapshot and can never write.
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";

interface PoolQuery {
  readonly sql: string;
  readonly params: ReadonlyArray<string | number | null>;
}

let db: Database.Database | null = null;
try {
  const opened = new Database((workerData as { dbPath: string }).dbPath, {
    readonly: true,
    fileMustExist: true,
  });
  db = opened;
  opened.pragma("query_only = ON");
  try {
    sqliteVec.load(opened);
  } catch {
    // FTS/adapter_state reads do not need the vec extension; a load failure
    // must not fail the read.
  }
  parentPort!.on("message", (msg: PoolQuery) => {
    try {
      const rows = db!
        .prepare<unknown[], Record<string, unknown>>(msg.sql)
        .all(...([...msg.params] as unknown[]));
      parentPort!.postMessage({ rows });
    } catch (e) {
      parentPort!.postMessage({ error: e instanceof Error ? e.message : String(e) });
    }
  });
} catch (e) {
  // Open failed: answer every query with the same error (parent replaces the
  // slot on the first failure, so this only fires while draining).
  const error = e instanceof Error ? e.message : String(e);
  parentPort!.on("message", () => {
    parentPort!.postMessage({ error });
  });
}
