import { Worker } from "node:worker_threads";
import type { SearchOptions, SemanticNeighbor } from "@ports/session-store.js";
import type { FactEligibility, FactSemanticNeighbor } from "@ports/fact-store.js";
import type { WritingSampleHit } from "@ports/writing-sample-store.js";
import type { WritingSampleReadFilter } from "./sqlite-semantic-writing-samples.js";

export type SemanticRead = {
  readonly tenantId: string;
  readonly queryVector: Float32Array;
  readonly limit: number;
} & ({ readonly lane: "sessions"; readonly options?: SearchOptions } | { readonly lane: "facts"; readonly options?: FactEligibility }
  // The voice lane's filter carries the store-resolved install_scope, so the
  // worker never resolves a scope of its own (T2438).
  | { readonly lane: "writing-samples"; readonly options: WritingSampleReadFilter });
export type SemanticRows = readonly SemanticNeighbor[] | readonly FactSemanticNeighbor[] | readonly WritingSampleHit[];
interface Pending {
  readonly request: SemanticRead;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (rows: SemanticRows) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}
interface Slot {
  readonly worker: Worker;
  ready: boolean;
  startupTimer?: ReturnType<typeof setTimeout>;
  pending?: Pending | undefined;
  stopping?: Promise<number> | undefined;
}
type WorkerReply = { ready: true } | { rows?: SemanticRows; error?: string; sqlMs: number };

/** Only the measured vector reads leave the main connection. No SQL comes from callers. */
export class SqliteSemanticReader {
  private readonly slots = new Set<Slot>();
  private readonly queue: Pending[] = [];
  private closed = false;
  constructor(private readonly dbPath: string, private readonly onRead?: (lane: SemanticRead["lane"], sqlMs: number) => void) {}

  read(request: SemanticRead, signal?: AbortSignal): Promise<SemanticRows> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) return Promise.reject(new Error("semantic reader closed"));
    if (this.queue.length >= 8) return Promise.reject(new Error("semantic read queue full"));
    return new Promise((resolve, reject) => {
      const abort = () => {
        const queued = this.queue.indexOf(pending);
        if (queued >= 0) this.queue.splice(queued, 1);
        const slot = [...this.slots].find((s) => s.pending === pending);
        pending.cleanup();
        reject(new Error("semantic read cancelled"));
        if (slot) {
          slot.pending = undefined;
          if (slot.ready) this.stop(slot);
          this.drain();
        }
      };
      const pending: Pending = { request, signal, resolve, reject, cleanup: () => signal?.removeEventListener("abort", abort) };
      signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(pending);
      this.drain();
    });
  }
  private spawn(): Slot {
    const entry = new URL("./sqlite-semantic-worker.js", import.meta.url);
    const source = import.meta.url.endsWith(".ts");
    const url = source ? new URL(`data:text/javascript,${encodeURIComponent(
      `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)}); const { register } = require('tsx/esm/api'); register(); await import(${JSON.stringify(entry.href.replace(/\.js$/, ".ts"))});`,
    )}`) : entry;
    const slot: Slot = { worker: new Worker(url, { workerData: { dbPath: this.dbPath } }), ready: false };
    this.slots.add(slot);
    slot.startupTimer = setTimeout(() => {
      slot.pending?.cleanup();
      slot.pending?.reject(new Error("semantic worker startup timed out"));
      slot.pending = undefined;
      this.stop(slot);
    }, 30_000).unref();
    slot.worker.on("message", (reply: WorkerReply) => {
      if (slot.stopping) return;
      if ("ready" in reply) {
        clearTimeout(slot.startupTimer);
        slot.ready = true;
        this.dispatch(slot);
        return;
      }
      const pending = slot.pending;
      if (!pending) return;
      slot.pending = undefined;
      pending.cleanup();
      this.onRead?.(pending.request.lane, reply.sqlMs);
      if (reply.error) pending.reject(new Error(reply.error));
      else pending.resolve(reply.rows!);
      this.drain();
    });
    slot.worker.on("error", () => {
      slot.pending?.cleanup();
      slot.pending?.reject(new Error("semantic read worker failed"));
      slot.pending = undefined;
      this.stop(slot);
    });
    slot.worker.on("exit", () => {
      clearTimeout(slot.startupTimer);
      slot.pending?.cleanup();
      slot.pending?.reject(new Error("semantic read worker exited"));
      slot.pending = undefined;
      this.slots.delete(slot);
      this.drain();
    });
    return slot;
  }
  private stop(slot: Slot): void {
    clearTimeout(slot.startupTimer);
    slot.stopping ??= slot.worker.terminate();
  }
  private dispatch(slot: Slot): void {
    const pending = slot.pending;
    if (!pending || !slot.ready) return;
    try { slot.worker.postMessage(pending.request); }
    catch {
      pending.cleanup();
      pending.reject(new Error("semantic read dispatch failed"));
      slot.pending = undefined;
      this.stop(slot);
    }
  }
  private drain(): void {
    if (this.closed) return;
    while (this.queue.length) {
      let slot: Slot | undefined;
      try {
        slot = [...this.slots].find((s) => !s.pending && !s.stopping)
          ?? (this.slots.size < 2 ? this.spawn() : undefined);
      } catch {
        const failed = this.queue.shift()!;
        failed.cleanup();
        failed.reject(new Error("semantic worker startup failed"));
        continue;
      }
      if (!slot) return;
      slot.pending = this.queue.shift()!;
      this.dispatch(slot);
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const pending of this.queue.splice(0)) {
      pending.cleanup();
      pending.reject(new Error("semantic reader closed"));
    }
    await Promise.all([...this.slots].map(async (slot) => {
      slot.pending?.cleanup();
      slot.pending?.reject(new Error("semantic reader closed"));
      slot.pending = undefined;
      this.stop(slot);
      await slot.stopping;
    }));
  }
}
