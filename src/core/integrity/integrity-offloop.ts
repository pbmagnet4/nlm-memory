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
 * the scheduler. The worker spawn/timeout/termination lifecycle is shared
 * with the dedup sampler (storage/one-shot-worker.ts).
 */

import type Database from "better-sqlite3";
import { runCheapChecksOnSqlite, type Violation } from "./check-invariants.js";
import { fileBackedDbPath, runOneShotWorker } from "@core/storage/one-shot-worker.js";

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

interface WorkerReply {
  readonly violations?: ReadonlyArray<Violation>;
  readonly error?: string;
}

/**
 * Run the cheap invariant sweep off the main thread when the database is
 * file-backed, otherwise run it directly on `db`. Resolves with violations;
 * worker-level failures (spawn/exit/error reply/timeout) reject so the
 * scheduler can log `[integrity] check error` and retry on the next tick's
 * cadence.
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
  return runOneShotWorker<WorkerReply, ReadonlyArray<Violation>>(import.meta.url, {
    entryFile: "./integrity-check-worker.js",
    workerData: { dbPath },
    label: "integrity check worker",
    timeoutMs: opts?.timeoutMs ?? INTEGRITY_WORKER_TIMEOUT_MS,
    reply: (message) => {
      if (message.error !== undefined) throw new Error(message.error);
      return message.violations ?? [];
    },
  });
}
