/**
 * NousResearch Hermes Agent adapter.
 *
 * Reads the Hermes Agent SQLite state database at:
 *   ~/.hermes/state.db  (customizable via HERMES_HOME)
 *
 * Schema (schema version 11):
 *   sessions — id, title, source, started_at (Unix float), ended_at (Unix float)
 *   messages — id, session_id, role, content, tool_calls (JSON), tool_name, timestamp (Unix float)
 *
 * Roles extracted: user, assistant (with optional tool_calls), tool (result).
 * Roles skipped: system.
 *
 * Tool calls in assistant messages are summarized as [tool_use: <name>].
 * Tool result messages are summarized as [tool_result: <name>: <preview>].
 *
 * This adapter is distinct from HermesAdapter (src/core/adapters/hermes.ts),
 * which reads Whtnxt Hermes WebUI session JSON files from ~/.hermes/sessions/.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { PooledFileReader } from "./pooled-file-reader.js";
import type {
  DetectionResult,
  DiscoverOptions,
  SessionChunk,
  SourceStat,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import { durationMinutes, normalizeTimestamp, safeSessionId } from "./common.js";

const TOOL_RESULT_PREVIEW_CHARS = 240;

export interface HermesAgentAdapterOptions {
  readonly dbPath?: string;
  /**
   * Session `source` values to skip. Machine-driven runs (cron jobs, agent
   * protocol loops) are mostly repetitive and flood recall. Default: cron.
   */
  readonly excludeSources?: ReadonlyArray<string>;
}

const DEFAULT_EXCLUDED_SOURCES: ReadonlyArray<string> = ["cron"];

interface Turn {
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
  readonly timestamp: number;
}

interface SessionRow {
  readonly id: string;
  readonly title: string | null;
  readonly started_at: number;
  readonly ended_at: number | null;
}

interface MessageRow {
  readonly id: number;
  readonly role: string;
  readonly content: string | null;
  readonly tool_calls: string | null;
  readonly tool_name: string | null;
  readonly timestamp: number;
}

interface ToolCall {
  readonly function?: {
    readonly name?: string;
  };
}

export function defaultDbPath(): string {
  if (process.env["NLM_HERMES_AGENT_DB_PATH"]) return process.env["NLM_HERMES_AGENT_DB_PATH"];
  const hermesHome = process.env["HERMES_HOME"] ?? join(homedir(), ".hermes");
  return join(hermesHome, "state.db");
}

function readGitBranch(directory: string): string {
  try {
    const head = readFileSync(join(directory, ".git", "HEAD"), "utf8").trim();
    const match = /^ref: refs\/heads\/(.+)$/.exec(head);
    return match ? (match[1] ?? "") : "";
  } catch {
    return "";
  }
}

function extractTurns(messages: MessageRow[]): Turn[] {
  const turns: Turn[] = [];
  for (const msg of messages) {
    if (msg.role === "system") continue;
    if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool") continue;

    const segments: string[] = [];

    if (msg.role === "tool") {
      const name = msg.tool_name ?? "tool";
      const raw = msg.content ?? "";
      const preview = raw.slice(0, TOOL_RESULT_PREVIEW_CHARS);
      const ellipsis = raw.length > TOOL_RESULT_PREVIEW_CHARS ? "…" : "";
      if (raw) segments.push(`[tool_result: ${name}: ${preview}${ellipsis}]`);
      else segments.push(`[tool_result: ${name}]`);
    } else {
      if (msg.content) segments.push(msg.content);

      if (msg.tool_calls) {
        let calls: ToolCall[];
        try {
          calls = JSON.parse(msg.tool_calls) as ToolCall[];
        } catch {
          calls = [];
        }
        for (const tc of calls) {
          const name = tc.function?.name ?? "tool";
          segments.push(`[tool_use: ${name}]`);
        }
      }
    }

    const text = segments.join("\n").trim();
    if (!text) continue;

    turns.push({
      role: msg.role as Turn["role"],
      text,
      timestamp: msg.timestamp,
    });
  }
  return turns;
}

function provisionalLabel(turns: ReadonlyArray<Turn>): string {
  for (const t of turns) {
    if (t.role !== "user") continue;
    const first = t.text.split("\n", 1)[0]?.trim();
    if (first) return first.slice(0, 80);
  }
  return "Untitled session";
}

/**
 * Narrow catch guard for every hermes read path (discover, parseSession,
 * statMany, stat/sessionStats): a missing table or column is an expected
 * shape (older/different schema we cannot read), so those calls skip the DB.
 * Everything else — programming errors, a corrupt DB, a failing worker —
 * throws so the scheduler logs `[scheduler] scanOnce error for hermes-agent`
 * instead of ingesting nothing forever (the T3367/T3363 merge proved a
 * catch-all hides exactly that).
 */
function isIncompatibleSchemaError(e: unknown): boolean {
  return e instanceof Error && /no such (table|column)/i.test(e.message);
}

