import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ScanScheduler } from "../../../../src/core/scheduler/scheduler.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { limiterFromEnv } from "../../../../src/core/classifier/inflight-limiter.js";
import type { TranscriptAdapter } from "../../../../src/ports/transcript-adapter.js";
import type { LLMClient } from "../../../../src/ports/llm-client.js";

const ok = { label: "l", summary: "s", entities: [], decisions: [], open: [], confidence: 0.9, facts: [] };
afterEach(() => vi.unstubAllEnvs());

it.each([[3, false], [1, false], [3, true], [3, "transient"]] as const)("processes six sessions with concurrency %i (failure: %s)", async (concurrency, fail) => {
  vi.stubEnv("NLM_INGEST_CONCURRENCY", String(concurrency));
  const dir = mkdtempSync(join(tmpdir(), "nlm-concurrency-"));
  const storage = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir: resolve(__dirname, "../../../../migrations") });
  await storage.init();
  const paths = Array.from({ length: 6 }, (_, i) => { const path = join(dir, `${i}.jsonl`); writeFileSync(path, "data"); utimesSync(path, 1, 1); return path; });
  const adapter: TranscriptAdapter = {
    name: "codex", runtimeVersion: "codex/1", transcriptKind: "codex-jsonl",
    detect: () => ({ adapterName: "codex", enabled: true, path: null, hint: null }),
    discover: async () => paths,
    parseSession: async (path) => ({ id: `id-${paths.indexOf(path)}`, runtime: "codex/1", runtimeSessionId: `id-${paths.indexOf(path)}`, sourcePath: path, startedAt: "2026-10-13T10:00:00Z", endedAt: "2026-10-13T10:01:00Z", durationMin: 1, turnCount: 2, byteRange: [0, 4], projectDir: "/repo", gitBranch: "", text: path, label: "hello" }),
  };
  let active = 0, max = 0;
  const order: string[] = [];
  const classifier: LLMClient = {
    classify: async (text) => { order.push(text); active++; max = Math.max(max, active); await new Promise((r) => setTimeout(r, 80)); active--; if (fail && text === paths[0]) throw fail === "transient" ? Object.assign(new Error("down"), { code: "ECONNRESET" }) : new Error("bad session"); return ok; },
    embed: async () => { throw new Error("unused"); }, rewriteForRecall: async () => { throw new Error("unused"); }, nameWorkstream: async () => null,
  };
  const logs: string[] = [];
  try {
    const scheduler = new ScanScheduler({ store: storage.sessions, adapters: [adapter], classifier, idleMinutes: 0, logger: (line) => logs.push(line) });
    const report = await scheduler.tick();
    if (fail === "transient") {
      expect(order.length).toBeLessThanOrEqual(3);
      expect(storage.sessions.rawDb().prepare("SELECT count(*) AS n FROM adapter_state").get()).toEqual({ n: order.length - 1 });
      return;
    }
    expect(report).toMatchObject({ chunksSeen: 6, inserted: fail ? 5 : 6, classifyFailures: fail ? 1 : 0, storageFailures: 0 });
    expect(storage.sessions.rawDb().prepare("SELECT count(*) AS n, sum(failure_count) AS failures FROM adapter_state").get()).toEqual({ n: 6, failures: fail ? 1 : 0 });
    expect(new Set(order).size).toBe(6);
    expect(max).toBe(concurrency);
    if (concurrency === 1) expect(order).toEqual(paths);
    expect(logs.filter((line) => line.startsWith("[ingest] session "))).toHaveLength(6);
    expect(logs.some((line) => line.startsWith("[ingest] tick count=6 ") && line.includes("queue_sum="))).toBe(true);
    if (concurrency === 3) expect(logs.filter((line) => line.startsWith("[ingest] session ")).slice(3).every((line) => Number(line.match(/queue=(\d+)/)?.[1]) > 0)).toBe(true);
  } finally { await storage.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("defaults the classifier limit to ingest concurrency, respecting an explicit override", () => {
  expect(limiterFromEnv({}).max).toBe(3);
  expect(limiterFromEnv({ NLM_INGEST_CONCURRENCY: "5" }).max).toBe(5);
  expect(limiterFromEnv({ NLM_INGEST_CONCURRENCY: "5", NLM_CLASSIFY_MAX_INFLIGHT: "2" }).max).toBe(2);
});
