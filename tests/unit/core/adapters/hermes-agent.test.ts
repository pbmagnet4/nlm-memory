/**
 * HermesAgentAdapter unit tests.
 *
 * Each test builds an in-memory SQLite DB seeded with the minimal schema
 * NousResearch Hermes Agent uses (sessions + messages tables), writes it to a
 * temp file, then runs the adapter against it — same pattern as opencode.test.ts.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HermesAgentAdapter } from "../../../../src/core/adapters/hermes-agent.js";
import { recordClassified, scanOnce } from "../../../../src/core/scheduler/scan-once.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";

const MIGRATIONS_DIR = join(__dirname, "../../../../migrations");

// ── Schema helpers ────────────────────────────────────────────────────────────

function createDb(path: string): Database.Database {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'cli',
      title TEXT,
      started_at REAL NOT NULL,
      ended_at REAL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      content TEXT,
      tool_calls TEXT,
      tool_name TEXT,
      timestamp REAL NOT NULL
    );
  `);
  return db;
}

function addSession(
  db: Database.Database,
  opts: {
    id: string;
    title?: string | null;
    startedAt?: number;
    endedAt?: number | null;
  },
): void {
  const now = Date.now() / 1000;
  db.prepare(
    `INSERT INTO sessions (id, title, started_at, ended_at)
     VALUES (?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.title ?? null,
    opts.startedAt ?? now - 3600,
    opts.endedAt !== undefined ? opts.endedAt : now,
  );
}

let msgCounter = 1;

function addMessage(
  db: Database.Database,
  opts: {
    sessionId: string;
    role: "user" | "assistant" | "tool" | "system";
    content?: string | null;
    toolCalls?: object[] | null;
    toolName?: string | null;
    timestamp?: number;
  },
): void {
  const now = Date.now() / 1000;
  db.prepare(
    `INSERT INTO messages (session_id, role, content, tool_calls, tool_name, timestamp)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.sessionId,
    opts.role,
    opts.content ?? null,
    opts.toolCalls ? JSON.stringify(opts.toolCalls) : null,
    opts.toolName ?? null,
    opts.timestamp ?? now - msgCounter++ * 10,
  );
}

// ── Test setup ────────────────────────────────────────────────────────────────

let tmp: string;
let dbPath: string;
let db: Database.Database;

beforeEach(() => {
  msgCounter = 1;
  tmp = mkdtempSync(join(tmpdir(), "nlm-ha-"));
  dbPath = join(tmp, "state.db");
  db = createDb(dbPath);
});

const liveAdapters: HermesAgentAdapter[] = [];
function makeAdapter(opts?: ConstructorParameters<typeof HermesAgentAdapter>[0]): HermesAgentAdapter {
  const adapter = new HermesAgentAdapter(opts);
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

describe("HermesAgentAdapter.detect", () => {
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

describe("HermesAgentAdapter.discover", () => {
  it("returns all session IDs ordered by started_at", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_a", startedAt: now - 7200 });
    addSession(db, { id: "sess_b", startedAt: now - 3600 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const ids = await adapter.discover();
    expect(ids).toEqual([`${dbPath}::sess_a`, `${dbPath}::sess_b`]);
  });

  it("respects the since option using started_at", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_old", startedAt: now - 86400 });
    addSession(db, { id: "sess_new", startedAt: now - 3600 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const cutoff = new Date((now - 7200) * 1000);
    const ids = await adapter.discover({ since: cutoff });
    expect(ids).toContain(`${dbPath}::sess_new`);
    expect(ids).not.toContain(`${dbPath}::sess_old`);
  });

  it("returns empty array when DB is absent", async () => {
    db.close();
    const adapter = makeAdapter({ dbPath: join(tmp, "no.db") });
    expect(await adapter.discover()).toEqual([]);
  });
});

// ── parseSession() ────────────────────────────────────────────────────────────

describe("HermesAgentAdapter.parseSession", () => {
  it("returns null for an unknown session ID", async () => {
    db.close();
    const adapter = makeAdapter({ dbPath });
    expect(await adapter.parseSession("nonexistent")).toBeNull();
  });

  it("returns null when session has no usable turns", async () => {
    addSession(db, { id: "sess_empty" });
    addMessage(db, { sessionId: "sess_empty", role: "system", content: "you are a helpful assistant" });
    db.close();

    const adapter = makeAdapter({ dbPath });
    expect(await adapter.parseSession("sess_empty")).toBeNull();
  });

  it("builds the correct turn count and roles", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_1", startedAt: now - 300, endedAt: now });
    addMessage(db, { sessionId: "sess_1", role: "user", content: "hello", timestamp: now - 200 });
    addMessage(db, { sessionId: "sess_1", role: "assistant", content: "hi there", timestamp: now - 100 });
    addMessage(db, { sessionId: "sess_1", role: "user", content: "follow up", timestamp: now - 50 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_1");
    expect(chunk).not.toBeNull();
    expect(chunk!.turnCount).toBe(3);
    expect(chunk!.runtime).toBe("hermes-agent/1.0");
  });

  it("summarizes assistant tool_calls as [tool_use: <name>]", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_2", startedAt: now - 200, endedAt: now });
    addMessage(db, { sessionId: "sess_2", role: "user", content: "run a command", timestamp: now - 100 });
    addMessage(db, {
      sessionId: "sess_2",
      role: "assistant",
      content: "sure",
      toolCalls: [{ id: "call_1", function: { name: "terminal", arguments: "{}" } }],
      timestamp: now - 50,
    });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_2");
    expect(chunk!.text).toContain("[tool_use: terminal]");
    expect(chunk!.turnCount).toBe(2);
  });

  it("summarizes tool result messages as [tool_result: <name>: ...]", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_3", startedAt: now - 300, endedAt: now });
    addMessage(db, { sessionId: "sess_3", role: "user", content: "check the dir", timestamp: now - 200 });
    addMessage(db, {
      sessionId: "sess_3",
      role: "tool",
      content: "file1.txt\nfile2.txt",
      toolName: "terminal",
      timestamp: now - 100,
    });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_3");
    expect(chunk!.text).toContain("[tool_result: terminal:");
    expect(chunk!.text).toContain("file1.txt");
  });

  it("uses the session title as label when present", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_4", title: "Debug the auth flow", startedAt: now - 200, endedAt: now });
    addMessage(db, { sessionId: "sess_4", role: "user", content: "what's wrong?", timestamp: now - 100 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_4");
    expect(chunk!.label).toBe("Debug the auth flow");
  });

  it("falls back to first user turn when title is null", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_5", title: null, startedAt: now - 200, endedAt: now });
    addMessage(db, { sessionId: "sess_5", role: "user", content: "implement the search feature", timestamp: now - 100 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_5");
    expect(chunk!.label).toBe("implement the search feature");
  });

  it("sets sourcePath to dbPath::sessionId", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_6", startedAt: now - 100, endedAt: now });
    addMessage(db, { sessionId: "sess_6", role: "user", content: "hi", timestamp: now - 50 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_6");
    expect(chunk!.sourcePath).toBe(`${dbPath}::sess_6`);
  });

  it("timestamps are ISO strings", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_7", startedAt: now - 300, endedAt: now });
    addMessage(db, { sessionId: "sess_7", role: "user", content: "hello", timestamp: now - 200 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_7");
    expect(chunk!.startedAt).toMatch(/T/);
    expect(chunk!.endedAt).toMatch(/T/);
  });

  it("returns null when DB is absent", async () => {
    db.close();
    const adapter = makeAdapter({ dbPath: join(tmp, "absent.db") });
    expect(await adapter.parseSession("any")).toBeNull();
  });

  it("skips system messages", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_8", startedAt: now - 300, endedAt: now });
    addMessage(db, { sessionId: "sess_8", role: "system", content: "you are a helpful agent", timestamp: now - 250 });
    addMessage(db, { sessionId: "sess_8", role: "user", content: "hello", timestamp: now - 200 });
    addMessage(db, { sessionId: "sess_8", role: "assistant", content: "hi", timestamp: now - 100 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_8");
    expect(chunk!.turnCount).toBe(2);
    expect(chunk!.text).not.toContain("you are a helpful agent");
  });

  it("safeSessionId uses ha_ prefix with date+suffix for YYYYMMDD_HHMMSS_hex IDs", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "20260528_143022_f7c2b9", startedAt: now - 100, endedAt: now });
    addMessage(db, { sessionId: "20260528_143022_f7c2b9", role: "user", content: "hi", timestamp: now - 50 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("20260528_143022_f7c2b9");
    expect(chunk!.id).toBe("ha_20260528_f7c2b9");
  });

  it("tool result with empty content shows name only", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_9", startedAt: now - 200, endedAt: now });
    addMessage(db, { sessionId: "sess_9", role: "user", content: "go", timestamp: now - 100 });
    addMessage(db, { sessionId: "sess_9", role: "tool", content: "", toolName: "bash", timestamp: now - 50 });
    db.close();

    const adapter = makeAdapter({ dbPath });
    const chunk = await adapter.parseSession("sess_9");
    // tool message with empty content still contributes a turn with placeholder
    // but empty content → turn text is "[tool_result: bash]" → not empty → included
    expect(chunk).not.toBeNull();
    expect(chunk!.text).toContain("[tool_result: bash]");
  });
});

// ── runtime metadata ──────────────────────────────────────────────────────────

describe("HermesAgentAdapter metadata", () => {
  it("has the correct name, runtimeVersion, and transcriptKind", () => {
    const adapter = makeAdapter({ dbPath });
    expect(adapter.name).toBe("hermes-agent");
    expect(adapter.runtimeVersion).toBe("hermes-agent/1.0");
    expect(adapter.transcriptKind).toBe("hermes-agent-sqlite");
  });
});

describe("HermesAgentAdapter through scanOnce", () => {
  let adapter: HermesAgentAdapter | undefined;
  // statMany boots the adapter's pooled read worker; close it so it does
  // not live for the process (T3363 follow-up).
  afterEach(async () => { await adapter?.close(); adapter = undefined; });
  it("yields an idle session once, skips it unchanged, and picks it up again when it grows", async () => {
    const hourAgo = Date.now() / 1000 - 3600;
    addSession(db, { id: "sess_scan", startedAt: hourAgo - 60 });
    addMessage(db, { sessionId: "sess_scan", role: "user", content: "sync the profile databases", timestamp: hourAgo - 30 });
    addMessage(db, { sessionId: "sess_scan", role: "assistant", content: "snapshotting each state.db", timestamp: hourAgo });

    const store = mkdtempSync(join(tmpdir(), "nlm-ha-scan-"));
    const storage = SqliteStorage.create({ dbPath: join(store, "nlm.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      adapter = new HermesAgentAdapter({ dbPath });
      const first = await scanOnce(adapter, 15, storage.rawDb(), Date.now(), console.error, undefined, undefined, storage.sessions.readPool);
      expect(first).toHaveLength(1);
      const { chunk, fileSize } = first[0]!;
      expect(chunk.sourcePath).toBe(`${dbPath}::sess_scan`);
      recordClassified(storage.rawDb(), adapter.name, chunk.sourcePath, chunk.id, fileSize);

      expect(await scanOnce(adapter, 15, storage.rawDb(), Date.now(), console.error, undefined, undefined, storage.sessions.readPool)).toHaveLength(0);

      addMessage(db, { sessionId: "sess_scan", role: "user", content: "and one more", timestamp: hourAgo + 60 });
      expect(await scanOnce(adapter, 15, storage.rawDb(), Date.now(), console.error, undefined, undefined, storage.sessions.readPool)).toHaveLength(1);
    } finally {
      await storage.close();
      rmSync(store, { recursive: true, force: true });
    }
  });
});

describe("HermesAgentAdapter source filtering", () => {
  const setSource = (id: string, source: string) =>
    db.prepare("UPDATE sessions SET source = ? WHERE id = ?").run(source, id);

  it("skips cron sessions by default", async () => {
    addSession(db, { id: "sess_cli" });
    addSession(db, { id: "sess_cron" });
    setSource("sess_cron", "cron");

    const keys = await makeAdapter({ dbPath }).discover();
    expect(keys).toEqual([`${dbPath}::sess_cli`]);
  });

  it("uses the configured exclusions instead of the default", async () => {
    addSession(db, { id: "sess_cron" });
    addSession(db, { id: "sess_acp" });
    setSource("sess_cron", "cron");
    setSource("sess_acp", "acp");

    const keys = await makeAdapter({ dbPath, excludeSources: ["acp"] }).discover();
    expect(keys).toEqual([`${dbPath}::sess_cron`]);
  });

  it("still discovers sessions from a schema with no source column", async () => {
    db.close();
    rmSync(dbPath);
    db = new Database(dbPath);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, started_at REAL NOT NULL, ended_at REAL);
             CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL);`);
    db.prepare("INSERT INTO sessions (id, started_at) VALUES ('sess_old_schema', 1)").run();

    expect(await makeAdapter({ dbPath }).discover()).toEqual([`${dbPath}::sess_old_schema`]);
  });
});

describe("HermesAgentAdapter.stat", () => {
  it("sees a new message written through the WAL by the same adapter instance", () => {
    db.pragma("journal_mode = WAL");
    addSession(db, { id: "sess_wal" });
    addMessage(db, { sessionId: "sess_wal", role: "user", content: "first", timestamp: 1000 });
    const adapter = makeAdapter({ dbPath });
    const source = `${dbPath}::sess_wal`;
    expect(adapter.stat(source)).toEqual({ mtimeMs: 1_000_000, size: 1 });
    addMessage(db, { sessionId: "sess_wal", role: "assistant", content: "second", timestamp: 2000 });
    expect(adapter.stat(source)).toEqual({ mtimeMs: 2_000_000, size: 2 });
    expect(adapter.stat(`${dbPath}::missing`)).toBeNull();
  });
});

describe("HermesAgentAdapter off-loop reads (T3367)", () => {
  it("discover honors excludeSources through the worker", async () => {
    const now = Date.now() / 1000;
    db.prepare(
      "INSERT INTO sessions (id, source, title, started_at, ended_at) VALUES (?, ?, ?, ?, ?)",
    ).run("s_keep", "cli", "keep", now - 3600, now);
    db.prepare(
      "INSERT INTO sessions (id, source, title, started_at, ended_at) VALUES (?, ?, ?, ?, ?)",
    ).run("s_skip", "noisy", "skip", now - 3600, now);
    db.close();

    const adapter = makeAdapter({ dbPath, excludeSources: ["noisy"] });
    try {
      expect(await adapter.discover()).toEqual([`${dbPath}::s_keep`]);
    } finally {
      await adapter.close();
    }
  });

  it("parseSession reads a many-message session through the worker", async () => {
    const now = Date.now() / 1000;
    addSession(db, { id: "sess_bulk", startedAt: now - 300, endedAt: now });
    for (let i = 0; i < 50; i++) {
      addMessage(db, {
        sessionId: "sess_bulk",
        role: i % 2 === 0 ? "user" : "assistant",
        content: `message ${i}`,
        timestamp: now - 300 + i,
      });
    }
    db.close();

    const adapter = makeAdapter({ dbPath });
    try {
      const chunk = await adapter.parseSession("sess_bulk");
      expect(chunk?.turnCount).toBe(50);
      expect(chunk?.text).toContain("message 0");
      expect(chunk?.text).toContain("message 49");
    } finally {
      await adapter.close();
    }
  });

  it("discover throws on a corrupt DB instead of silently returning []", async () => {
    // Regression guard: a programming error (or corrupt file) must surface so
    // the scheduler logs `[scheduler] scanOnce error for hermes-agent` instead
    // of ingesting nothing forever, the way the T3367/T3363 merge did.
    writeFileSync(join(tmp, "junk.db"), "this is not a database");
    const adapter = makeAdapter({ dbPath: join(tmp, "junk.db") });
    try {
      await expect(adapter.discover()).rejects.toThrow();
    } finally {
      await adapter.close();
    }
  });

  it("discover returns [] when the DB has no sessions table", async () => {
    const empty = new Database(join(tmp, "empty.db"));
    empty.exec("CREATE TABLE other (id TEXT)");
    empty.close();

    const adapter = makeAdapter({ dbPath: join(tmp, "empty.db") });
    try {
      expect(await adapter.discover()).toEqual([]);
    } finally {
      await adapter.close();
    }
  });

  it("parseSession throws on a corrupt DB instead of silently returning null", async () => {
    writeFileSync(join(tmp, "junk2.db"), "this is not a database either");
    const adapter = makeAdapter({ dbPath: join(tmp, "junk2.db") });
    try {
      await expect(adapter.parseSession("whatever")).rejects.toThrow();
    } finally {
      await adapter.close();
    }
  });

  it("parseSession returns null when the messages table is missing", async () => {
    const partial = new Database(join(tmp, "partial.db"));
    partial.exec(
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, started_at REAL, ended_at REAL)",
    );
    partial.prepare("INSERT INTO sessions (id) VALUES ('s1')").run();
    partial.close();

    const adapter = makeAdapter({ dbPath: join(tmp, "partial.db") });
    try {
      expect(await adapter.parseSession("s1")).toBeNull();
    } finally {
      await adapter.close();
    }
  });

  it("discover on a state.db missing started_at returns [] and warns once", async () => {
    const dbPath = join(tmp, "nosuchcol.db");
    const drifted = new Database(dbPath);
    drifted.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, ended_at REAL)");
    drifted.prepare("INSERT INTO sessions (id, source, title) VALUES ('s1', 'cli', 't')").run();
    drifted.close();

    const lines: string[] = [];
    const origError = console.error;
    console.error = (msg?: unknown) => {
      lines.push(String(msg));
    };
    try {
      const adapter = makeAdapter({ dbPath });
      try {
        expect(await adapter.discover()).toEqual([]);
        expect(await adapter.discover()).toEqual([]);
      } finally {
        await adapter.close();
      }
    } finally {
      console.error = origError;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("nosuchcol.db");
  });

  it("parseSession on a state.db missing started_at returns null and warns once", async () => {
    const dbPath = join(tmp, "nosuchcol-parse.db");
    const drifted = new Database(dbPath);
    drifted.exec(
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, title TEXT, ended_at REAL); CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL)",
    );
    drifted.prepare("INSERT INTO sessions (id) VALUES ('sx')").run();
    drifted.close();

    const lines: string[] = [];
    const origError = console.error;
    console.error = (msg?: unknown) => {
      lines.push(String(msg));
    };
    try {
      const adapter = makeAdapter({ dbPath });
      try {
        expect(await adapter.parseSession("sx")).toBeNull();
        expect(await adapter.parseSession("sx")).toBeNull();
      } finally {
        await adapter.close();
      }
    } finally {
      console.error = origError;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("nosuchcol-parse.db");
  });
});

describe("HermesAgentAdapter schema drift on every read path (T3367b review)", () => {
  it("statMany returns nulls without throwing when the sessions table is missing", async () => {
    const driftPath = join(tmp, "drift-stat.db");
    const drifted = new Database(driftPath);
    drifted.exec("CREATE TABLE other (id TEXT)");
    drifted.close();

    const adapter = makeAdapter({ dbPath: driftPath });
    const key = `${driftPath}::sess_old`;
    await expect(adapter.statMany([key])).resolves.toEqual(new Map([[key, null]]));
  });

  it("stat returns null without throwing when the sessions table is missing", async () => {
    const driftPath = join(tmp, "drift-stat2.db");
    const drifted = new Database(driftPath);
    drifted.exec("CREATE TABLE other (id TEXT)");
    drifted.close();

    const adapter = makeAdapter({ dbPath: driftPath });
    expect(adapter.stat(`${driftPath}::sess_old`)).toBeNull();
  });

  it("through scanOnce: a drifted DB skips without a stat batch failure", async () => {
    const driftPath = join(tmp, "drift-scan.db");
    const drifted = new Database(driftPath);
    drifted.exec("CREATE TABLE other (id TEXT)");
    drifted.close();

    const store = mkdtempSync(join(tmpdir(), "nlm-ha-drift-"));
    const storage = SqliteStorage.create({ dbPath: join(store, "nlm.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    const logs: string[] = [];
    try {
      recordClassified(storage.rawDb(), "hermes-agent", `${driftPath}::sess_old`, "sess_old", 10);
      const adapter = makeAdapter({ dbPath: driftPath });
      try {
        // Incremental tick: known state paths join the candidate set, so the
        // drifted DB's statMany runs and (pre-fix) records a batch failure.
        const chunks = await scanOnce(adapter, 15, storage.rawDb(), Date.now(), (m) => logs.push(m), undefined, {});
        expect(chunks).toEqual([]);
      } finally {
        await adapter.close();
      }
    } finally {
      await storage.close();
      rmSync(store, { recursive: true, force: true });
    }
    expect(logs.filter((l) => l.includes("could not stat"))).toEqual([]);
  });

  it("warns again after the drifted DB is replaced (new file identity)", async () => {
    const dbPath = join(tmp, "drift-replaced.db");
    const v1 = new Database(dbPath);
    v1.exec("CREATE TABLE other (id TEXT)");
    v1.close();

    const lines: string[] = [];
    const origError = console.error;
    console.error = (msg?: unknown) => {
      lines.push(String(msg));
    };
    try {
      const adapter = makeAdapter({ dbPath });
      try {
        expect(await adapter.discover()).toEqual([]);
        rmSync(dbPath);
        const v2 = new Database(dbPath);
        v2.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, ended_at REAL)");
        v2.close();
        expect(await adapter.discover()).toEqual([]);
      } finally {
        await adapter.close();
      }
    } finally {
      console.error = origError;
    }
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("no such table");
    expect(lines[1]).toContain("no such column");
  });
});
