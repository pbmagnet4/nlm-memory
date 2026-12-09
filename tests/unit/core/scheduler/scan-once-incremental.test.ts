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
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { ClaudeCodeAdapter } from "../../../../src/core/adapters/claude-code.js";
import { CodexAdapter } from "../../../../src/core/adapters/codex.js";
import { MuseAdapter } from "../../../../src/core/adapters/muse.js";
import {
  recordClassified,
  recordFailed,
  scanOnce,
  MAX_PENDING_PATHS,
} from "../../../../src/core/scheduler/scan-once.js";
import type { TranscriptAdapter } from "../../../../src/ports/transcript-adapter.js";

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

  it("revisits a previously active file in a pruned directory until processed", async () => {
    const path = join(projects, "oldproj", "active.jsonl");
    copyFileSync(join(FIXTURES, "short_session.jsonl"), path);
    age(join(projects, "oldproj"), 2 * 3_600_000);
    const adapter = new ClaudeCodeAdapter({ projectsPath: projects });
    const db = storage.sessions.rawDb();
    const pending = new Set<string>();
    const now = Date.now();
    await scanOnce(adapter, IDLE_MINUTES, db, now, () => {}, {}, undefined, undefined, undefined, pending);
    expect(pending.has(path)).toBe(true);
    const results = await scanOnce(adapter, IDLE_MINUTES, db, now + 16 * 60_000, () => {}, {}, {
      since: SINCE(), pruneUnchangedDirs: true,
    }, undefined, undefined, pending);
    const result = results.find((r) => r.chunk.sourcePath === path);
    expect(result).toBeDefined();
    recordClassified(db, adapter.name, path, result!.chunk.id, result!.fileSize);
    await scanOnce(adapter, IDLE_MINUTES, db, now + 16 * 60_000, () => {}, {}, {
      since: SINCE(), pruneUnchangedDirs: true,
    }, undefined, undefined, pending);
    expect(pending.has(path)).toBe(false);
  });

  it.each(["muse", "codex"] as const)("revisits a late-idle %s session in a pruned date directory", async (runtime) => {
    const sessions = join(tmp, "sessions");
    const day = join(sessions, "2026", "12", "07");
    const dir = runtime === "muse" ? join(day, "session-id") : day;
    mkdirSync(dir, { recursive: true });
    const path = join(dir, runtime === "muse" ? "session.jsonl" : "rollout-2026-12-07T00-00-00-00000000-0000-0000-0000-000000000000.jsonl");
    copyFileSync(runtime === "muse" ? resolve(__dirname, "../../../fixtures/muse/short-successful.jsonl") : resolve(__dirname, "../../../fixtures/codex/short.jsonl"), path);
    for (const p of [join(sessions, "2026"), join(sessions, "2026", "12"), day, dir]) age(p, 2 * 3_600_000);
    const adapter = runtime === "muse" ? new MuseAdapter({ sessionsPath: sessions }) : new CodexAdapter({ sessionsPath: sessions });
    const pending = new Set<string>();
    const now = Date.now();
    const db = storage.sessions.rawDb();
    await scanOnce(adapter, IDLE_MINUTES, db, now, () => {}, {}, undefined, undefined, undefined, pending);
    expect(pending.has(path)).toBe(true);
    const results = await scanOnce(adapter, IDLE_MINUTES, db, now + 16 * 60_000, () => {}, {}, { since: SINCE(), pruneUnchangedDirs: true }, undefined, undefined, pending);
    expect(results.map((r) => r.chunk.sourcePath)).toContain(path);
  });

  it("forgets a deleted pending file without logging errors", async () => {
    const path = join(projects, "oldproj", "active.jsonl");
    copyFileSync(join(FIXTURES, "short_session.jsonl"), path);
    const adapter = new ClaudeCodeAdapter({ projectsPath: projects });
    const pending = new Set<string>();
    const logs: string[] = [];
    const db = storage.sessions.rawDb();
    await scanOnce(adapter, IDLE_MINUTES, db, Date.now(), (m) => logs.push(m), {}, undefined, undefined, undefined, pending);
    expect(pending.has(path)).toBe(true);
    rmSync(path);
    age(join(projects, "oldproj"), 2 * 3_600_000);
    await scanOnce(adapter, IDLE_MINUTES, db, Date.now(), (m) => logs.push(m), {}, { since: SINCE(), pruneUnchangedDirs: true }, undefined, undefined, pending);
    expect(pending.has(path)).toBe(false);
    expect(logs).toEqual([]);
  });

  it("evicts the oldest pending path at the bound", async () => {
    const paths = Array.from({ length: MAX_PENDING_PATHS + 1 }, (_, i) => `source-${i}`);
    const adapter = {
      name: "bounded-test",
      discover: async () => paths,
      stat: () => ({ mtimeMs: Date.now(), size: 1 }),
    } as unknown as TranscriptAdapter;
    const pending = new Set<string>();
    await scanOnce(adapter, IDLE_MINUTES, storage.sessions.rawDb(), Date.now(), () => {}, {}, undefined, undefined, undefined, pending);
    expect(pending.size).toBe(MAX_PENDING_PATHS);
    expect(pending.has(paths[0]!)).toBe(false);
    expect(pending.has(paths[MAX_PENDING_PATHS]!)).toBe(true);
  });
});

