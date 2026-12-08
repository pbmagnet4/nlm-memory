/** T3363: scanOnce serves its adapter_state read from a persistent pool. */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanOnce } from "../../../../src/core/scheduler/scan-once.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { SqliteReadPool } from "../../../../src/core/storage/sqlite-read-pool.js";
import type {
  SessionChunk,
  TranscriptAdapter,
} from "../../../../src/ports/transcript-adapter.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stubAdapter(path: string, text = "[user] hello\n[assistant] hi"): TranscriptAdapter {
  return {
    name: "codex",
    runtimeVersion: "codex/1",
    transcriptKind: "codex-jsonl",
    detect: () => ({ adapterName: "codex", enabled: true, path: null, hint: null }),
    discover: async () => [path],
    parseSession: async (): Promise<SessionChunk> => ({
      id: "codex_1",
      runtime: "codex/1",
      runtimeSessionId: "codex_1",
      sourcePath: path,
      startedAt: "2026-10-13T10:00:00Z",
      endedAt: "2026-10-13T10:01:00Z",
      durationMin: 1,
      turnCount: 2,
      byteRange: [0, 10],
      projectDir: "/repo/x",
      gitBranch: "",
      text,
      label: "hello",
    }),
  };
}

describe("scanOnce read pool (T3363)", () => {
  it("serves the adapter_state read from the pool with identical rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-scan-pool-"));
    dirs.push(dir);
    const dbPath = join(dir, "c.sqlite");
    const storage = SqliteStorage.create({ dbPath, migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const transcript = join(dir, "rollout.jsonl");
      writeFileSync(transcript, "line1\n");
      // Age past the idle gate: a just-written file can share its birth
      // millisecond with Date.now() while stat reports sub-ms mtime, making
      // age negative and the file look still-active on the first scan.
      const old = (Date.now() - 3_600_000) / 1000;
      utimesSync(transcript, old, old);
      const adapter = stubAdapter(transcript);
      const labels: string[] = [];
      const pool = new SqliteReadPool(dbPath, 1, (label) => labels.push(label));
      try {
        const viaPool = await scanOnce(adapter, 0, storage.rawDb(), Date.now(), () => {}, undefined, undefined, pool);
        const viaOneshot = await scanOnce(adapter, 0, storage.rawDb());
        expect(viaPool).toHaveLength(1);
        expect(viaPool).toEqual(viaOneshot);
        expect(labels).toEqual([`scan adapter_state:${adapter.name} worker`]);
      } finally {
        await pool.close();
      }
    } finally {
      await storage.close();
    }
  });

  it("reuses the same pool on consecutive scans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-scan-pool-"));
    dirs.push(dir);
    const dbPath = join(dir, "c.sqlite");
    const storage = SqliteStorage.create({ dbPath, migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const transcript = join(dir, "rollout.jsonl");
      writeFileSync(transcript, "line1\n");
      const old = (Date.now() - 3_600_000) / 1000;
      utimesSync(transcript, old, old);
      const adapter = stubAdapter(transcript);
      const labels: string[] = [];
      const pool = new SqliteReadPool(dbPath, 1, (label) => labels.push(label));
      try {
        const first = await scanOnce(adapter, 0, storage.rawDb(), Date.now(), () => {}, undefined, undefined, pool);
        const second = await scanOnce(adapter, 0, storage.rawDb(), Date.now(), () => {}, undefined, undefined, pool);
        expect(second).toEqual(first);
        expect(labels).toEqual([
          `scan adapter_state:${adapter.name} worker`,
          `scan adapter_state:${adapter.name} worker`,
        ]);
      } finally {
        await pool.close();
      }
    } finally {
      await storage.close();
    }
  });
});
