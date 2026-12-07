/**
 * T3331 — incremental ingest scan.
 *
 * The per-tick scan must stay cheap on a 50k-row corpus without losing
 * correctness: an appended file in an untouched directory (APFS does not
 * bump dir mtime on append — verified 2026-12-07) is still picked up via
 * the adapter_state union, new files are found through bumped dirs, and
 * deleted files are skipped silently.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { ClaudeCodeAdapter } from "../../../../src/core/adapters/claude-code.js";
import {
  recordClassified,
  recordFailed,
  scanOnce,
} from "../../../../src/core/scheduler/scan-once.js";

const MIGRATIONS = resolve(__dirname, "../../../../migrations");
const FIXTURES = resolve(__dirname, "../../../fixtures/claude_code");
const IDLE_MINUTES = 15;
/** High-water mark for the incremental pass: "last tick" was 30 min ago. */
const SINCE = () => new Date(Date.now() - 30 * 60_000);

function age(path: string, ageMs: number): void {
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(path, t, t);
}

const APPEND_LINE =
  `{"parentUuid":"evt-010","isSidechain":false,"type":"user",` +
  `"message":{"role":"user","content":"And what about tuples?"},` +
  `"uuid":"evt-011","timestamp":"2026-04-01T09:05:00.000Z",` +
  `"cwd":"/home/synth/scratch","sessionId":"session-bbb-002","version":"1.0"}\n`;

describe("incremental discover (pruneUnchangedDirs)", () => {
  let tmp: string;
  let projects: string;
  let oldDir: string;
  let freshDir: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-incr-"));
    projects = join(tmp, "projects");
    oldDir = join(projects, "oldproj");
    freshDir = join(projects, "freshproj");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(freshDir, { recursive: true });
    copyFileSync(join(FIXTURES, "short_session.jsonl"), join(oldDir, "s1.jsonl"));
    copyFileSync(join(FIXTURES, "short_session.jsonl"), join(freshDir, "s2.jsonl"));
    // Everything quiesced 2h ago; freshDir is then touched so its dir mtime is new.
    age(join(oldDir, "s1.jsonl"), 2 * 3_600_000);
    age(join(freshDir, "s2.jsonl"), 2 * 3_600_000);
    age(oldDir, 2 * 3_600_000);
    age(freshDir, 60_000);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("prunes untouched dirs but still returns every file in bumped dirs", async () => {
    const adapter = new ClaudeCodeAdapter({ projectsPath: projects });
    const pruned = await adapter.discover({ since: SINCE(), pruneUnchangedDirs: true });
    expect(pruned).toHaveLength(1);
    expect(pruned[0]!.endsWith(join("freshproj", "s2.jsonl"))).toBe(true);
  });

  it("without the flag, discover keeps its file-level since filter", async () => {
    const adapter = new ClaudeCodeAdapter({ projectsPath: projects });
    // Both files are older than `since`: today's file-level filter drops them.
    const filtered = await adapter.discover({ since: SINCE() });
    expect(filtered).toHaveLength(0);
    expect((await adapter.discover()).map((p) => p.split("/").pop()).sort()).toEqual([
      "s1.jsonl",
      "s2.jsonl",
    ]);
  });
});

describe("scanOnce incremental union", () => {
  let tmp: string;
  let projects: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-incr-scan-"));
    projects = join(tmp, "projects");
    const oldDir = join(projects, "oldproj");
    const freshDir = join(projects, "freshproj");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(freshDir, { recursive: true });
    copyFileSync(join(FIXTURES, "short_session.jsonl"), join(oldDir, "grown.jsonl"));
    copyFileSync(join(FIXTURES, "short_session.jsonl"), join(oldDir, "same.jsonl"));
    copyFileSync(join(FIXTURES, "short_session.jsonl"), join(freshDir, "new.jsonl"));
    storage = SqliteStorage.create({ dbPath: join(tmp, "t.db"), migrationsDir: MIGRATIONS });
    await storage.init();
    const db = storage.sessions.rawDb();
    const grown = join(oldDir, "grown.jsonl");
    const same = join(oldDir, "same.jsonl");
    // Both known at their current size; `grown` is then appended to (content
    // changes, dir mtime does not) and backdated so it is past the idle gate.
    recordClassified(db, "claude-code", grown, "sess_prev_grown", 9_999_999);
    recordClassified(db, "claude-code", same, "sess_prev_same", statSync(same).size);
    // A known path whose file is gone (prior-workstation shape).
    recordFailed(db, "claude-code", join(oldDir, "deleted.jsonl"), 100);
    writeFileSync(grown, APPEND_LINE, { flag: "a" });
    age(grown, 2 * 3_600_000);
    age(same, 2 * 3_600_000);
    age(join(freshDir, "new.jsonl"), 60 * 60_000);
    age(oldDir, 2 * 3_600_000);
    age(freshDir, 60_000);
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("finds appended files in pruned dirs, new files in bumped dirs, skips deleted", async () => {
    const db = storage.sessions.rawDb();
    const adapter = new ClaudeCodeAdapter({ projectsPath: projects });
    const results = await scanOnce(adapter, IDLE_MINUTES, db, Date.now(), () => {}, {}, {
      since: SINCE(),
      pruneUnchangedDirs: true,
    });
    const byName = new Map(results.map((r) => [r.chunk.sourcePath.split("/").pop(), r]));
    // Appended in a pruned dir: caught through the adapter_state union.
    expect(byName.get("grown.jsonl")?.resumed).toBe(true);
    // Unchanged: not returned even though its dir was pruned.
    expect(byName.has("same.jsonl")).toBe(false);
    // Brand new in a bumped dir.
    expect(byName.get("new.jsonl")?.resumed).toBe(false);
    // Deleted: silently absent, and its state row is left alone.
    expect(byName.has("deleted.jsonl")).toBe(false);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM adapter_state WHERE source_path LIKE '%deleted.jsonl'").get(),
    ).toMatchObject({ n: 1 });
  });

  it("matches a full scan on the same corpus", async () => {
    const db = storage.sessions.rawDb();
    const adapter = new ClaudeCodeAdapter({ projectsPath: projects });
    const full = await scanOnce(adapter, IDLE_MINUTES, db, Date.now(), () => {}, {});
    // Full scan writes nothing here (every fixture parses), so the incremental
    // run below starts from identical state.
    const incr = await scanOnce(adapter, IDLE_MINUTES, db, Date.now(), () => {}, {}, {
      since: SINCE(),
      pruneUnchangedDirs: true,
    });
    const key = (r: { chunk: { id: string }; resumed: boolean }) => [r.chunk.id, r.resumed];
    expect(incr.map(key).sort()).toEqual(full.map(key).sort());
  });
});
