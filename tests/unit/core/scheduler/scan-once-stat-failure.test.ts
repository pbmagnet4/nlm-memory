import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { promises as fsPromises } from "node:fs";
import type { Pool } from "pg";
import { StatManyPartialFailure } from "../../../../src/ports/transcript-adapter.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { scanOnce, scanOncePg } from "../../../../src/core/scheduler/scan-once.js";
import type { SessionChunk, SourceStat, TranscriptAdapter } from "../../../../src/ports/transcript-adapter.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");
const OLD = Date.now() - 60 * 60 * 1000;

/** Sources whose name contains "busy" throw from stat, like a locked DB. */
class BusyStatAdapter implements TranscriptAdapter {
  readonly name = "busy-db";
  readonly runtimeVersion = "test";
  readonly transcriptKind = "claude-code";
  constructor(private readonly sources: string[]) {}
  detect() {
    return { adapterName: this.name, enabled: true, path: "", hint: null };
  }
  async discover(): Promise<string[]> {
    return this.sources;
  }
  stat(source: string): SourceStat {
    if (source.includes("busy")) throw new Error("database is locked");
    return { mtimeMs: OLD, size: 10 };
  }
  async parseSession(sourcePath: string): Promise<SessionChunk | null> {
    return {
      id: sourcePath, runtime: "claude-code", runtimeSessionId: sourcePath, sourcePath,
      startedAt: "2026-05-19T10:00:00Z", endedAt: "2026-05-19T10:30:00Z", durationMin: 30,
      turnCount: 1, byteRange: [0, 10] as const, projectDir: "p", gitBranch: "main", text: "body", label: "",
    };
  }
}

