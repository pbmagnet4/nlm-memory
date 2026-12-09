import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { TranscriptAdapter } from "../../../../src/ports/transcript-adapter.js";
import type { LLMClient } from "../../../../src/ports/llm-client.js";

const hooks = vi.hoisted(() => ({ drain: async (_id: string): Promise<number> => 0 }));
vi.mock("../../../../src/core/exemplars/capture-from-session.js", () => ({
  drainSessionExemplars: async (_tenant: string, ctx: { sessionId: string }) => hooks.drain(ctx.sessionId),
}));
import { ScanScheduler } from "../../../../src/core/scheduler/scheduler.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

it("releases skipped turns and inserts before post-insert work finishes", async () => {
  vi.stubEnv("NLM_INGEST_CONCURRENCY", "3");
  const dir = mkdtempSync(join(tmpdir(), "nlm-ordered-release-"));
  const storage = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir: resolve(__dirname, "../../../../migrations") });
  await storage.init();
  const paths = Array.from({ length: 6 }, (_, i) => { const path = join(dir, `${i}.jsonl`); writeFileSync(path, "data"); utimesSync(path, 1, 1); return path; });
  const adapter: TranscriptAdapter = {
    name: "codex", runtimeVersion: "codex/1", transcriptKind: "codex-jsonl",
    detect: () => ({ adapterName: "codex", enabled: true, path: null, hint: null }),
    discover: async () => paths,
    parseSession: async (path) => ({ id: `id-${paths.indexOf(path)}`, runtime: "codex/1", runtimeSessionId: `id-${paths.indexOf(path)}`, sourcePath: path, startedAt: "2026-10-13T10:00:00Z", endedAt: "2026-10-13T10:01:00Z", durationMin: 1, turnCount: 2, byteRange: [0, 4], projectDir: "/repo", gitBranch: "", text: path, label: "hello" }),
  };
  const gates = paths.map(() => latch());
  const post = latch();
  const started = new Set<number>();
  const postStarted = new Set<string>();
  hooks.drain = async (id) => { postStarted.add(id); if (id === "id-0") await post.promise; return 0; };
  const classifier: LLMClient = {
    classify: async (text) => { const i = paths.indexOf(text); started.add(i); await gates[i]!.promise; return { label: "l", summary: "s", entities: [], decisions: [], open: [], confidence: i === 1 ? 0 : 0.9, facts: [] }; },
    embed: async () => { throw new Error("unused"); }, rewriteForRecall: async () => { throw new Error("unused"); }, nameWorkstream: async () => null,
  };
  const scheduler = new ScanScheduler({ store: storage.sessions, exemplarStore: storage.exemplars, adapters: [adapter], classifier, idleMinutes: 0, logger: () => {} });
  const tick = scheduler.tick();
  try {
    await vi.waitFor(() => expect([...started].sort()).toEqual([0, 1, 2]), { timeout: 30_000 });
    gates[1]!.release();
    await vi.waitFor(() => expect(started.has(3)).toBe(true), { timeout: 30_000 });
    gates[2]!.release(); gates[3]!.release();
    gates[0]!.release();
    await vi.waitFor(() => expect(postStarted.has("id-0")).toBe(true), { timeout: 30_000 });
    await vi.waitFor(() => expect(postStarted.has("id-2")).toBe(true), { timeout: 30_000 });
    await vi.waitFor(() => expect(started.has(4)).toBe(true), { timeout: 30_000 });
    expect(postStarted.has("id-0")).toBe(true);
    post.release();
    for (const gate of gates) gate.release();
    expect(await tick).toMatchObject({ inserted: 5, skippedLowConfidence: 1, storageFailures: 0 });
  } finally {
    post.release(); for (const gate of gates) gate.release();
    await tick;
    await storage.close(); rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs();
  }
}, 120_000);
