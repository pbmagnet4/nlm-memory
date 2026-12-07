import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reembedCorpus } from "../../src/core/embedding/embed-backfill.js";
import { expandMemories } from "../../src/core/health/relevance-judge.js";
import { RecallService } from "../../src/core/recall/recall-service.js";
import { scanNxtLogsInbox } from "../../src/core/sources/nxtlogs-inbox.js";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import { DEFAULT_TEAM_ID } from "../../src/core/tenancy/default-team.js";
import { FixedEmbedder } from "../fixtures/llm-stubs.js";

const NAME = "nxtlogs-0123456789abcdef.md";
const LESSON = `# NxtLogs lesson

Symptom: Quartzwidget stalls

Fix: Clear the widget cache

Where: Sample\\_repo · ${"a".repeat(40)}

Provenance: T123 · 0123456789abcdef · 2026-12-06T20:00:00Z
`;

describe("NxtLogs lesson inbox", () => {
  let root: string;
  let inbox: string;
  let storage: SqliteStorage;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nlm-nxtlogs-"));
    inbox = join(root, "nlm-inbox");
    mkdirSync(inbox, { mode: 0o700 });
    storage = SqliteStorage.create({ dbPath: join(root, "memory.sqlite"), migrationsDir: resolve("migrations") });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  const stage = (contents = LESSON, name = NAME) =>
    writeFileSync(join(inbox, name), contents, { mode: 0o600 });
  const scan = () => scanNxtLogsInbox(inbox, storage.sessions, DEFAULT_TEAM_ID);
  const processed = () => readdirSync(join(inbox, "processed"));
  const lookup = () => new RecallService({ store: storage.sessions, llm: new FixedEmbedder() }).search(DEFAULT_TEAM_ID, {
    query: "quartzwidget", mode: "keyword", limit: 10,
  });

  it("makes the lesson recallable without network traffic", async () => {
    const fetch = vi.fn(() => { throw new Error("unexpected network request"); });
    vi.stubGlobal("fetch", fetch);
    stage();
    await scan();
    const recall = await lookup();
    expect(recall.results).toHaveLength(1);
    expect(recall.results[0]?.summary).toContain("Clear the widget cache");
    expect(processed()).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps lesson text out of model maintenance jobs", async () => {
    stage();
    await scan();
    const report = await reembedCorpus({
      dbPath: join(root, "memory.sqlite"),
      statePath: join(root, "embed-state"),
      embedder: new FixedEmbedder(),
    });
    expect(report.total).toBe(0);
    expect(await storage.sessions.listBackfillCandidates(DEFAULT_TEAM_ID, {
      cutoff: "2027-01-01T00:00:00Z", reprocess: true,
    })).toEqual([]);
    const recall = await lookup();
    expect(await expandMemories(storage.sessions, [{
      ts: 0, conversationId: "example", promptPreview: "example", memoryIds: [recall.results[0]!.id],
    }])).toEqual(new Map());
  });

  it("deduplicates a replay, preserving the original on a conflicting filename", async () => {
    stage();
    await scan();
    stage();
    await scan();
    expect(processed()).toHaveLength(1);
    stage(LESSON.replace("Clear", "Rebuild"));
    await scan();
    expect((await lookup()).results).toHaveLength(1);
    expect((await lookup()).results[0]?.summary).toContain("Clear");
    expect(readdirSync(join(inbox, "quarantine", "filename-conflict"))).toHaveLength(1);
  });

  it("leaves the file pending when storage fails and acknowledges only after a durable write", async () => {
    stage();
    const insert = vi.spyOn(storage.sessions, "insertSession").mockRejectedValueOnce(new Error("storage failed"));
    await expect(scan()).rejects.toThrow("storage failed");
    expect(existsSync(join(inbox, NAME))).toBe(true);
    expect(existsSync(join(inbox, "processed"))).toBe(false);
    insert.mockRestore();
    await scan();
    const reopened = SqliteStorage.create({ dbPath: join(root, "memory.sqlite"), migrationsDir: resolve("migrations") });
    try {
      expect(await reopened.sessions.keywordSearch(DEFAULT_TEAM_ID, "quartzwidget", 5)).toHaveLength(1);
      expect(processed()).toHaveLength(1);
    } finally {
      await reopened.close();
    }
  });

  it("quarantines malformed notes with a reason and continues to a subsequent valid note", async () => {
    stage("# unrelated markdown\n", "nxtlogs-0000000000000000.md");
    stage();
    await scan();
    await scan();
    expect(readFileSync(join(inbox, "quarantine", "invalid-lesson", "nxtlogs-0000000000000000.md"), "utf8"))
      .toBe("# unrelated markdown\n");
    expect((await lookup()).results).toHaveLength(1);
  });

  it("does nothing when the configured directory is absent", async () => {
    rmSync(inbox, { recursive: true });
    await scan();
    expect(existsSync(inbox)).toBe(false);
  });
});
