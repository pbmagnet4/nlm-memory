/**
 * T3358 shared off-loop read: runs one SQL SELECT on a one-shot read-only
 * worker (see sqlite-read-worker.ts) when the handle is file-backed, and
 * inline when it is not (`:memory:`, anonymous — a second connection cannot
 * see it). Result shapes are identical either way: the worker runs the same
 * SQL with the same params and returns the same rows.
 *
 * Lane budgets keep working: callers race this promise under RequestBudget
 * (which rejects on lane abort), and the worker call itself is bounded by
 * `timeoutMs` plus an optional AbortSignal that rejects promptly while still
 * terminating the worker.
 */

import type Database from "better-sqlite3";
import { fileBackedDbPath, runOneShotWorker } from "./one-shot-worker.js";

export type ReadOnlyParams = ReadonlyArray<string | number | null>;

type ReadReply = { readonly rows: ReadonlyArray<unknown> } | { readonly error: string };

export interface ReadOffLoopOptions {
  readonly label: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Default bound for one off-loop read; the auto backstops cover a miss. */
export const READ_OFFLOOP_TIMEOUT_MS = 30_000;

export async function queryReadonly<T>(
  dbPath: string,
  sql: string,
  params: ReadOnlyParams,
  opts: ReadOffLoopOptions,
): Promise<ReadonlyArray<T>> {
  return runOneShotWorker<ReadReply, ReadonlyArray<T>>(import.meta.url, {
    entryFile: "./sqlite-read-worker.js",
    workerData: { dbPath, sql, params: [...params] },
    label: opts.label,
    timeoutMs: opts.timeoutMs ?? READ_OFFLOOP_TIMEOUT_MS,
    ...(opts.signal ? { signal: opts.signal } : {}),
    reply: (message) => {
      if ("error" in message) throw new Error(message.error);
      return message.rows as ReadonlyArray<T>;
    },
  });
}

/**
 * Same as queryReadonly but from a live handle: file-backed handles go to
 * the worker, `:memory:`/anonymous handles run inline (same SQL, same rows).
 */
export async function queryDbReadonly<T>(
  db: Database.Database,
  sql: string,
  params: ReadOnlyParams,
  opts: ReadOffLoopOptions,
): Promise<ReadonlyArray<T>> {
  const dbPath = fileBackedDbPath(db);
  if (dbPath === null) {
    return db.prepare<unknown[], T>(sql).all(...([...params] as unknown[]));
  }
  return queryReadonly<T>(dbPath, sql, params, opts);
}