describe("scanOnce stat failures", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-stat-"));
    storage = SqliteStorage.create({ dbPath: join(tmp, "t.db"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    writeFileSync(join(tmp, "x"), "x");
    utimesSync(join(tmp, "x"), OLD / 1000, OLD / 1000);
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("skips the failing sources, scans the rest, logs once per tick, records no state", async () => {
    const db = storage.sessions.rawDb();
    const logs: string[] = [];
    const adapter = new BusyStatAdapter(["busy-1", "ok-1", "busy-2", "ok-2"]);
    const results = await scanOnce(adapter, 15, db, Date.now(), (m) => logs.push(m));
    expect(results.map((r) => r.chunk.sourcePath)).toEqual(["ok-1", "ok-2"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("busy-db");
    expect(logs[0]).toContain("2 source(s)");
    const rows = db.prepare("SELECT source_path FROM adapter_state WHERE adapter_name = ?").all("busy-db");
    expect(rows).toEqual([]);
  });
});

describe("pending stat retries", () => {
  it.each([false, true])("retries a first sighting after transient stat failure (PG: %s)", async (pg) => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-first-sighting-"));
    const storage = SqliteStorage.create({ dbPath: join(dir, "t.db"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const path = join(dir, "source");
      let discover = true;
      let fail = true;
      const adapter = new BusyStatAdapter([]);
      Object.assign(adapter, {
        discover: async () => discover ? [path] : [],
        stat: () => { if (fail) throw new Error("busy"); return { mtimeMs: OLD, size: 10 }; },
      });
      const pending = new Set<string>();
      const run = () => pg
        ? scanOncePg(adapter, 15, { query: async () => ({ rows: [] }) } as unknown as Pool, Date.now(), () => {}, {}, { since: new Date(), pruneUnchangedDirs: true }, pending)
        : scanOnce(adapter, 15, storage.sessions.rawDb(), Date.now(), () => {}, {}, { since: new Date(), pruneUnchangedDirs: true }, undefined, undefined, pending);
      expect(await run()).toEqual([]);
      expect(pending.has(path)).toBe(true);
      discover = false;
      fail = false;
      expect((await run()).map((r) => r.chunk.sourcePath)).toContain(path);
    } finally {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("forgets a pending source when adapter stat returns null (PG: %s)", async (pg) => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-gone-"));
    const storage = SqliteStorage.create({ dbPath: join(dir, "t.db"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const adapter = new BusyStatAdapter([]);
      Object.assign(adapter, { stat: () => null });
      const pending = new Set(["gone"]);
      if (pg) await scanOncePg(adapter, 15, { query: async () => ({ rows: [] }) } as unknown as Pool, Date.now(), () => {}, {}, { since: new Date(), pruneUnchangedDirs: true }, pending);
      else await scanOnce(adapter, 15, storage.sessions.rawDb(), Date.now(), () => {}, {}, { since: new Date(), pruneUnchangedDirs: true }, undefined, undefined, pending);
      expect(pending.size).toBe(0);
    } finally {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("drops sparse and permanently failing pending paths (PG: %s)", async (pg) => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-permanent-"));
    const storage = SqliteStorage.create({ dbPath: join(dir, "t.db"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    const pending = new Set(["sparse"]);
    const logs: string[] = [];
    const adapter = new BusyStatAdapter([]);
    const run = () => pg
      ? scanOncePg(adapter, 15, { query: async () => ({ rows: [] }) } as unknown as Pool, Date.now(), (m) => logs.push(m), {}, { since: new Date() }, pending)
      : scanOnce(adapter, 15, storage.sessions.rawDb(), Date.now(), (m) => logs.push(m), {}, { since: new Date() }, undefined, undefined, pending);
    try {
      Object.assign(adapter, { statMany: async () => new Map() });
      await run();
      expect(pending.size).toBe(0);
      pending.add("denied");
      Object.assign(adapter, { statMany: undefined, stat: undefined });
      const spy = vi.spyOn(fsPromises, "stat").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
      try {
        await run(); await run();
        expect(pending.has("denied")).toBe(true);
        await run();
        expect(pending.has("denied")).toBe(false);
        expect(logs.filter((m) => m.includes("denied") && m.includes("EACCES"))).toHaveLength(1);
      } finally { spy.mockRestore(); }
    } finally { await storage.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(["total", "partial", "adapter", "busy", "missing", "explicit missing"])("handles %s on SQLite and PG", async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-pending-"));
    const storage = SqliteStorage.create({ dbPath: join(dir, "t.db"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      for (const pg of [false, true]) {
        const path = join(dir, "source");
        writeFileSync(path, "x");
        utimesSync(path, OLD / 1000, OLD / 1000);
        const pending = new Set([path]);
        let fail = true;
        const adapter = new BusyStatAdapter([]);
        if (mode === "total" || mode === "partial" || mode === "explicit missing") {
          Object.assign(adapter, { statMany: async () => {
            if (!fail) return new Map([[path, { mtimeMs: OLD, size: 10 }]]);
            if (mode === "total") throw new Error("busy");
            if (mode === "partial") throw new StatManyPartialFailure([path], new Map(), "busy");
            return new Map([[path, null]]);
          } });
        } else if (mode === "adapter") {
          Object.assign(adapter, { stat: () => { if (fail) throw new Error("busy"); return { mtimeMs: OLD, size: 10 }; } });
        } else {
          Object.assign(adapter, { stat: undefined });
          if (mode === "missing") rmSync(path);
        }
        const spy = mode === "busy" ? vi.spyOn(fsPromises, "stat").mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" })) : undefined;
        const run = () => pg
          ? scanOncePg(adapter, 15, { query: async () => ({ rows: [] }) } as unknown as Pool, Date.now(), () => {}, {}, { since: new Date(), pruneUnchangedDirs: true }, pending)
          : scanOnce(adapter, 15, storage.sessions.rawDb(), Date.now(), () => {}, {}, { since: new Date(), pruneUnchangedDirs: true }, undefined, undefined, pending);
        expect(await run()).toEqual([]);
        expect(pending.has(path)).toBe(!["missing", "explicit missing"].includes(mode));
        spy?.mockRestore();
        if (pending.has(path)) {
          fail = false;
          expect((await run()).map((r) => r.chunk.sourcePath)).toContain(path);
        }
      }
    } finally {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
