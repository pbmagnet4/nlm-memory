/**
 * OpenCodeAdapter unit tests.
 *
 * Each test builds an in-memory SQLite DB seeded with the minimal schema
 * OpenCode uses, then writes it to a temp file so the adapter can open it
 * with better-sqlite3 in readonly mode.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenCodeAdapter, defaultDbPath } from "../../../../src/core/adapters/opencode.js";
import { recordClassified, scanOnce } from "../../../../src/core/scheduler/scan-once.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";

const MIGRATIONS_DIR = join(__dirname, "../../../../migrations");

// ── Schema helpers ────────────────────────────────────────────────────────────

function createDb(path: string): Database.Database {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL DEFAULT 'proj_1',
      directory TEXT NOT NULL DEFAULT '/tmp/test',
      title TEXT NOT NULL DEFAULT 'New session',
      version TEXT NOT NULL DEFAULT '1.0',
      slug TEXT NOT NULL DEFAULT 'test',
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE IF NOT EXISTS message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL
    );
  `);
  return db;
}

function addSession(
  db: Database.Database,
  opts: {
    id: string;
    directory?: string;
    title?: string;
    timeCreated?: number;
    timeUpdated?: number;
    archived?: boolean;
  },
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO session (id, directory, title, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.directory ?? "/tmp/proj",
    opts.title ?? "New session",
    opts.timeCreated ?? now - 3600_000,
    opts.timeUpdated ?? now,
    opts.archived ? now : null,
  );
}

function addMessage(
  db: Database.Database,
  sessionId: string,
  msgId: string,
  role: "user" | "assistant",
  timeCreated: number,
): void {
  db.prepare(
    `INSERT INTO message (id, session_id, time_created, data)
     VALUES (?, ?, ?, ?)`,
  ).run(msgId, sessionId, timeCreated, JSON.stringify({ role }));
}

function addTextPart(
  db: Database.Database,
  sessionId: string,
  msgId: string,
  text: string,
  opts: { ignored?: boolean } = {},
): void {
  const id = `part_${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, data)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    id,
    msgId,
    sessionId,
    Date.now(),
    JSON.stringify({ type: "text", text, ...(opts.ignored ? { ignored: true } : {}) }),
  );
}

function addToolPart(
  db: Database.Database,
  sessionId: string,
  msgId: string,
  toolName: string,
): void {
  const id = `part_${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, data)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    id,
    msgId,
    sessionId,
    Date.now(),
    JSON.stringify({ type: "tool", tool: toolName, callID: "call_1", state: {} }),
  );
}

// ── Test setup ────────────────────────────────────────────────────────────────

let tmp: string;
let dbPath: string;
let db: Database.Database;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nlm-oc-"));
  dbPath = join(tmp, "opencode.db");
  db = createDb(dbPath);
});

const liveAdapters: OpenCodeAdapter[] = [];
function makeAdapter(opts?: ConstructorParameters<typeof OpenCodeAdapter>[0]): OpenCodeAdapter {
  const adapter = new OpenCodeAdapter(opts);
  liveAdapters.push(adapter);
  return adapter;
}

afterEach(async () => {
  // Close every adapter: each discover/parseSession boots a pooled read
  // worker, and workers stay referenced, so an open one pins the fork at
  // teardown (plus pre-13.0.2 better-sqlite3 could abort on terminate).
  for (const adapter of liveAdapters.splice(0)) await adapter.close();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

// ── detect() ─────────────────────────────────────────────────────────────────

describe("OpenCodeAdapter.detect", () => {
  it("returns enabled=true when DB file exists", () => {
    const adapter = makeAdapter({ dbPath });
    expect(adapter.detect().enabled).toBe(true);
    expect(adapter.detect().path).toBe(dbPath);
  });

  it("returns enabled=false when DB file is absent", () => {
    const adapter = makeAdapter({ dbPath: join(tmp, "missing.db") });
    expect(adapter.detect().enabled).toBe(false);
    expect(adapter.detect().path).toBeNull();
  });
});

// ── discover() ───────────────────────────────────────────────────────────────

describe("OpenCodeAdapter.discover", () => {
  it("returns all non-archived session IDs", async () => {
    addSession(db, { id: "sess_a" });
    addSession(db, { id: "sess_b" });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const ids = await adapter.discover();
    expect(ids).toContain(`${dbPath}::sess_a`);
    expect(ids).toContain(`${dbPath}::sess_b`);
    expect(ids.length).toBe(2);
  });

  it("excludes archived sessions", async () => {
    addSession(db, { id: "sess_live" });
    addSession(db, { id: "sess_archived", archived: true });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const ids = await adapter.discover();
    expect(ids).toContain(`${dbPath}::sess_live`);
    expect(ids).not.toContain(`${dbPath}::sess_archived`);
  });

  it("respects the since option", async () => {
    const old = Date.now() - 7 * 24 * 3600_000;
    const recent = Date.now() - 3600_000;
    addSession(db, { id: "sess_old", timeCreated: old - 1000, timeUpdated: old });
    addSession(db, { id: "sess_new", timeCreated: recent - 1000, timeUpdated: recent });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const cutoff = new Date(old + 1);
    const ids = await adapter.discover({ since: cutoff });
    expect(ids).toContain(`${dbPath}::sess_new`);
    expect(ids).not.toContain(`${dbPath}::sess_old`);
  });

  it("returns empty array when DB is absent", async () => {
    db.close();
    const adapter = makeAdapter({ dbPath: join(tmp, "no.db") });
    const ids = await adapter.discover();
    expect(ids).toEqual([]);
  });
});

// ── parseSession() ────────────────────────────────────────────────────────────

describe("OpenCodeAdapter.parseSession", () => {
  it("returns null for an unknown session ID", async () => {
    db.close();
    const adapter = makeAdapter({ dbPath });
    expect(await adapter.parseSession("nonexistent")).toBeNull();
  });

  it("returns null when session has no usable turns", async () => {
    addSession(db, { id: "sess_empty" });
    // message with only an ignored text part
    addMessage(db, "sess_empty", "msg_1", "user", Date.now());
    addTextPart(db, "sess_empty", "msg_1", "ignored text", { ignored: true });
    db.close();

    const adapter = makeAdapter({ dbPath });
    expect(await adapter.parseSession("sess_empty")).toBeNull();
  });

  it("builds the correct turn count and roles", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_1", timeCreated: now - 5000, timeUpdated: now });
    addMessage(db, "sess_1", "msg_u1", "user", now - 4000);
    addTextPart(db, "sess_1", "msg_u1", "hello");
    addMessage(db, "sess_1", "msg_a1", "assistant", now - 3000);
    addTextPart(db, "sess_1", "msg_a1", "world");
    addMessage(db, "sess_1", "msg_u2", "user", now - 2000);
    addTextPart(db, "sess_1", "msg_u2", "follow-up");
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_1");
    expect(chunk).not.toBeNull();
    expect(chunk!.turnCount).toBe(3);
    expect(chunk!.id).toBe("oc_sess_1");
    expect(chunk!.runtime).toBe("opencode/1.0");
  });

  it("skips ignored text parts", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_2", timeCreated: now - 2000, timeUpdated: now });
    addMessage(db, "sess_2", "msg_1", "user", now - 1000);
    addTextPart(db, "sess_2", "msg_1", "visible");
    addTextPart(db, "sess_2", "msg_1", "ignored part", { ignored: true });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_2");
    expect(chunk!.text).toContain("visible");
    expect(chunk!.text).not.toContain("ignored part");
  });

  it("summarizes tool parts as [tool: <name>]", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_3", timeCreated: now - 2000, timeUpdated: now });
    addMessage(db, "sess_3", "msg_u", "user", now - 1500);
    addTextPart(db, "sess_3", "msg_u", "run a command");
    addMessage(db, "sess_3", "msg_a", "assistant", now - 1000);
    addToolPart(db, "sess_3", "msg_a", "bash");
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_3");
    expect(chunk!.text).toContain("[tool: bash]");
    expect(chunk!.turnCount).toBe(2);
  });

  it("uses the session title as label when it is not 'New session'", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_4", title: "Fix the auth bug", timeCreated: now - 2000, timeUpdated: now });
    addMessage(db, "sess_4", "msg_1", "user", now - 1000);
    addTextPart(db, "sess_4", "msg_1", "first message");
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_4");
    expect(chunk!.label).toBe("Fix the auth bug");
  });

  it("falls back to first user turn for label when title is 'New session'", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_5", title: "New session", timeCreated: now - 2000, timeUpdated: now });
    addMessage(db, "sess_5", "msg_1", "user", now - 1000);
    addTextPart(db, "sess_5", "msg_1", "implement the feature");
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_5");
    expect(chunk!.label).toBe("implement the feature");
  });

  it("sets sourcePath to dbPath::sessionId", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_6", timeCreated: now - 1000, timeUpdated: now });
    addMessage(db, "sess_6", "msg_1", "user", now - 500);
    addTextPart(db, "sess_6", "msg_1", "hello");
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_6");
    expect(chunk!.sourcePath).toBe(`${dbPath}::sess_6`);
  });

  it("sets projectDir from session directory column", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_7", directory: "/home/user/myproject", timeCreated: now - 1000, timeUpdated: now });
    addMessage(db, "sess_7", "msg_1", "user", now - 500);
    addTextPart(db, "sess_7", "msg_1", "hello");
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_7");
    expect(chunk!.projectDir).toBe("/home/user/myproject");
  });

  it("returns null when DB is absent", async () => {
    db.close();
    const adapter = makeAdapter({ dbPath: join(tmp, "absent.db") });
    expect(await adapter.parseSession("any")).toBeNull();
  });

  it("timestamps are ISO strings", async () => {
    const now = Date.now();
    addSession(db, { id: "sess_8", timeCreated: now - 5000, timeUpdated: now });
    addMessage(db, "sess_8", "msg_1", "user", now - 4000);
    addTextPart(db, "sess_8", "msg_1", "hello");
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_8");
    expect(chunk!.startedAt).toMatch(/T/);
    expect(chunk!.endedAt).toMatch(/T/);
  });
});

// ── runtime metadata ──────────────────────────────────────────────────────────

describe("OpenCodeAdapter metadata", () => {
  it("has the correct name, runtimeVersion, and transcriptKind", () => {
    const adapter = makeAdapter({ dbPath });
    expect(adapter.name).toBe("opencode");
    expect(adapter.runtimeVersion).toBe("opencode/1.0");
    expect(adapter.transcriptKind).toBe("opencode-sqlite");
  });
});

describe("defaultDbPath", () => {
  let dataHome: string;
  const saved = { xdg: process.env["XDG_DATA_HOME"], explicit: process.env["OPENCODE_DB_PATH"] };

  beforeEach(() => {
    dataHome = mkdtempSync(join(tmpdir(), "nlm-oc-xdg-"));
    process.env["XDG_DATA_HOME"] = dataHome;
    delete process.env["OPENCODE_DB_PATH"];
  });

  afterEach(() => {
    rmSync(dataHome, { recursive: true, force: true });
    if (saved.xdg === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = saved.xdg;
    if (saved.explicit !== undefined) process.env["OPENCODE_DB_PATH"] = saved.explicit;
  });

  it("prefers the XDG data path when opencode.db exists there, on every platform", () => {
    mkdirSync(join(dataHome, "opencode"));
    writeFileSync(join(dataHome, "opencode", "opencode.db"), "");
    expect(defaultDbPath()).toBe(join(dataHome, "opencode", "opencode.db"));
  });

  it("honours OPENCODE_DB_PATH over everything", () => {
    process.env["OPENCODE_DB_PATH"] = "/explicit/opencode.db";
    expect(defaultDbPath()).toBe("/explicit/opencode.db");
  });
});

describe("OpenCodeAdapter through scanOnce", () => {
  let adapter: OpenCodeAdapter | undefined;
  // statMany boots the adapter's pooled read worker; close it so it does
  // not live for the process (T3363 follow-up).
  afterEach(async () => { await adapter?.close(); adapter = undefined; });
  it("yields each idle session once, then skips it until it changes", async () => {
    const updated = Date.now() - 3600_000;
    addSession(db, { id: "sess_scan", timeCreated: updated - 60_000, timeUpdated: updated });
    addMessage(db, "sess_scan", "msg_1", "user", updated - 50_000);
    addTextPart(db, "sess_scan", "msg_1", "wire the opencode adapter into the scheduler");
    addMessage(db, "sess_scan", "msg_2", "assistant", updated - 40_000);
    addTextPart(db, "sess_scan", "msg_2", "done, it now goes through scanOnce");
    db.close();

    const store = mkdtempSync(join(tmpdir(), "nlm-oc-scan-"));
    const storage = SqliteStorage.create({ dbPath: join(store, "nlm.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      adapter = new OpenCodeAdapter({ dbPath });
      const first = await scanOnce(adapter, 15, storage.rawDb(), Date.now(), console.error, undefined, undefined, storage.sessions.readPool);
      expect(first).toHaveLength(1);
      const { chunk, fileSize } = first[0]!;
      expect(chunk.sourcePath).toBe(`${dbPath}::sess_scan`);

      recordClassified(storage.rawDb(), adapter.name, chunk.sourcePath, chunk.id, fileSize);
      expect(await scanOnce(adapter, 15, storage.rawDb(), Date.now(), console.error, undefined, undefined, storage.sessions.readPool)).toHaveLength(0);
    } finally {
      await storage.close();
      rmSync(store, { recursive: true, force: true });
    }
  });
});

// ── session_v2 schema (current OpenCode) ─────────────────────────────────────

function createNewDb(path: string): Database.Database {
  const fresh = new Database(path);
  fresh.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL DEFAULT 'proj_1',
      directory TEXT NOT NULL DEFAULT '/tmp/test',
      title TEXT,
      version TEXT NOT NULL DEFAULT '1.0',
      slug TEXT NOT NULL DEFAULT 'test',
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL REFERENCES session_message(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      call_id TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
  `);
  return fresh;
}

function addSessionV2(
  fresh: Database.Database,
  opts: { id: string; directory?: string; title?: string | null; timeCreated?: number; timeUpdated?: number; archived?: boolean },
): void {
  const now = Date.now();
  fresh.prepare(
    `INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.directory ?? "/tmp/proj",
    opts.title ?? null,
    opts.timeCreated ?? now - 3600_000,
    opts.timeUpdated ?? now,
    opts.archived ? now : null,
  );
}

function addUserMessage(fresh: Database.Database, sessionId: string, msgId: string, seq: number, text: string, timeCreated: number): void {
  fresh.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
     VALUES (?, ?, 'user', ?, ?, ?)`,
  ).run(msgId, sessionId, seq, timeCreated, JSON.stringify({ time: { created: timeCreated }, text, files: [] }));
}

function addAssistantMessage(
  fresh: Database.Database,
  sessionId: string,
  msgId: string,
  seq: number,
  content: unknown[],
  timeCreated: number,
): void {
  fresh.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
     VALUES (?, ?, 'assistant', ?, ?, ?)`,
  ).run(msgId, sessionId, seq, timeCreated, JSON.stringify({ time: { created: timeCreated }, content }));
}

function addStructuralMessage(fresh: Database.Database, sessionId: string, msgId: string, type: string, seq: number, timeCreated: number): void {
  fresh.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(msgId, sessionId, type, seq, timeCreated, JSON.stringify({ time: { created: timeCreated } }));
}

function newDbTest(pathName: string, seed: (fresh: Database.Database, dbPath: string) => void): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), pathName));
  const dbPath = join(dir, "opencode.db");
  const fresh = createNewDb(dbPath);
  seed(fresh, dbPath);
  fresh.close();
  return { dir, dbPath };
}

describe("OpenCodeAdapter session_v2", () => {
  it("discovers session_v2 rows and skips archived ones", async () => {
    const { dir, dbPath } = newDbTest("nlm-oc-v2-", (fresh) => {
      addSessionV2(fresh, { id: "v2_live" });
      addSessionV2(fresh, { id: "v2_arch", archived: true });
    });
    try {
      const ids = await makeAdapter({ dbPath }).discover();
      expect(ids).toContain(`${dbPath}::v2_live`);
      expect(ids).not.toContain(`${dbPath}::v2_arch`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("respects the since option on session_v2", async () => {
    const old = Date.now() - 7 * 24 * 3600_000;
    const recent = Date.now() - 3600_000;
    const { dir, dbPath } = newDbTest("nlm-oc-v2-", (fresh) => {
      addSessionV2(fresh, { id: "v2_old", timeCreated: old - 1000, timeUpdated: old });
      addSessionV2(fresh, { id: "v2_new", timeCreated: recent - 1000, timeUpdated: recent });
    });
    try {
      const ids = await makeAdapter({ dbPath }).discover({ since: new Date(old + 1) });
      expect(ids).toContain(`${dbPath}::v2_new`);
      expect(ids).not.toContain(`${dbPath}::v2_old`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses user text plus assistant text/tool content, skipping structural rows", async () => {
    const now = Date.now();
    const { dir, dbPath } = newDbTest("nlm-oc-v2-", (fresh) => {
      addSessionV2(fresh, { id: "v2_1", title: null, timeCreated: now - 5000, timeUpdated: now });
      addUserMessage(fresh, "v2_1", "m_u1", 5, "hello", now - 4000);
      addAssistantMessage(fresh, "v2_1", "m_a1", 6, [
        { type: "reasoning", text: "thinking out loud" },
        { type: "text", text: "world" },
        { type: "tool", id: "call_1", name: "bash", state: { status: "completed", content: [{ type: "text", text: "ok" }] } },
      ], now - 3000);
      addStructuralMessage(fresh, "v2_1", "m_idle", "idle", 7, now - 2000);
      addStructuralMessage(fresh, "v2_1", "m_sw", "agent-switched", 8, now - 1000);
    });
    try {
      const chunk = await makeAdapter({ dbPath }).parseSession(`${dbPath}::v2_1`);
      expect(chunk).not.toBeNull();
      expect(chunk!.turnCount).toBe(2);
      expect(chunk!.text).toContain("user: hello");
      expect(chunk!.text).toContain("world");
      expect(chunk!.text).toContain("[tool: bash]");
      expect(chunk!.text).not.toContain("thinking out loud");
      expect(chunk!.label).toBe("hello");
      expect(chunk!.sourcePath).toBe(`${dbPath}::v2_1`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the session_v2 title as label when set", async () => {
    const now = Date.now();
    const { dir, dbPath } = newDbTest("nlm-oc-v2-", (fresh) => {
      addSessionV2(fresh, { id: "v2_t", title: "Fix the auth bug", timeCreated: now - 2000, timeUpdated: now });
      addUserMessage(fresh, "v2_t", "m1", 1, "first message", now - 1000);
    });
    try {
      const chunk = await makeAdapter({ dbPath }).parseSession("v2_t");
      expect(chunk!.label).toBe("Fix the auth bug");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges session_part rows when populated", async () => {
    const now = Date.now();
    const { dir, dbPath } = newDbTest("nlm-oc-v2-", (fresh) => {
      addSessionV2(fresh, { id: "v2_p", timeCreated: now - 2000, timeUpdated: now });
      addUserMessage(fresh, "v2_p", "m1", 1, "hello", now - 1000);
      fresh.prepare(
        `INSERT INTO session_part (message_id, session_id, ordinal, type, time_created, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("m1", "v2_p", 0, "text", now - 1000, JSON.stringify({ type: "text", text: "extra part" }));
    });
    try {
      const chunk = await makeAdapter({ dbPath }).parseSession("v2_p");
      expect(chunk!.text).toContain("hello");
      expect(chunk!.text).toContain("extra part");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stat() reads session_v2 time_updated", async () => {
    const now = Date.now();
    const { dir, dbPath } = newDbTest("nlm-oc-v2-", (fresh) => {
      addSessionV2(fresh, { id: "v2_s", timeCreated: now - 2000, timeUpdated: now });
    });
    try {
      const st = makeAdapter({ dbPath }).stat(`${dbPath}::v2_s`);
      expect(st).not.toBeNull();
      expect(st!.mtimeMs).toBe(now);
      expect(makeAdapter({ dbPath }).stat(`${dbPath}::missing`)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OpenCodeAdapter schema errors", () => {
  it("throws (not empty list) when neither schema generation exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-oc-bad-"));
    const dbPath = join(dir, "opencode.db");
    try {
      const fresh = new Database(dbPath);
      fresh.exec(`CREATE TABLE unrelated (id TEXT PRIMARY KEY);`);
      fresh.close();
      await expect(makeAdapter({ dbPath }).discover()).rejects.toThrow(/neither session_v2 nor session/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
