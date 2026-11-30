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

/** Bounded worker deadline. The sweep measures ~1.6 s cold on a
 *  representative corpus, so 30 s (the classifier/gate default) leaves ample
 *  headroom while guaranteeing a wedged worker can never stall the tick
 *  forever — on timeout the scheduler logs `[integrity] check error` and the
 *  24 h marker stays unstamped, so the next tick retries. */
export const INTEGRITY_WORKER_TIMEOUT_MS = 30_000;

export interface IntegrityOffLoopOptions {
  /** Override for tests. Defaults to INTEGRITY_WORKER_TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

/**
 * Run the cheap invariant sweep off the main thread when the database is
 * file-backed, otherwise run it directly on `db`. Resolves with violations;
 * worker-level failures (spawn/exit/error reply/timeout) reject so the
 * scheduler can log `[integrity] check error` and retry on the next tick's
 * cadence. Exactly one settlement wins; the timer and listeners are removed
 * and the worker terminated on the first settlement.
 */
export function runCheapChecksOffLoop(
  db: Database.Database,
  opts?: IntegrityOffLoopOptions,
): Promise<ReadonlyArray<Violation>> {
  const dbPath = fileBackedDbPath(db);
  if (dbPath === null) {
    try {
      return Promise.resolve(runCheapChecksOnSqlite(db));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
  const timeoutMs = opts?.timeoutMs ?? INTEGRITY_WORKER_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(workerUrl(), { workerData: { dbPath } });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeAllListeners();
      fn();
      void worker.terminate().catch(() => {});
    };
    timer = setTimeout(() => {
      settle(() => reject(new Error(`integrity check worker timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
    worker.once("message", (reply: { violations?: ReadonlyArray<Violation>; error?: string }) => {
      if (reply.error !== undefined) {
        settle(() => reject(new Error(reply.error)));
        return;
      }
      settle(() => resolve(reply.violations ?? []));
    });
    worker.once("error", (err) => {
      settle(() => reject(err));
    });
    worker.once("exit", (code) => {
      settle(() => reject(new Error(`integrity check worker exited before answering (code ${code})`)));
    });
  });
}
