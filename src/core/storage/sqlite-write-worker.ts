import { Worker } from "node:worker_threads";
import { oneShotWorkerUrl } from "./one-shot-worker.js";
import type { Fact } from "../../shared/types.js";
import type { IngestRecord, Supersedes } from "./sqlite-session-store.js";
import type { ResolvedRepositoryOrigin } from "./sqlite-property-store.js";

/**
 * T3401: single writer worker thread owning the scheduler write path.
 *
 * On RC15 the atomic insertSession transaction holds the loop 360-1441ms
 * for large production sessions (row + FTS trigger + facts + markers +
 * entities + edges + properties in one sync txn). No in-loop optimization
 * can bound that: FTS indexing is 1-8ms, entities/markers/edges/properties
 * are <=11ms, facts reach ~280ms cold on the largest sessions, and the rest
 * is transient I/O (cold cache, checkpoint, contention). So the txn — and
 * only it — runs on a dedicated worker thread that owns its own write
 * connection; the loop awaits the reply message instead of blocking on
 * disk. Per-chunk embedding writes stay on the loop: each is one small
 * bounded txn, unlike the O(session) insert.
 *
 * Ordering: the worker executes one message at a time, so concurrent
 * callers serialize exactly like the single-threaded loop did. Atomicity:
 * each op is one transaction on the worker connection (same code as the
 * inline path), and a worker crash rejects the in-flight op — the txn rolls
 * back, and the source-anchor contract retries the unchanged file.
 * WAL lets main-thread readers proceed while the worker writes.
 *
 * The worker connection sets a 30s busy_timeout (see the entry): it is the
 * second write connection in the process, so it waits out the main
 * connection's brief writes instead of failing with SQLITE_BUSY. The main
 * connection keeps no timeout (a timeout would block the loop): user-facing
 * writes route through this worker via call() — one writer, no contention —
 * while sweeps and classify persistence stay on the main connection and
 * retry on their next pass, as before.
 */
export interface InsertSessionWrite {
  readonly tenantId: string;
  readonly record: IngestRecord;
  readonly facts: readonly Fact[] | null;
  readonly supersedes: Supersedes | null;
  readonly propertyOrigin: ResolvedRepositoryOrigin;
  readonly durable: boolean;
}

/**
 * Env toggles the insert txn reads via process.env (property inference
 * lanes). Worker threads inherit a COPY of process.env at spawn, so a test
 * (or operator) that flips a toggle after boot would silently diverge from
 * the main thread. The facade snapshots these on every op and the entry
 * applies them before executing, so both threads always agree.
 */
const WRITER_ENV_KEYS = [
  "NLM_PROPERTY_ASSOCIATIONS",
  "NLM_PROPERTY_INFERENCE",
  "NLM_SESSION_PROPERTY_INFERENCE",
] as const;

export type WriterEnv = { readonly [K in (typeof WRITER_ENV_KEYS)[number]]?: string | undefined };

function snapshotWriterEnv(): WriterEnv {
  const env: Record<string, string | undefined> = {};
  for (const key of WRITER_ENV_KEYS) env[key] = process.env[key];
  return env as WriterEnv;
}

/**
 * Follow-up routing: user-facing SQLite writes that used to run on the main
 * connection now run here, because with the insert txn on this second
 * connection every main-connection write that collides with a large insert
 * fails immediately with SQLITE_BUSY. Each entry names the worker-side store
 * (or "actions" free functions) plus a method from its allowlist; the entry
 * runs the exact same store code on its own connection, in one txn, so
 * check-then-act methods keep their atomicity with no TOCTOU split.
 */
export type WriterCallTarget =
  | "sessions"
  | "facts"
  | "signals"
  | "workstreams"
  | "learners"
  | "nxtosStarts"
  | "actions"
  | "sources" | "providers" | "teamTokens" | "properties"
  | "classifierSettings" | "embedderSettings" | "dreamSettings" | "adapterState" | "embeddingConfig" | "exemplars" | "writingSamples";

