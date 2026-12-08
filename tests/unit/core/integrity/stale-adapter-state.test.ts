/**
 * T3331 — prune stale prior-workstation adapter_state rows through the normal code
 * path (`nlm doctor --fix`).
 *
 * Prunable: a row whose transcript file AND containing directory are both
 * gone (the source tree moved away with the prior workstation). A bare
 * deleted file keeps its row so a recreated transcript resumes instead of
 * re-ingesting.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { recordClassified, recordFailed } from "../../../../src/core/scheduler/scan-once.js";
import {
  applyFixOnSqlite,
  planStaleAdapterStatePrune,
  stalePruneSources,
} from "../../../../src/core/integrity/check-invariants.js";
import { fixReportLines } from "../../../../src/cli/doctor-fix-report.js";

const MIGRATIONS = resolve(__dirname, "../../../../migrations");

describe("stale adapter_state prune", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-stale-"));
    storage = SqliteStorage.create({ dbPath: join(tmp, "t.db"), migrationsDir: MIGRATIONS });
    await storage.init();
  });

  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function seed(): { prunable: string[]; kept: string[] } {
    const db = storage.sessions.rawDb();
    // File + dir gone (prior-workstation shape): prunable, failed or not.
    const goneFile = join(tmp, "old-root", "proj", "s1.jsonl");
    const goneOk = join(tmp, "old-root", "proj", "ok.jsonl");
    // File gone but dir alive: kept (may come back).
    const keptNoFile = join(tmp, "live-root", "gone.jsonl");
    const keptNoFileOk = join(tmp, "live-root", "gone-ok.jsonl");
    mkdirSync(dirname(keptNoFile), { recursive: true });
    // File present: kept.
    const keptFile = join(tmp, "live-root", "here.jsonl");
    const keptFileOk = join(tmp, "live-root", "here-ok.jsonl");
    writeFileSync(keptFile, "{}\n");
    writeFileSync(keptFileOk, "{}\n");
    recordFailed(db, "claude-code", goneFile, 100);
    recordFailed(db, "claude-code", keptNoFile, 100);
    recordFailed(db, "claude-code", keptFile, 100);
    recordClassified(db, "claude-code", goneOk, "sess_gone_ok", 50);
    recordClassified(db, "claude-code", keptNoFileOk, "sess_kept_nofile", 50);
    recordClassified(db, "claude-code", keptFileOk, "sess_kept_file", 50);
    return { prunable: [goneFile, goneOk], kept: [keptNoFile, keptFile, keptNoFileOk, keptFileOk] };
  }

  it("plans exactly the rows whose file and dir are both gone", () => {
    const db = storage.sessions.rawDb();
    const s = seed();
    const plan = planStaleAdapterStatePrune(db, { sources: [], pruneStaleAll: true });
    expect(plan.prunable.map((r) => r.sourcePath).sort()).toEqual(s.prunable.sort());
    expect(plan.skipped).toEqual([]);
    for (const r of plan.prunable) expect(r).toMatchObject({ adapterName: "claude-code" });
  });

  it("--fix deletes the planned rows and reports the count", () => {
    const db = storage.sessions.rawDb();
    const s = seed();
    const report = applyFixOnSqlite(db, { staleSources: [], pruneStaleAll: true });
    expect(report.prunedStaleAdapterState).toBe(2);
    const remaining = db
      .prepare<[], { source_path: string }>("SELECT source_path FROM adapter_state")
      .all()
      .map((r) => r.source_path)
      .sort();
    expect(remaining).toEqual(s.kept.sort());
    expect(fixReportLines(report).join("\n")).toContain("pruned 2 stale row(s)");
  });

  it("leaves everything when nothing is stale", () => {
    const db = storage.sessions.rawDb();
    const before = db.prepare("SELECT COUNT(*) AS n FROM adapter_state").get();
    const report = applyFixOnSqlite(db, { staleSources: [], pruneStaleAll: true });
    expect(report.prunedStaleAdapterState).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM adapter_state").get()).toEqual(before);
    expect(fixReportLines(report).join("\n")).not.toContain("stale adapter_state");
  });

  it("skips a source whose registered root is missing and says so", () => {
    const db = storage.sessions.rawDb();
    const missing = join(tmp, "unmounted");
    const gone = join(missing, "proj", "s.jsonl");
    recordFailed(db, "claude-code", gone, 100);
    const plan = planStaleAdapterStatePrune(db, {
      sources: [{ adapterName: "claude-code", root: missing }],
      pruneStaleAll: true,
    });
    expect(plan.prunable).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]).toMatchObject({
      reason: "root-unavailable",
      rows: 1,
    });
    expect(plan.skipped[0]?.detail).toContain("not pruned");
    const report = applyFixOnSqlite(
      db,
      { staleSources: [{ adapterName: "claude-code", root: missing }], pruneStaleAll: true },
    );
    expect(report.prunedStaleAdapterState).toBe(0);
    expect(report.staleSkipped).toHaveLength(1);
  });

  it("skips a source whose root is unreadable even when it exists", () => {
    const db = storage.sessions.rawDb();
    const root = join(tmp, "live-root");
    mkdirSync(root, { recursive: true });
    const gone = join(root, "sub", "gone.jsonl");
    recordFailed(db, "claude-code", gone, 100);
    const plan = planStaleAdapterStatePrune(db, {
      sources: [{ adapterName: "claude-code", root }],
      pruneStaleAll: true,
      pathReadable: () => false,
    });
    expect(plan.prunable).toEqual([]);
    expect(plan.skipped[0]).toMatchObject({ reason: "root-unavailable" });
  });

  it("caps a source past the share threshold unless the flag is passed", () => {
    const db = storage.sessions.rawDb();
    const root = join(tmp, "live-root");
    mkdirSync(root, { recursive: true });
    const live = join(root, "here.jsonl");
    writeFileSync(live, "{}\n");
    // 2 dead of 3 rows in this source = 67% > 50% (sub/ is gone outright).
    recordFailed(db, "claude-code", join(root, "sub", "gone-a.jsonl"), 10);
    recordFailed(db, "claude-code", join(root, "sub", "gone-b.jsonl"), 10);
    recordClassified(db, "claude-code", live, "sess_live", 3);
    const sources = [{ adapterName: "claude-code", root }];
    const capped = planStaleAdapterStatePrune(db, { sources });
    expect(capped.prunable).toEqual([]);
    expect(capped.skipped[0]).toMatchObject({ reason: "over-cap", rows: 2 });
    expect(capped.skipped[0]?.detail).toContain("--prune-stale-all");
    const uncapped = planStaleAdapterStatePrune(db, { sources, pruneStaleAll: true });
    expect(uncapped.prunable).toHaveLength(2);
    expect(uncapped.skipped).toEqual([]);
  });

  it("does not prune an orphan old root claimed by an enabled source", () => {
    const db = storage.sessions.rawDb();
    const oldRoot = join(tmp, "old-root");
    const gone = join(oldRoot, "s.jsonl");
    recordFailed(db, "pi", gone, 10);
    const plan = planStaleAdapterStatePrune(db, {
      // No registered source serves pi paths, but an enabled source points
      // inside the old tree: leave it alone.
      sources: [{ adapterName: "pi", root: join(oldRoot, "sub") }],
      pruneStaleAll: true,
    });
    expect(plan.prunable).toEqual([]);
    expect(plan.skipped[0]).toMatchObject({ reason: "claimed" });
  });

  it("plans nothing and reports the skip when sources are unavailable, even flagged", () => {
    const db = storage.sessions.rawDb();
    const gone = join(tmp, "gone-root", "s.jsonl");
    recordFailed(db, "claude-code", gone, 10);
    const plan = planStaleAdapterStatePrune(db, {
      sources: [],
      sourcesAvailable: false,
      pruneStaleAll: true,
    });
    expect(plan.prunable).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]).toMatchObject({ reason: "sources-unavailable" });
    expect(plan.skipped[0]?.detail).toContain("not pruned");
  });

  it("applyFix prunes nothing when sources are unavailable, even flagged", () => {
    const db = storage.sessions.rawDb();
    const gone = join(tmp, "gone-root", "s.jsonl");
    recordFailed(db, "claude-code", gone, 10);
    const report = applyFixOnSqlite(db, {
      staleSources: [],
      staleSourcesAvailable: false,
      pruneStaleAll: true,
    });
    expect(report.prunedStaleAdapterState).toBe(0);
    expect(report.staleSkipped).toHaveLength(1);
    expect(report.staleSkipped[0]).toMatchObject({ reason: "sources-unavailable" });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM adapter_state WHERE source_path = ?").get(gone),
    ).toMatchObject({ n: 1 });
  });

  it("splits DB-keyed rows: a live DB is not stale, a gone DB is root-guarded", () => {
    const db = storage.sessions.rawDb();
    const liveDb = join(tmp, "live", "m.db");
    mkdirSync(dirname(liveDb), { recursive: true });
    writeFileSync(liveDb, "x");
    recordFailed(db, "opencode", `${liveDb}::sess_live`, 3);
    const goneDb = join(tmp, "gone", "m.db");
    recordFailed(db, "opencode", `${goneDb}::sess_gone`, 3);
    const plan = planStaleAdapterStatePrune(db, {
      sources: [
        { adapterName: "opencode", root: liveDb },
        { adapterName: "opencode", root: goneDb },
      ],
      pruneStaleAll: true,
    });
    expect(plan.prunable).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]).toMatchObject({ reason: "root-unavailable", root: goneDb });
  });

  it("prunes orphan DB-keyed rows whose DB is gone", () => {
    const db = storage.sessions.rawDb();
    const goneDb = join(tmp, "gone-mirror", "m.db");
    recordFailed(db, "hermes-agent", `${goneDb}::sess`, 2);
    const capped = planStaleAdapterStatePrune(db, { sources: [] });
    expect(capped.prunable).toEqual([]);
    expect(capped.skipped[0]).toMatchObject({ reason: "over-cap" });
    const uncapped = planStaleAdapterStatePrune(db, { sources: [], pruneStaleAll: true });
    expect(uncapped.prunable.map((r) => r.sourcePath)).toEqual([`${goneDb}::sess`]);
  });

  it("maps registry rows to prune sources, skipping disabled and pathless rows", () => {
    expect(stalePruneSources([
      { kind: "claude-code", name: "CC", pathOrUrl: "/c", enabled: true },
      { kind: "jsonl-generic", name: "Gemini", pathOrUrl: "/g", enabled: true },
      { kind: "codex", name: "Disabled", pathOrUrl: "/d", enabled: false },
      { kind: "webhook", name: "Hook", pathOrUrl: null, enabled: true },
    ])).toEqual([
      { adapterName: "claude-code", root: "/c" },
      { adapterName: "jsonl:Gemini", root: "/g" },
    ]);
  });
});