/** path plus dev:ino identity of a DB file (or path plus "missing"). */
function hermesFileIdentity(dbPath: string): string {
  try {
    const st = statSync(dbPath);
    return `${dbPath}:${String(st.dev)}:${String(st.ino)}`;
  } catch {
    return `${dbPath}:missing`;
  }
}

export class HermesAgentAdapter implements TranscriptAdapter {
  readonly name = "hermes-agent";
  readonly runtimeVersion = "hermes-agent/1.0";
  readonly transcriptKind = "hermes-agent-sqlite";

  private readonly dbPath: string;
  private readonly excludeSources: ReadonlyArray<string>;
  /**
   * T3363: one persistent read-only worker for this state.db instead of a
   * one-shot spawn per statMany call (~180ms a spawn). The worker boots
   * lazily on first query; lifetime is the adapter's (a process singleton
   * in the daemon), same as the warmed storage pools.
   */
  private readonly reader: PooledFileReader;
  /** Every session's change marker from one query, reused until the DB or its WAL changes (T1770). */
  private statSnapshot: { readonly signature: string; readonly stats: ReadonlyMap<string, SourceStat> } | null = null;
  /**
   * File identities already warned about an incompatible schema. Adapters are
   * process singletons per DB path in the daemon; keying by path plus dev:ino
   * (not the path alone) means a replaced DB warns again, while a merely
   * rescanned drifted DB stays silent after the first line.
   */
  private readonly schemaDriftWarned = new Set<string>();

  /**
   * Classify a read error from any hermes read path: an incompatible schema
   * means skip-this-DB with one warning per file identity; everything else
   * rethrows. Returns true when the caller should return its empty/skip
   * value; the per-tick skip itself is silent.
   */
  private skipOnIncompatibleSchema(e: unknown): boolean {
    if (!isIncompatibleSchemaError(e)) throw e;
    const detail = e instanceof Error ? e.message : String(e);
    const identity = hermesFileIdentity(this.dbPath);
    if (!this.schemaDriftWarned.has(identity)) {
      this.schemaDriftWarned.add(identity);
      console.error(`[hermes-agent] incompatible schema in ${this.dbPath} (${detail}); skipping until the DB changes`);
    }
    return true;
  }

  constructor(opts: HermesAgentAdapterOptions = {}) {
    this.dbPath = opts.dbPath ?? defaultDbPath();
    this.excludeSources = opts.excludeSources ?? DEFAULT_EXCLUDED_SOURCES;
    this.reader = new PooledFileReader(this.dbPath);
  }

  /** Terminate the pooled read worker (daemon shutdown, test afterEach). */
  close(): Promise<void> {
    return this.reader.close();
  }

  detect(): DetectionResult {
    if (existsSync(this.dbPath)) {
      return { adapterName: this.name, enabled: true, path: this.dbPath, hint: null };
    }
    return {
      adapterName: this.name,
      enabled: false,
      path: null,
      hint: "Hermes Agent state.db not found — install NousResearch Hermes Agent or set HERMES_HOME.",
    };
  }