export interface WriterCall {
  readonly store: WriterCallTarget;
  readonly method: string;
  readonly args: readonly unknown[];
}

type WritePayload =
  | ({ readonly type: "insertSession" } & InsertSessionWrite & { readonly env: WriterEnv })
  | ({ readonly type: "call" } & WriterCall & { readonly env: WriterEnv })
  | { readonly type: "ping" };

interface QueuedOp {
  readonly payload: WritePayload;
  readonly resolve: (value?: unknown) => void;
  readonly reject: (err: Error) => void;
}

type WriteReply =
  | { readonly id: number; readonly ok: true; readonly value?: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string };

export class SqliteWriteWorker {
  private worker?: Worker | undefined;
  private nextId = 1;
  private inflight?: { readonly id: number; readonly resolve: (value?: unknown) => void; readonly reject: (err: Error) => void } | undefined;
  private readonly queue: QueuedOp[] = [];
  private closed = false;

  constructor(
    private readonly dbPath: string,
    private readonly migrationsDir: string,
  ) {}

  /** Run insertSession's atomic txn on the writer thread. Serialized with all other ops. */
  async insertSession(op: InsertSessionWrite): Promise<void> {
    await this.enqueue({ type: "insertSession", ...op, env: snapshotWriterEnv() });
  }

  /**
   * Run one user-facing store write on the writer thread and return its
   * value. Serialized with inserts: no SQLITE_BUSY, no loop block.
   */
  call<T>(store: WriterCallTarget, method: string, args: readonly unknown[]): Promise<T> {
    return this.enqueue({ type: "call", store, method, args, env: snapshotWriterEnv() }) as Promise<T>;
  }

  /** Boot the worker and open its connection now (daemon start); best-effort. */
  async warmup(): Promise<void> {
    try {
      this.spawn();
      await this.ping();
    } catch (e) {
      console.error(`[storage] write worker warmup failed, first write boots lazily: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = this.inflight;
    this.inflight = undefined;
    const queued = this.queue.splice(0);
    const worker = this.worker;
    this.worker = undefined;
    pending?.reject(new Error("write worker closed"));
    for (const q of queued) q.reject(new Error("write worker closed"));
    await worker?.terminate();
  }

  private enqueue(payload: WritePayload): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("write worker closed"));
    return new Promise<unknown>((resolve, reject) => {
      this.queue.push({ payload, resolve, reject });
      this.drain();
    });
  }

  private async ping(): Promise<void> {
    // A no-op round trip that forces boot + open before the first real write.
    await this.enqueue({ type: "ping" });
  }

  private spawn(): Worker {
    const existing = this.worker;
    if (existing) return existing;
    const url = oneShotWorkerUrl(import.meta.url, "./sqlite-write-worker-entry.js");
    const worker = new Worker(url, { workerData: { dbPath: this.dbPath, migrationsDir: this.migrationsDir } });
    worker.on("message", (reply: WriteReply) => {
      const current = this.inflight;
      if (!current || current.id !== reply.id) return;
      this.inflight = undefined;
      if (reply.ok) current.resolve(reply.value);
      else current.reject(new Error(reply.error));
      this.drain();
    });
    const fail = (err: Error): void => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      const current = this.inflight;
      this.inflight = undefined;
      current?.reject(err);
      // The next op respawns lazily via drain(); the failed txn (if any)
      // rolled back with the dead thread, so retrying is safe.
      this.drain();
    };
    worker.on("error", fail);
    worker.on("exit", (code) => {
      if (this.worker !== worker) return;
      fail(new Error(`write worker exited unexpectedly (code ${code})`));
    });
    this.worker = worker;
    return worker;
  }

  private drain(): void {
    if (this.closed || this.inflight) return;
    const next = this.queue.shift();
    if (!next) return;
    const worker = this.spawn();
    const id = this.nextId++;
    this.inflight = { id, resolve: next.resolve, reject: next.reject };
    worker.postMessage({ id, op: next.payload.type, payload: next.payload });
  }
}
