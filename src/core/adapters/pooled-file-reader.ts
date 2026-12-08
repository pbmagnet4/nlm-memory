import { statSync } from "node:fs";
import { SqliteReadPool } from "@core/storage/sqlite-read-pool.js";
import type { ReadOnlyParams } from "@core/storage/sqlite-read-offloop.js";

/** dev:ino identity of a file, or "missing" when it cannot be statted. */
function fileIdentity(path: string): string {
  try {
    const st = statSync(path);
    return `${st.dev}:${st.ino}`;
  } catch {
    return "missing";
  }
}

/**
 * T3363: one persistent read-only worker per adapter-owned SQLite file
 * (opencode.db, hermes state.db) instead of a one-shot spawn per statMany
 * call (~180ms a spawn; a tick issues one or two). Warm reuse is a message
 * round-trip, same as the shared storage pool — which cannot serve these
 * files because pool workers bind their dbPath at construction.
 *
 * Identity guard: a worker holds its file handle, so a replaced path (new
 * inode) would read stale. The identity is rechecked per call and the pool
 * is rebuilt on change, preserving one-shot open-fresh semantics. Lifetime
 * is the owner's (adapters are process singletons in the daemon), same as
 * the warmed storage pools; a replaced file fails only the in-flight call
 * and callers already degrade per chunk (opencode) or per pass (hermes).
 */
export class PooledFileReader {
  private pool: SqliteReadPool | undefined;
  private identity: string | undefined;
  private closed = false;

  constructor(
    private readonly dbPath: string,
    private readonly maxSlots = 1,
  ) {}

  async query<T>(
    sql: string,
    params: ReadOnlyParams,
    opts: { label: string; timeoutMs?: number },
  ): Promise<ReadonlyArray<T>> {
    if (this.closed) throw new Error(`PooledFileReader for ${this.dbPath} is closed`);
    const identity = fileIdentity(this.dbPath);
    if (!this.pool || this.identity !== identity) {
      void this.pool?.close().catch(() => {});
      this.pool = new SqliteReadPool(this.dbPath, this.maxSlots);
      this.identity = identity;
    }
    return this.pool.query<T>(sql, params, { label: opts.label, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
  }

  /** Terminate the worker; later queries reject instead of reopening it. */
  async close(): Promise<void> {
    this.closed = true;
    const pool = this.pool;
    this.pool = undefined;
    this.identity = undefined;
    if (pool) await pool.close();
  }
}
