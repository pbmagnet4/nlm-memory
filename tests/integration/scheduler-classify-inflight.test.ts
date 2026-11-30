/**
 * T1769 — scheduler classifyAdaptive boundary: the in-flight op is active
 * during the call and always cleared after, success or failure. Drives a
 * real tick against a fixture-backed adapter with stub LLM clients.
 */

import { copyFileSync, mkdtempSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SqliteSessionStore } from "../../src/core/storage/sqlite-session-store.js";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import { ClaudeCodeAdapter } from "../../src/core/adapters/claude-code.js";
import { ScanScheduler } from "../../src/core/scheduler/scheduler.js";
import {
  classifyInflightSnapshot,
  resetClassifyInflightForTests,
  type ClassifyInflightSnapshot,
} from "../../src/core/scheduler/classify-inflight.js";
import { StubClassifier, StubEmbedder } from "../fixtures/llm-stubs.js";
import type { ClassifyResult } from "../../src/ports/llm-client.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../migrations");
const FIXTURES = resolve(__dirname, "../fixtures/claude_code");

function ageFiles(dir: string, ageMs: number): void {
  const now = (Date.now() - ageMs) / 1000;
  const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) ageFiles(full, ageMs);
    else if (statSync(full).isFile()) utimesSync(full, now, now);
  }
}

// Capture the snapshot from inside the classify call, where the boundary
// must have the op active. Throws like the stub when told to.
class ObservingClassifier extends StubClassifier {
  seen: ClassifyInflightSnapshot | null = null;
  override async classify(): Promise<ClassifyResult> {
    this.seen = classifyInflightSnapshot();
    return super.classify();
  }
}

describe("scheduler classifyAdaptive boundary", () => {
  let tmp: string;
  let projects: string;
  let storage: SqliteStorage;
  let store: SqliteSessionStore;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-sched-inflight-"));
    projects = join(tmp, "projects");
    mkdirSync(join(projects, "project_a"), { recursive: true });
    copyFileSync(
      join(FIXTURES, "standard_iso.jsonl"),
      join(projects, "project_a", "fixture.jsonl"),
    );
    ageFiles(projects, 60 * 60 * 1000);
    storage = SqliteStorage.create({ dbPath: join(tmp, "canonical.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    store = storage.sessions;
    resetClassifyInflightForTests();
  });

  afterEach(async () => {
    resetClassifyInflightForTests();
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("is active during the call and cleared after success", async () => {
    const classifier = new ObservingClassifier();
    const scheduler = new ScanScheduler({
      store,
      adapters: [new ClaudeCodeAdapter({ projectsPath: projects, idleMinutes: 15 })],
      classifier,
      embedder: new StubEmbedder(),
      logger: () => {},
    });
    const report = await scheduler.tick();
    expect(report.inserted).toBe(1);
    expect(classifier.seen).toEqual({ count: 1, oldestStartedAt: expect.any(Number) });
    expect(classifyInflightSnapshot()).toEqual({ count: 0, oldestStartedAt: null });
  });

  it("clears in finally when the classifier throws", async () => {
    const classifier = new ObservingClassifier(undefined, true);
    const scheduler = new ScanScheduler({
      store,
      adapters: [new ClaudeCodeAdapter({ projectsPath: projects, idleMinutes: 15 })],
      classifier,
      embedder: new StubEmbedder(),
      logger: () => {},
    });
    const report = await scheduler.tick();
    expect(report.inserted).toBe(0);
    expect(classifier.seen).toEqual({ count: 1, oldestStartedAt: expect.any(Number) });
    expect(classifyInflightSnapshot()).toEqual({ count: 0, oldestStartedAt: null });
  });
});
