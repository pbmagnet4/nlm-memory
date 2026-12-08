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
import { OpenCodeAdapter } from "../../../../src/core/adapters/opencode.js";

const state = vi.hoisted(() => ({ failInQueries: false, maxInParams: 0, calls: 0 }));

vi.mock("../../../../src/core/storage/sqlite-read-offloop.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../../src/core/storage/sqlite-read-offloop.js")>();
  return {
    ...mod,
    queryReadonly: async (dbPath: string, sql: string, params: unknown[], opts: unknown) => {
      state.calls += 1;
      if (typeof sql === "string" && sql.includes("WHERE id IN")) {
        state.maxInParams = Math.max(state.maxInParams, params.length);
        if (state.failInQueries) throw new Error("synthetic worker hiccup");
      }
      return mod.queryReadonly(dbPath, sql, params as never, opts as never);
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
    state.failInQueries = false;
    state.maxInParams = 0;
    state.calls = 0;
  });

  afterEach(() => {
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

  it("falls back to per-source stat when a chunk round-trip fails", async () => {
    const sources = seed(5);
    // Every IN-list round-trip throws, so only a per-source fallback answers.
    state.failInQueries = true;
    const batched = await adapter.statMany!(sources);
    expect(batched.size).toBe(sources.length);
    for (const s of sources) {
      expect(batched.get(s)).toEqual(adapter.stat(s));
    }
  });
});
