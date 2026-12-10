/**
 * T1770 shared lifecycle for one-shot SQLite worker threads.
 *
 * A read-only job that blocks the daemon's main JS loop spawns a worker that
 * opens its *own* read-only connection, answers once and is terminated. Both
 * users (the integrity sweep, the dedup sampler) need the same guarantees:
 * a handle a second connection cannot see (`:memory:`, anonymous) stays on
 * the caller's direct path, and a wedged worker can never stall the caller
 * forever because the deadline always settles the promise exactly once.
 */

import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type Database from "better-sqlite3";

/** True for SQLite in-memory names (`:memory:`, `file::memory:`, `?mode=memory`).
 *  Not for "": an empty input path is a config error and must fail to open. */
export function isMemoryDbPath(path: string): boolean {
  if (path === ":memory:") return true;
  if (!path.startsWith("file:")) return false;
  const [name, query = ""] = path.slice(5).split("?", 2);
  return name === ":memory:" || new URLSearchParams(query).get("mode") === "memory";
}

/** Absolute path of a file-backed handle, or null when a second connection
 *  cannot see it (`:memory:`, anonymous, or not written to disk yet). */
export function fileBackedDbPath(db: Database.Database): string | null {
  const name = (db as unknown as { name?: unknown }).name;
  // An anonymous temp handle reports name "": no second connection can see it.
  if (typeof name !== "string" || name === "" || isMemoryDbPath(name)) return null;
  if (!existsSync(name)) return null;
  return name;
}

/** Worker entry sitting next to the calling module: compiled `dist` hrefs
 *  load directly, `src` hrefs go through the tsx ESM loader. */
export function oneShotWorkerUrl(callerUrl: string, entryFile: string): URL {
  const entry = new URL(entryFile, callerUrl);
  if (!callerUrl.endsWith(".ts")) return entry;
  return new URL(`data:text/javascript,${encodeURIComponent(
    `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(callerUrl)}); const { register } = require('tsx/esm/api'); register(); await import(${JSON.stringify(entry.href.replace(/\.js$/, ".ts"))});`,
  )}`);
}

export interface OneShotWorkerSpec<TReply, R> {
  /** Worker entry file, resolved against `callerUrl`. */
  readonly entryFile: string;
  readonly workerData: unknown;
  /** Names this worker in the timeout/exit failures ("integrity check worker"). */
  readonly label: string;
  readonly timeoutMs: number;
  /** Maps the reply to the resolved value; throw (an error reply) to reject. */
  readonly reply: (message: TReply) => R;
  /** When aborted, reject promptly instead of waiting for the timeout. The
   *  worker is still terminated, so a slow lane degrades instead of blocking. */
  readonly signal?: AbortSignal;
}

/**
 * Spawn `entryFile`, wait for exactly one reply, terminate. Resolves with
 * `reply(message)`; rejects on a spawn failure, a worker error, an exit
 * before answering, a timeout, or a `reply` that throws. Never settles
 * twice: the first settlement clears the timer and the listeners, then
 * terminates the worker.
 */
export function runOneShotWorker<TReply, R>(
  callerUrl: string,
  spec: OneShotWorkerSpec<TReply, R>,
): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(oneShotWorkerUrl(callerUrl, spec.entryFile), { workerData: spec.workerData });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (): void => {
      settled = true;
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
      worker.removeAllListeners();
      void worker.terminate().catch(() => {});
    };
    const onAbort = (): void => {
      fail(spec.signal?.reason ?? new Error(`${spec.label} cancelled`));
    };
    const fail = (e: unknown): void => {
      if (settled) return;
      finish();
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    timer = setTimeout(() => fail(new Error(`${spec.label} timed out after ${spec.timeoutMs}ms`)), spec.timeoutMs);
    if (spec.signal?.aborted) {
      fail(spec.signal.reason ?? new Error(`${spec.label} cancelled`));
      return;
    }
    spec.signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (message: TReply) => {
      let value: R;
      try {
        value = spec.reply(message);
      } catch (e) {
        fail(e);
        return;
      }
      if (settled) return;
      finish();
      resolve(value);
    });
    worker.once("error", fail);
    worker.once("exit", (code) => fail(new Error(`${spec.label} exited before answering (code ${code})`)));
  });
}
