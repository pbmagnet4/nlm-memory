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
export type SemanticWorkerRequest = SemanticRead | { readonly lane: "warmup" };
export type SemanticRows = readonly SemanticNeighbor[] | readonly FactSemanticNeighbor[] | readonly WritingSampleHit[];
interface Pending {
  readonly request: SemanticWorkerRequest;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (rows: SemanticRows) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}
interface Slot { readonly worker: Worker; pending?: Pending | undefined; stopping?: Promise<number> | undefined }

/** Only the measured vector reads leave the main connection. No SQL comes from callers. */
const LIVE_WORKERS = 2;
const MAX_THREADS = 4;

export class SqliteSemanticReader {
  private readonly slots = new Set<Slot>();
  private readonly queue: Pending[] = [];
  private closed = false;
  constructor(private readonly dbPath: string, private readonly onRead?: (lane: SemanticRead["lane"], sqlMs: number) => void) {}

  read(request: SemanticRead, signal?: AbortSignal): Promise<SemanticRows> {
    return this.enqueue(request, signal);
  }

  /** Boots both workers before serving, waiting at most 5s for them. Each
   *  probe has its own 30s abort, independent of the other: a slow boot (load,
   *  cold page cache) still finishes and then serves reads, while a probe that
   *  never answers is terminated like any hung read, so it cannot hold a worker
   *  slot forever. One probe failing never cancels the other. */
  async warmup(): Promise<void> {
    const probes = [0, 1].map(() => {
      const controller = new AbortController();
      const bound = setTimeout(() => controller.abort(), 30_000);
      return this.enqueue({ lane: "warmup" }, controller.signal).finally(() => clearTimeout(bound));
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 5_000); });
    try {
      const outcome = await Promise.race([Promise.allSettled(probes), timeout]);
      if (outcome === "timeout") {
        for (const p of probes) p.catch(() => {});
        throw new Error("semantic reader warmup timed out after 5000ms; workers keep booting (30s bound)");
      }
      const failed = outcome.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length === outcome.length) throw failed[0]!.reason;
    } finally {
      clearTimeout(timer);
    }
  }

  private enqueue(request: SemanticWorkerRequest, signal?: AbortSignal): Promise<SemanticRows> {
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
        if (slot) { slot.pending = undefined; this.stop(slot); }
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
    const slot: Slot = { worker: new Worker(url, { workerData: { dbPath: this.dbPath } }) };
    this.slots.add(slot);
    slot.worker.on("message", (reply: { rows?: SemanticRows; error?: string; sqlMs: number }) => {
      const pending = slot.pending;
      if (!pending || slot.stopping) return;
      slot.pending = undefined;
      pending.cleanup();
      if (pending.request.lane !== "warmup") this.onRead?.(pending.request.lane, reply.sqlMs);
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
      slot.pending?.cleanup();
      slot.pending?.reject(new Error("semantic read worker exited"));
      slot.pending = undefined;
      this.slots.delete(slot);
      this.drain();
    });
    return slot;
  }
  /** Up to LIVE_WORKERS serving workers. A stopping worker whose terminate
   *  hangs no longer counts against that (it pinned the pool: T3538 review),
   *  but every thread, stopping or not, counts against MAX_THREADS, so hung
   *  native threads stay bounded. */
  private spawnIfAllowed(): Slot | undefined {
    const live = [...this.slots].filter((s) => !s.stopping).length;
    return live < LIVE_WORKERS && this.slots.size < MAX_THREADS ? this.spawn() : undefined;
  }
  private stop(slot: Slot): void {
    slot.stopping ??= slot.worker.terminate();
  }
  private drain(): void {
    if (this.closed) return;
    while (this.queue.length) {
      let slot: Slot | undefined;
      try {
        slot = [...this.slots].find((s) => !s.pending && !s.stopping) ?? this.spawnIfAllowed();
      } catch {
        const failed = this.queue.shift()!;
        failed.cleanup();
        failed.reject(new Error("semantic worker startup failed"));
        continue;
      }
      if (!slot) return;
      const pending = this.queue.shift()!;
      slot.pending = pending;
      try { slot.worker.postMessage(pending.request); }
      catch {
        pending.cleanup();
        pending.reject(new Error("semantic read dispatch failed"));
        slot.pending = undefined;
        this.stop(slot);
      }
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