  async discover(options?: DiscoverOptions): Promise<ReadonlyArray<string>> {
    if (!existsSync(this.dbPath)) return [];
    try {
      // Schema probe and id scan both run on the adapter's persistent
      // read-only worker (T3363 PooledFileReader seam): a large remote DB
      // never blocks the loop inside scheduler-tick or the slo-metrics
      // refresh, with no per-call open or spawn cost.
      const schema = await this.reader.query<{ name: string }>(
        "SELECT name FROM pragma_table_info('sessions')",
        [],
        { label: "hermes-agent discover schema worker" },
      );
      // Older state.db schemas have no `source` column; nothing to filter there.
      const hasSource = schema.some((c) => c.name === "source");
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (options?.since) {
        clauses.push("started_at >= ?");
        params.push(options.since.getTime() / 1000);
      }
      if (hasSource && this.excludeSources.length > 0) {
        clauses.push(`COALESCE(source, '') NOT IN (${this.excludeSources.map(() => "?").join(", ")})`);
        params.push(...this.excludeSources);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = await this.reader.query<{ id: string }>(
        `SELECT id FROM sessions ${where} ORDER BY started_at ASC`,
        params,
        { label: "hermes-agent discover worker" },
      );
      return rows.map((r) => this.sourceKey(r.id));
    } catch (e) {
      if (this.skipOnIncompatibleSchema(e)) return [];
      throw e;
    }
  }

  /**
   * `<dbPath>::<sessionId>`, the key discover() emits and chunk.sourcePath
   * carries, so scanOnce's adapter_state lookup matches what it recorded.
   */
  private sourceKey(sessionId: string): string {
    return `${this.dbPath}::${sessionId}`;
  }

  private sessionIdOf(source: string): string {
    const sep = source.lastIndexOf("::");
    return sep === -1 ? source : source.slice(sep + 2);
  }

  /**
   * Called once per session by scanOnce and the ingest-lag pass. It used to open
   * the DB per call: ~900ms of synchronous opens per pass over the 30 synced
   * profile DBs (2,100 sessions). Now one grouped query per DB change.
   */
  stat(source: string): SourceStat | null {
    if (!existsSync(this.dbPath)) return null;
    return this.sessionStats().get(this.sessionIdOf(source)) ?? null;
  }

  /**
   * T3358: one off-loop GROUP BY for the whole pass instead of N synchronous
   * opens. Same rows as `stat` (last message time, message count), same keys.
   */
  async statMany(sources: ReadonlyArray<string>): Promise<ReadonlyMap<string, SourceStat | null>> {
    if (sources.length === 0) return new Map();
    if (!existsSync(this.dbPath)) return new Map(sources.map((s) => [s, null]));
    let rows: ReadonlyArray<{ id: string; last: number | null; n: number; started: number | null }>;
    try {
      rows = await this.reader.query<{ id: string; last: number | null; n: number; started: number | null }>(
        `SELECT s.id AS id, MAX(m.timestamp) AS last, COUNT(m.id) AS n, s.started_at AS started
         FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
         GROUP BY s.id`,
        [],
        { label: "hermes-agent statMany worker" },
      );
    } catch (e) {
      if (this.skipOnIncompatibleSchema(e)) return new Map(sources.map((s) => [s, null]));
      throw e;
    }
    const byId = new Map(rows.map((r) => [r.id, {
      mtimeMs: (r.last ?? r.started ?? 0) * 1000,
      size: r.n,
    } satisfies SourceStat]));
    return new Map(sources.map((s) => [s, byId.get(this.sessionIdOf(s)) ?? null]));
  }

  private sessionStats(): ReadonlyMap<string, SourceStat> {
    const signature = `${fileSignature(this.dbPath)}|${fileSignature(`${this.dbPath}-wal`)}`;
    if (this.statSnapshot?.signature === signature) return this.statSnapshot.stats;
    let db: Database.Database | undefined;
    try {
      db = new Database(this.dbPath, { readonly: true });
      const rows = db
        .prepare<[], { id: string; last: number | null; n: number; started: number | null }>(
          `SELECT s.id AS id, MAX(m.timestamp) AS last, COUNT(m.id) AS n, s.started_at AS started
           FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
           GROUP BY s.id`,
        )
        .all();
      // Timestamps are Unix seconds. The message count is the change marker:
      // it only moves when the session gains messages.
      const stats = new Map(rows.map((r) => [r.id, { mtimeMs: (r.last ?? r.started ?? 0) * 1000, size: r.n }]));
      this.statSnapshot = { signature, stats };
      return stats;
    } catch (e) {
      if (this.skipOnIncompatibleSchema(e)) return new Map();
      throw e;
    } finally {
      db?.close();
    }
  }

  async parseSession(source: string): Promise<SessionChunk | null> {
    const sessionId = this.sessionIdOf(source);
    if (!existsSync(this.dbPath)) return null;
    try {
      // Both reads run on the adapter's persistent read-only worker
      // (T3363 PooledFileReader seam); only the turn assembly below touches
      // the main thread.
      const [sessions, messages] = await Promise.all([
        this.reader.query<SessionRow>(
          `SELECT id, title, started_at, ended_at FROM sessions WHERE id = ?`,
          [sessionId],
          { label: "hermes-agent session worker" },
        ),
        this.reader.query<MessageRow>(
          `SELECT id, role, content, tool_calls, tool_name, timestamp
           FROM messages WHERE session_id = ? ORDER BY timestamp ASC`,
          [sessionId],
          { label: "hermes-agent messages worker" },
        ),
      ]);
      const session = sessions[0];
      if (!session) return null;

      const turns = extractTurns([...messages]);
      if (turns.length === 0) return null;

      const startedAt = normalizeTimestamp(session.started_at);
      const endedAt = normalizeTimestamp(session.ended_at ?? session.started_at);
      const transcript = turns.map((t) => `${t.role}: ${t.text}`).join("\n\n");

      const label =
        session.title && session.title.trim()
          ? session.title.slice(0, 80)
          : provisionalLabel(turns);

      return {
        id: safeSessionId("ha", sessionId),
        runtime: this.runtimeVersion,
        runtimeSessionId: sessionId,
        sourcePath: `${this.dbPath}::${sessionId}`,
        startedAt,
        endedAt,
        durationMin: durationMinutes(startedAt, endedAt),
        turnCount: turns.length,
        byteRange: [0, Buffer.byteLength(transcript, "utf8")],
        projectDir: "",
        gitBranch: "",
        text: transcript,
        label,
      };
    } catch (e) {
      if (this.skipOnIncompatibleSchema(e)) return null;
      throw e;
    }
  }
}

/** Nanosecond mtime and size, or "-" when the file is absent (no WAL yet). */
function fileSignature(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return "-";
  }
}
