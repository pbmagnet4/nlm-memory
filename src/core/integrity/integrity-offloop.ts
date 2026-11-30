/**
 * T1770 off-loop entry point for the daily scheduler integrity sweep.
 *
 * File-backed SQLite databases run `runCheapChecksOnSqlite` in a one-shot
 * worker thread over a separate read-only connection, so the sweep's
 * synchronous SQLite work leaves the main event loop free. In-memory
 * databases (`:memory:`) cannot be opened from a second connection, so
 * they keep the existing direct path — this is also the path unit tests
 * with a throwing in-memory stub exercise.
 *
 * PG is untouched: the scheduler only calls this on the SQLite branch.
 * The wrapper never writes; cadence (24 h marker) and logging stay in
 * the scheduler.
 */

import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type Database from "better-sqlite3";
import { runCheapChecksOnSqlite, type Violation } from "./check-invariants.js";

function fileBackedDbPath(db: Database.Database): string | null {
  const name = (db as unknown as { name?: unknown }).name;
  if (typeof name !== "string" || name === "" || name === ":memory:") return null;
  if (!existsSync(name)) return null;
  return name;
}

function workerUrl(): URL {
  const entry = new URL("./integrity-check-worker.js", import.meta.url);
  const source = import.meta.url.endsWith(".ts");
  if (!source) return entry;
  return new URL(`data:text/javascript,${encodeURIComponent(
    `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)}); const { register } = require('tsx/esm/api'); register(); await import(${JSON.stringify(entry.href.replace(/\.js$/, ".ts"))});`,
  )}`);
}

/**
 * Run the cheap invariant sweep off the main thread when the database is
 * file-backed, otherwise run it directly on `db`. Resolves with violations;
 * worker-level failures (spawn/exit/error reply) reject so the scheduler
 * can log `[integrity] check error` and retry on the next tick's cadence.
 */
export function runCheapChecksOffLoop(db: Database.Database): Promise<ReadonlyArray<Violation>> {
  const dbPath = fileBackedDbPath(db);
  if (dbPath === null) {
    return Promise.resolve(runCheapChecksOnSqlite(db));
  }
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(workerUrl(), { workerData: { dbPath } });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const done = () => {
      void worker.terminate();
    };
    worker.once("message", (reply: { violations?: ReadonlyArray<Violation>; error?: string }) => {
      done();
      if (reply.error !== undefined) {
        reject(new Error(reply.error));
        return;
      }
      resolve(reply.violations ?? []);
    });
    worker.once("error", (err) => {
      done();
      reject(err);
    });
    worker.once("exit", (code) => {
      done();
      reject(new Error(`integrity check worker exited before answering (code ${code})`));
    });
  });
}
