/**
 * T3358 review finding 2: opencode statMany must chunk its IN list (<=500),
 * return an empty map for empty input, and fall back to per-source stat when
 * a chunk round-trip fails — instead of poisoning every source at once.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatManyPartialFailure } from "../../../../src/ports/transcript-adapter.js";
import { OpenCodeAdapter } from "../../../../src/core/adapters/opencode.js";
import type { ReadOnlyParams } from "../../../../src/core/storage/sqlite-read-offloop.js";

const state = vi.hoisted(() => ({ failInCalls: [] as number[], inCalls: 0, maxInParams: 0, calls: 0 }));

// T3363 moved the transport one layer down (statMany now goes through the
// adapter's PooledFileReader instead of queryReadonly directly). Observe and
// fault-inject at the new seam; the chunking and partial-failure contracts
// under test are unchanged.
vi.mock("../../../../src/core/adapters/pooled-file-reader.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../../src/core/adapters/pooled-file-reader.js")>();
  return {
    ...mod,
    PooledFileReader: class extends mod.PooledFileReader {
      override async query<T>(
        sql: string,
        params: ReadOnlyParams,
        opts: { label: string; timeoutMs?: number },
      ): Promise<ReadonlyArray<T>> {
        state.calls += 1;
        if (sql.includes("WHERE id IN")) {
          state.inCalls += 1;
          state.maxInParams = Math.max(state.maxInParams, params.length);
          if (state.failInCalls.includes(state.inCalls)) throw new Error("synthetic worker hiccup");
        }
        return super.query<T>(sql, params, opts);
      }
    },
  };
});

describe("OpenCodeAdapter.statMany hardening", () => {
  let dir: string;
  let dbPath: string;
  let adapter: OpenCodeAdapter;

  function seed(count: number): string[] {
    const db = new Database(dbPath);
    db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER);");
    const stmt = db.prepare("INSERT INTO session_v2 (id, time_updated) VALUES (?, ?)");
    const txn = db.transaction((n: number) => {
      for (let i = 0; i < n; i++) stmt.run(`s${i}`, 1000 + i);
    });
    txn(count);
    db.close();
    return Array.from({ length: count }, (_, i) => `${dbPath}::s${i}`);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nlm-opencode-statmany-"));
    dbPath = join(dir, "opencode.db");
    adapter = new OpenCodeAdapter({ dbPath });
    state.failInCalls = [];
    state.inCalls = 0;
    state.maxInParams = 0;
    state.calls = 0;
  });

  afterEach(async () => {
    // The pooled read worker from statMany would otherwise live for the
    // process (T3363 follow-up).
    await adapter.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns an empty map for empty input without throwing", async () => {
    seed(3);
    await expect(adapter.statMany!([])).resolves.toEqual(new Map());
    // No worker round-trip at all for empty input (not even the tables probe).
    expect(state.calls).toBe(0);
  });

  it("chunks the IN list and matches per-source stat", async () => {
    const sources = seed(600);
    const batched = await adapter.statMany!(sources);
    // 600 ids must never travel in one IN list (SQLite host-parameter
    // ceiling); two bounded chunks instead.
    expect(state.maxInParams).toBeGreaterThan(0);
    expect(state.maxInParams).toBeLessThanOrEqual(500);
    expect(batched.size).toBe(600);
    for (const s of sources) {
      expect(batched.get(s)).toEqual(adapter.stat(s));
    }
    expect(batched.get(`${dbPath}::s0`)).toEqual({ mtimeMs: 1000, size: 1000 });
    expect(batched.get(`${dbPath}::s599`)).toEqual({ mtimeMs: 1599, size: 1599 });
  });

  it("rejects with partial results when a later chunk fails, never stats on the loop", async () => {
    const sources = seed(600);
    // The second chunk's round-trip throws: no synchronous per-source stat
    // may run (that would reintroduce loop stalls), so the good chunk's
    // stats travel with the rejection instead.
    state.failInCalls = [2];
    const err: unknown = await adapter.statMany!(sources).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StatManyPartialFailure);
    const partial = err as StatManyPartialFailure;
    expect(partial.failedSources).toEqual(sources.slice(500));
    expect(partial.partial.size).toBe(500);
    for (const s of sources.slice(0, 500)) {
      expect(partial.partial.get(s)).toEqual(adapter.stat(s));
    }
    expect(partial.message).toContain("100 source(s)");
  });

  it("rejects with an empty partial when every chunk fails", async () => {
    const sources = seed(5);
    state.failInCalls = [1];
    const err: unknown = await adapter.statMany!(sources).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StatManyPartialFailure);
    const partial = err as StatManyPartialFailure;
    expect(partial.failedSources).toEqual(sources);
    expect(partial.partial.size).toBe(0);
  });
});
