/**
 * T3358 pooled off-loop reads: persistent read-only workers (see
 * sqlite-read-pool-worker.ts) shared by every recall/health query against
 * one database file. One-shot workers pay a spawn plus a tsx compile per
 * query; under full-suite load that pushed recall lanes past their budgets
 * (fault-injection <250ms, recall_context 1500ms). The pool boots one worker
 * per slot once and reuses it, so a query is a message round-trip.
 *
 * Semantics match the one-shot path exactly: same SQL, same params, same
 * rows; each query runs outside any explicit transaction and sees the latest
 * committed snapshot. Shape mirrors SqliteSemanticReader: at most two slots,
 * a bounded queue, abort terminates the slot, and close() settles everything.
 */

import { Worker } from "node:worker_threads";
import { oneShotWorkerUrl } from "./one-shot-worker.js";
import type { ReadOnlyParams } from "./sqlite-read-offloop.js";

export interface PooledQueryOptions {
  readonly label: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Upper bound for one pooled round-trip; the auto backstops cover a miss. */
export const READ_POOL_TIMEOUT_MS = 30_000;

/** Queries waiting while both slots are busy; past this the caller degrades. */
export const READ_POOL_MAX_QUEUE = 32;

interface Pending {
  readonly sql: string;
  readonly params: ReadOnlyParams;
  readonly label: string;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (rows: ReadonlyArray<never>) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  startedAt: number;
}

interface Slot {
  readonly worker: Worker;
  pending?: Pending | undefined;
  stopping?: Promise<number> | undefined;
}

type PoolReply = { readonly rows?: ReadonlyArray<unknown>; readonly error?: string };

export class SqliteReadPool {
  private readonly slots = new Set<Slot>();
  private readonly queue: Pending[] = [];
  private closed = false;

  constructor(
    private readonly dbPath: string,
    private readonly maxSlots = 2,
    private readonly onQuery?: (label: string, sqlMs: number) => void,
  ) {}

  query<T>(sql: string, params: ReadOnlyParams, opts: PooledQueryOptions): Promise<ReadonlyArray<T>> {
    if (this.closed) return Promise.reject(new Error("read pool closed"));
    if (opts.signal?.aborted) return Promise.reject(opts.signal.reason);
    if (this.queue.length >= READ_POOL_MAX_QUEUE) {
      return Promise.reject(new Error(`${opts.label}: read pool queue full`));
    }
    return new Promise<ReadonlyArray<T>>((resolve, reject) => {
      const timeoutMs = opts.timeoutMs ?? READ_POOL_TIMEOUT_MS;
      const pending: Pending = {
        sql,
        params,
        label: opts.label,
        signal: opts.signal,
        resolve: resolve as (rows: ReadonlyArray<never>) => void,
        reject,
        cleanup: () => {
          if (pending.timer !== undefined) clearTimeout(pending.timer);
          pending.timer = undefined;
          opts.signal?.removeEventListener("abort", abort);
        },
        timer: undefined,
        startedAt: 0,
      };
      const abort = (): void => {
        const queued = this.queue.indexOf(pending);
        if (queued >= 0) this.queue.splice(queued, 1);
        const slot = [...this.slots].find((s) => s.pending === pending);
        pending.cleanup();
        reject(pending.signal?.reason ?? new Error(`${pending.label} cancelled`));
        if (slot) {
          slot.pending = undefined;
          void this.stop(slot);
        }
      };
      pending.timer = setTimeout(() => {
        const queued = this.queue.indexOf(pending);
        if (queued >= 0) this.queue.splice(queued, 1);
        const slot = [...this.slots].find((s) => s.pending === pending);
        pending.cleanup();
        reject(new Error(`${pending.label} timed out after ${timeoutMs}ms`));
        if (slot) {
          slot.pending = undefined;
          void this.stop(slot);
        }
      }, timeoutMs);
      opts.signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(pending);
      this.drain();
    });
  }

  private spawn(): Slot {
    const url = oneShotWorkerUrl(import.meta.url, "./sqlite-read-pool-worker.js");
    const worker = new Worker(url, { workerData: { dbPath: this.dbPath } });
    // Workers stay referenced: an unref'd worker lets the process exit while
    // the thread is still inside native better-sqlite3, which aborts the
    // process (vitest "Worker exited unexpectedly"). Every owner — daemon,
    // CLI, adapter, test — must call close(); close() terminates eagerly.
    // (better-sqlite3 <13.0.2 could abort on terminate-during-call, fixed
    // upstream in v13.0.2 for issue #1507; the pin plus close discipline
    // keeps teardown deterministic regardless.)
    const slot: Slot = { worker };
    this.slots.add(slot);
    slot.worker.on("message", (reply: PoolReply) => {
      const pending = slot.pending;
      if (!pending || slot.stopping) return;
      slot.pending = undefined;
      pending.cleanup();
      this.onQuery?.(pending.label, performance.now() - pending.startedAt);
      if (reply.error !== undefined) pending.reject(new Error(reply.error));
      else pending.resolve((reply.rows ?? []) as ReadonlyArray<never>);
      this.drain();
    });
    slot.worker.on("error", () => {
      slot.pending?.cleanup();
      slot.pending?.reject(new Error("read pool worker failed"));
      slot.pending = undefined;
      void this.stop(slot);
    });
    slot.worker.on("exit", () => {
      slot.pending?.cleanup();
      slot.pending?.reject(new Error("read pool worker exited"));
      slot.pending = undefined;
      this.slots.delete(slot);
      this.drain();
    });
    return slot;
  }

  private stop(slot: Slot): Promise<number> {
    slot.stopping ??= slot.worker.terminate().finally(() => {
      this.slots.delete(slot);
    });
    return slot.stopping;
  }

  private drain(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      const pending = this.queue[0]!;
      if (pending.signal?.aborted) {
        this.queue.shift();
        pending.cleanup();
        pending.reject(pending.signal.reason ?? new Error(`${pending.label} cancelled`));
        continue;
      }
      let slot: Slot | undefined;
      try {
        slot =
          [...this.slots].find((s) => !s.pending && !s.stopping) ??
          (this.slots.size < this.maxSlots ? this.spawn() : undefined);
      } catch (error) {
        this.queue.shift();
        pending.cleanup();
        pending.reject(new Error(`${pending.label}: read pool worker startup failed: ${String(error)}`));
        continue;
      }
      if (!slot) return;
      this.queue.shift();
      slot.pending = pending;
      pending.startedAt = performance.now();
      try {
        slot.worker.postMessage({ sql: pending.sql, params: [...pending.params] });
      } catch {
        pending.cleanup();
        pending.reject(new Error(`${pending.label}: read pool dispatch failed`));
        slot.pending = undefined;
        void this.stop(slot);
      }
    }
  }

  /**
   * Boot every slot before serving: the first query must not pay worker
   * startup (thread spawn plus tsx compile under vitest, seconds on a loaded
   * host) inside a request budget. Resolves when each slot answered once.
   */
  async warmup(): Promise<void> {
    if (this.closed) return;
    await Promise.all(
      Array.from({ length: this.maxSlots }, (_, i) =>
        this.query<{ one: number }>("SELECT 1 AS one", [], { label: `read pool warmup ${i}` }),
      ),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const pending of this.queue.splice(0)) {
      pending.cleanup();
      pending.reject(new Error("read pool closed"));
    }
    await Promise.all(
      [...this.slots].map(async (slot) => {
        slot.pending?.cleanup();
        slot.pending?.reject(new Error("read pool closed"));
        slot.pending = undefined;
        await this.stop(slot);
      }),
    );
  }
}