describe("incremental discover in nested date layouts (T3331 review)", () => {
  let tmp: string;
  let sessions: string;

  const CODEX_FIXTURES = resolve(__dirname, "../../../fixtures/codex");
  const CLAUDE_FIXTURES = resolve(__dirname, "../../../fixtures/claude_code");

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-incr-nested-"));
    sessions = join(tmp, "sessions");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("muse: finds new sessions when only the leaf day/id dirs are fresh", async () => {
    // sessions/2026/{11/30/<oldid>, 12/07/<newid>}: year and month dirs are
    // untouched for months (only a new month bumps them), so pruning on
    // intermediate mtimes would hide the new session until a full scan.
    const oldFile = join(sessions, "2026", "11", "30", "oldid", "session.jsonl");
    const newFile = join(sessions, "2026", "12", "07", "newid", "session.jsonl");
    mkdirSync(join(sessions, "2026", "11", "30", "oldid"), { recursive: true });
    mkdirSync(join(sessions, "2026", "12", "07", "newid"), { recursive: true });
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), oldFile);
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), newFile);
    age(oldFile, 2 * 3_600_000);
    age(newFile, 2 * 3_600_000);
    age(join(sessions, "2026"), 90 * 86_400_000);
    age(join(sessions, "2026", "11"), 60 * 86_400_000);
    age(join(sessions, "2026", "11", "30"), 2 * 3_600_000);
    age(join(sessions, "2026", "11", "30", "oldid"), 2 * 3_600_000);
    const adapter = new MuseAdapter({ sessionsPath: sessions });
    const found = await adapter.discover({ since: SINCE(), pruneUnchangedDirs: true });
    expect(found).toEqual([newFile]);
  });

  it("muse: finds a second subagent when only subagent/ is fresh", async () => {
    // sessions/2026/12/07/<parent>/subagent/<subid2>/session.jsonl: a new
    // subagent bumps subagent/ and <subid2>/ only — never <parent>/ — so
    // gating the parent dir on its own mtime hides it until a full scan.
    const parent = join(sessions, "2026", "12", "07", "parentid");
    const sub1 = join(parent, "subagent", "subid1");
    const other = join(sessions, "2026", "12", "07", "otherid");
    mkdirSync(sub1, { recursive: true });
    mkdirSync(other, { recursive: true });
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), join(parent, "session.jsonl"));
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), join(sub1, "session.jsonl"));
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), join(other, "session.jsonl"));
    for (const p of [join(parent, "session.jsonl"), join(sub1, "session.jsonl"), join(other, "session.jsonl")]) age(p, 2 * 3_600_000);
    for (const p of [parent, join(parent, "subagent"), sub1, other]) age(p, 2 * 3_600_000);
    age(join(sessions, "2026", "12", "07"), 2 * 3_600_000);
    age(join(sessions, "2026", "12"), 2 * 3_600_000);
    age(join(sessions, "2026"), 90 * 86_400_000);
    const sub2 = join(parent, "subagent", "subid2");
    mkdirSync(sub2, { recursive: true });
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), join(sub2, "session.jsonl"));
    age(join(sub2, "session.jsonl"), 2 * 3_600_000);
    const adapter = new MuseAdapter({ sessionsPath: sessions });
    const found = await adapter.discover({ since: SINCE(), pruneUnchangedDirs: true });
    // The new subagent session is discovered even though every ancestor
    // above <subid2>/ is stale. Files in the entered tree are listed
    // regardless of age (scan-once drops known-unchanged ones by size
    // before parsing); the unrelated stale session stays pruned.
    expect(found).toContain(join(sub2, "session.jsonl"));
    expect(found).not.toContain(join(other, "session.jsonl"));
  });

  it("muse: finds a retried write inside a pre-existing subid dir", async () => {
    // sessions/2026/12/07/<parent>/subagent/<subid1>/session.jsonl where the
    // write lands after mkdir straddled the high-water mark: <parent>/ and
    // subagent/ are both stale; only <subid1>/ is fresh. The gate must probe
    // the grandchild level or the transcript hides until a full scan.
    const parent = join(sessions, "2026", "12", "07", "parentid");
    const sub1 = join(parent, "subagent", "subid1");
    mkdirSync(sub1, { recursive: true });
    age(join(sessions, "2026"), 90 * 86_400_000);
    age(join(sessions, "2026", "12"), 60 * 86_400_000);
    age(join(sessions, "2026", "12", "07"), 2 * 3_600_000);
    age(parent, 2 * 3_600_000);
    age(join(parent, "subagent"), 2 * 3_600_000);
    age(sub1, 2 * 3_600_000);
    // Late first write: bumps only the pre-existing <subid1>/ dir.
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), join(sub1, "session.jsonl"));
    age(join(sub1, "session.jsonl"), 2 * 3_600_000);
    const adapter = new MuseAdapter({ sessionsPath: sessions });
    const found = await adapter.discover({ since: SINCE(), pruneUnchangedDirs: true });
    expect(found).toEqual([join(sub1, "session.jsonl")]);
  });

  it("muse: doubt about the subagent child leads to scanning, not pruning", async () => {
    // A subagent/ symlink loop makes statSync throw ELOOP (an unexpected
    // error, not ENOENT): fail open like dirChangedSince and enter the dir.
    const parent = join(sessions, "2026", "12", "07", "parentid");
    mkdirSync(parent, { recursive: true });
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), join(parent, "session.jsonl"));
    symlinkSync("loop-b", join(parent, "subagent"));
    symlinkSync("subagent", join(parent, "loop-b"));
    age(join(parent, "session.jsonl"), 2 * 3_600_000);
    age(parent, 2 * 3_600_000);
    const adapter = new MuseAdapter({ sessionsPath: sessions });
    const found = await adapter.discover({ since: SINCE(), pruneUnchangedDirs: true });
    expect(found).toEqual([join(parent, "session.jsonl")]);
  });

  it("codex: finds new rollouts when only the leaf day dir is fresh", async () => {
    // sessions/YYYY/MM/DD/rollout-*.jsonl: a new rollout bumps only DD/.
    const oldFile = join(sessions, "2026", "11", "30", "rollout-old.jsonl");
    const newFile = join(sessions, "2026", "12", "07", "rollout-new.jsonl");
    mkdirSync(join(sessions, "2026", "11", "30"), { recursive: true });
    mkdirSync(join(sessions, "2026", "12", "07"), { recursive: true });
    copyFileSync(join(CODEX_FIXTURES, "short.jsonl"), oldFile);
    copyFileSync(join(CODEX_FIXTURES, "short.jsonl"), newFile);
    age(oldFile, 2 * 3_600_000);
    age(newFile, 2 * 3_600_000);
    age(join(sessions, "2026"), 90 * 86_400_000);
    age(join(sessions, "2026", "11"), 60 * 86_400_000);
    age(join(sessions, "2026", "11", "30"), 2 * 3_600_000);
    const adapter = new CodexAdapter({ sessionsPath: sessions });
    const found = await adapter.discover({ since: SINCE(), pruneUnchangedDirs: true });
    expect(found).toEqual([newFile]);
  });

  it("claude-code: finds a new subagent file when only subagents/ is fresh", async () => {
    // New agent file bumps subagents/ only — not the uuid dir or projDir.
    const projDir = join(tmp, "projects", "oldproj");
    const subDir = join(projDir, "olduuid", "subagents");
    mkdirSync(subDir, { recursive: true });
    const oldAgent = join(subDir, "agent-old.jsonl");
    const newAgent = join(subDir, "agent-new.jsonl");
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), oldAgent);
    age(oldAgent, 2 * 3_600_000);
    age(join(projDir, "olduuid"), 2 * 3_600_000);
    age(projDir, 2 * 3_600_000);
    copyFileSync(join(CLAUDE_FIXTURES, "short_session.jsonl"), newAgent);
    age(newAgent, 2 * 3_600_000);
    const adapter = new ClaudeCodeAdapter({ projectsPath: join(tmp, "projects") });
    const found = await adapter.discover({ since: SINCE(), pruneUnchangedDirs: true });
    expect(found.map((p) => p.split("/").pop()).sort()).toEqual([
      "agent-new.jsonl",
      "agent-old.jsonl",
    ]);
  });
});
