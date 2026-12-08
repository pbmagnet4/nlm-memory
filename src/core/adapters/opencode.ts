/**
 * OpenCode adapter.
 *
 * Reads the OpenCode SQLite database at:
 *   $XDG_DATA_HOME/opencode/opencode.db (default ~/.local/share/opencode/opencode.db)
 *   macOS falls back to ~/Library/Application Support/opencode/opencode.db
 *
 * Unlike the JSONL-based adapters, OpenCode stores all sessions and messages
 * in a single SQLite file. `discover()` queries the sessions table and returns
 * session IDs (not file paths). `parseSession()` treats its string argument as
 * a session ID and reconstructs a SessionChunk from the messages and parts tables.
 *
 * Schema generations:
 *   - Current: `session_v2` / `session_message` (`type`/`seq`/`data` JSON) /
 *     `session_part` (usually empty; message `data.content` carries text/tool
 *     payloads inline). `discover()` targets this when present.
 *   - Legacy: `session` / `message` (`data.role`) / `part`. Kept for older
 *     installs; used when `session_v2` is absent but `session` exists.
 *
 * Part types extracted:
 *   - text  (non-ignored): the conversational prose
 *   - tool  : summarized as [tool: <name>]
 *   All other part types (reasoning, step-start/finish, snapshot, patch,
 *   compaction, agent, retry, subtask) are structural and skipped.
 *
 * Format reference: verified against sst/opencode migration
 * 20260127222353_familiar_lady_ursula and session.sql.ts, 2026-05-28;
 * session_v2 shape verified against the live store 2026-12-07 (A1).
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { PooledFileReader } from "./pooled-file-reader.js";
import { StatManyPartialFailure } from "@ports/transcript-adapter.js";
import type {
  DetectionResult,
  DiscoverOptions,
  SessionChunk,
  SourceStat,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import { durationMinutes, normalizeTimestamp } from "./common.js";

const TOOL_OUTPUT_PREVIEW_CHARS = 240;

/** statMany IN-list ceiling: comfortably under SQLite's host-parameter limit. */
const OPENCODE_STAT_MANY_CHUNK = 500;

export interface OpenCodeAdapterOptions {
  readonly dbPath?: string;
}

interface Turn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: string;
}

interface SessionRow {
  readonly id: string;
  readonly directory: string;
  readonly title: string;
  readonly time_created: number;
  readonly time_updated: number;
}

interface SessionV2Row {
  readonly id: string;
  readonly directory: string;
  readonly title: string | null;
  readonly time_created: number;
  readonly time_updated: number;
}

interface MessageRow {
  readonly id: string;
  readonly time_created: number;
  readonly data: string;
}

interface NewMessageRow {
  readonly id: string;
  readonly type: string;
  readonly seq: number;
  readonly time_created: number;
  readonly data: string;
}

interface PartRow {
  readonly message_id: string;
  readonly time_created: number;
  readonly data: string;
}

interface NewPartRow {
  readonly message_id: string;
  readonly ordinal: number;
  readonly type: string;
  readonly time_created: number;
  readonly data: string;
}

interface MessageInfo {
  readonly role: "user" | "assistant";
}

interface TextPartData {
  readonly type: "text";
  readonly text: string;
  readonly ignored?: boolean;
}

interface ToolPartData {
  readonly type: "tool";
  readonly tool: string;
  readonly state?: Record<string, unknown>;
}

type PartData = TextPartData | ToolPartData | { readonly type: string };

interface NewUserData {
  readonly text?: string;
  readonly time?: { readonly created?: number };
}

interface NewContentItem {
  readonly type: string;
  readonly text?: string;
  readonly name?: string;
  readonly state?: {
    readonly output?: unknown;
    readonly result?: unknown;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
  };
}

interface NewAssistantData {
  readonly content?: ReadonlyArray<NewContentItem>;
  readonly time?: { readonly created?: number; readonly completed?: number };
}

export function defaultDbPath(): string {
  if (process.env["OPENCODE_DB_PATH"]) return process.env["OPENCODE_DB_PATH"];
  const xdg = process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share");
  const xdgPath = join(xdg, "opencode", "opencode.db");
  // OpenCode uses the XDG path on macOS too; Application Support is only a fallback.
  if (process.platform === "darwin" && !existsSync(xdgPath)) {
    return join(homedir(), "Library", "Application Support", "opencode", "opencode.db");
  }
  return xdgPath;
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

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare<[string], { name: string }>(
        `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
      )
      .get(name) !== undefined
  );
}

function extractTurns(messages: MessageRow[], partsByMessage: Map<string, PartData[]>): Turn[] {
  const turns: Turn[] = [];
  for (const msg of messages) {
    let info: MessageInfo;
    try {
      info = JSON.parse(msg.data) as MessageInfo;
    } catch {
      continue;
    }
    if (info.role !== "user" && info.role !== "assistant") continue;

    const parts = partsByMessage.get(msg.id) ?? [];
    const segments: string[] = [];

    for (const p of parts) {
      if (p.type === "text") {
        const tp = p as TextPartData;
        if (!tp.ignored && tp.text) segments.push(tp.text);
      } else if (p.type === "tool") {
        const tp = p as ToolPartData;
        const output = extractToolOutput(tp);
        segments.push(output ? `[tool: ${tp.tool}] ${output}` : `[tool: ${tp.tool}]`);
      }
    }

    const text = segments.join("\n").trim();
    if (!text) continue;

    turns.push({ role: info.role, text, timestamp: normalizeTimestamp(msg.time_created) });
  }
  return turns;
}

function extractToolOutput(part: ToolPartData): string {
  const state = part.state;
  if (!state) return "";
  const output =
    (state["output"] as string | undefined) ??
    (state["result"] as string | undefined) ??
    "";
  if (typeof output !== "string" || !output) return "";
  const preview = output.slice(0, TOOL_OUTPUT_PREVIEW_CHARS);
  return output.length > TOOL_OUTPUT_PREVIEW_CHARS ? `${preview}…` : preview;
}

/** Inline tool payload inside a session_message assistant content item. */
function extractInlineToolOutput(item: NewContentItem): string {
  const state = item.state;
  if (!state) return "";
  const blocks = state.content;
  if (Array.isArray(blocks)) {
    const joined = blocks
      .map((b) => (typeof b?.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n");
    if (joined) {
      const preview = joined.slice(0, TOOL_OUTPUT_PREVIEW_CHARS);
      return joined.length > TOOL_OUTPUT_PREVIEW_CHARS ? `${preview}…` : preview;
    }
  }
  for (const key of ["output", "result"] as const) {
    const v = state[key];
    if (typeof v === "string" && v) {
      const preview = v.slice(0, TOOL_OUTPUT_PREVIEW_CHARS);
      return v.length > TOOL_OUTPUT_PREVIEW_CHARS ? `${preview}…` : preview;
    }
  }
  return "";
}

/**
 * Turns from the session_v2 schema. Text/tool payloads live inline in
 * message `data` (user `text`, assistant `content[]`); `session_part` rows
 * are merged when present (same shape as the legacy part table).
 */
function extractNewTurns(
  messages: NewMessageRow[],
  partsByMessage: Map<string, PartData[]>,
): Turn[] {
  const turns: Turn[] = [];
  for (const msg of messages) {
    let data: unknown;
    try {
      data = JSON.parse(msg.data) as unknown;
    } catch {
      continue;
    }
    if (msg.type === "user") {
      const text = typeof (data as NewUserData)?.text === "string" ? ((data as NewUserData).text ?? "") : "";
      const merged = mergeNewParts(partsByMessage.get(msg.id), text ? [text] : []);
      const joined = merged.join("\n").trim();
      if (!joined) continue;
      const created = (data as NewUserData)?.time?.created ?? msg.time_created;
      turns.push({ role: "user", text: joined, timestamp: normalizeTimestamp(created) });
      continue;
    }
    if (msg.type === "assistant") {
      const content = (data as NewAssistantData)?.content;
      const segments: string[] = [];
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item.type === "text") {
            if (item.text) segments.push(item.text);
          } else if (item.type === "tool") {
            const name = item.name ?? "tool";
            const output = extractInlineToolOutput(item);
            segments.push(output ? `[tool: ${name}] ${output}` : `[tool: ${name}]`);
          }
        }
      }
      const merged = mergeNewParts(partsByMessage.get(msg.id), segments);
      const joined = merged.join("\n").trim();
      if (!joined) continue;
      const created = (data as NewAssistantData)?.time?.created ?? msg.time_created;
      turns.push({ role: "assistant", text: joined, timestamp: normalizeTimestamp(created) });
      continue;
    }
    // system, idle, synthetic, compaction, agent-switched: structural, skipped.
  }
  return turns;
}

/** Fold session_part rows (legacy part JSON shape) into the inline segments. */
function mergeNewParts(parts: PartData[] | undefined, segments: string[]): string[] {
  if (!parts || parts.length === 0) return segments;
  const out = [...segments];
  for (const p of parts) {
    if (p.type === "text") {
      const tp = p as TextPartData;
      if (!tp.ignored && tp.text) out.push(tp.text);
    } else if (p.type === "tool") {
      const tp = p as ToolPartData;
      const output = extractToolOutput(tp);
      out.push(output ? `[tool: ${tp.tool}] ${output}` : `[tool: ${tp.tool}]`);
    }
  }
  return out;
}

function provisionalLabel(turns: ReadonlyArray<Turn>): string {
  for (const t of turns) {
    if (t.role !== "user") continue;
    const first = t.text.split("\n", 1)[0]?.trim();
    if (first) return first.slice(0, 80);
  }
  return "Untitled session";
}

export class OpenCodeAdapter implements TranscriptAdapter {
  readonly name = "opencode";
  readonly runtimeVersion = "opencode/1.0";
  readonly transcriptKind = "opencode-sqlite";

  private readonly dbPath: string;
  /**
   * T3363: one persistent read-only worker for this opencode.db instead of a
   * one-shot spawn per statMany call (~180ms a spawn; a tick does two). One
   * slot is enough — statMany runs sequentially per tick. The worker boots
   * lazily on first query, so adapters whose DB is absent never spawn.
   * Lifetime is the adapter's (a process singleton in the daemon), same as
   * the warmed storage pools.
   */
  private readonly reader: PooledFileReader;

  constructor(opts: OpenCodeAdapterOptions = {}) {
    this.dbPath = opts.dbPath ?? defaultDbPath();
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
    return { adapterName: this.name, enabled: false, path: null, hint: "opencode.db not found" };
  }

  async discover(options?: DiscoverOptions): Promise<ReadonlyArray<string>> {
    if (!existsSync(this.dbPath)) return [];
    let db: Database.Database | undefined;
    try {
      db = new Database(this.dbPath, { readonly: true });
      if (tableExists(db, "session_v2")) {
        let rows: { id: string }[];
        if (options?.since) {
          const sinceMs = options.since.getTime();
          rows = db
            .prepare<[number], { id: string }>(
              `SELECT id FROM session_v2 WHERE time_archived IS NULL AND time_updated >= ?`,
            )
            .all(sinceMs);
        } else {
          rows = db
            .prepare<[], { id: string }>(
              `SELECT id FROM session_v2 WHERE time_archived IS NULL`,
            )
            .all();
        }
        return rows.map((r) => this.sourceKey(r.id));
      }
      if (tableExists(db, "session")) {
        let rows: { id: string }[];
        if (options?.since) {
          const sinceMs = options.since.getTime();
          rows = db
            .prepare<[number], { id: string }>(
              `SELECT id FROM session WHERE time_archived IS NULL AND time_updated >= ?`,
            )
            .all(sinceMs);
        } else {
          rows = db
            .prepare<[], { id: string }>(
              `SELECT id FROM session WHERE time_archived IS NULL`,
            )
            .all();
        }
        return rows.map((r) => this.sourceKey(r.id));
      }
      // Neither schema generation present: a real break (migration, wrong file,
      // truncated DB). Throw so the scheduler logs
      // `[scheduler] scanOnce error for opencode: …` instead of ingesting
      // nothing forever.
      throw new Error(
        `opencode.db at ${this.dbPath} has neither session_v2 nor session tables`,
      );
    } finally {
      db?.close();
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

  stat(source: string): SourceStat | null {
    if (!existsSync(this.dbPath)) return null;
    let db: Database.Database | undefined;
    try {
      db = new Database(this.dbPath, { readonly: true });
      if (tableExists(db, "session_v2")) {
        const row = db
          .prepare<[string], { time_updated: number }>("SELECT time_updated FROM session_v2 WHERE id = ?")
          .get(this.sessionIdOf(source));
        // time_updated moves whenever the session gains messages, so it doubles
        // as the change marker scanOnce compares against adapter_state.
        return row ? { mtimeMs: row.time_updated, size: row.time_updated } : null;
      }
      if (tableExists(db, "session")) {
        const row = db
          .prepare<[string], { time_updated: number }>("SELECT time_updated FROM session WHERE id = ?")
          .get(this.sessionIdOf(source));
        return row ? { mtimeMs: row.time_updated, size: row.time_updated } : null;
      }
      throw new Error(
        `opencode.db at ${this.dbPath} has neither session_v2 nor session tables`,
      );
    } finally {
      db?.close();
    }
  }

  /**
   * T3358: batched off-loop round-trips instead of one synchronous open per
   * source. Same rows as `stat` (time_updated doubles as mtime and change
   * marker). Throws when neither table generation exists, like `stat`.
   *
   * Review hardening: the IN list is chunked (SQLite host-parameter ceiling),
   * empty input short-circuits with no round-trip, and a failed chunk throws
   * StatManyPartialFailure carrying the good chunks' stats — never a
   * synchronous per-source fallback on the loop. One transient worker hiccup
   * (busy/timeout/queue-full) skips only its chunk, with its error attached
   * for the tick log.
   */
  async statMany(sources: ReadonlyArray<string>): Promise<ReadonlyMap<string, SourceStat | null>> {
    if (sources.length === 0) return new Map();
    if (!existsSync(this.dbPath)) return new Map(sources.map((s) => [s, null]));
    const tables = await this.reader.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session')",
      [],
      { label: "opencode statMany tables worker" },
    );
    const names = new Set(tables.map((t) => t.name));
    const table = names.has("session_v2") ? "session_v2" : names.has("session") ? "session" : null;
    if (table === null) {
      throw new Error(`opencode.db at ${this.dbPath} has neither session_v2 nor session tables`);
    }
    // Review round 3: a failed chunk never falls back to synchronous
    // per-source stat on the loop (up to 500 sequential DB opens — the exact
    // stall T3358 removes). The chunk's sources skip this tick with its error
    // attached; callers log it and retry them next tick.
    const partial = new Map<string, SourceStat | null>();
    const failed: string[] = [];
    let firstError: unknown;
    for (let i = 0; i < sources.length; i += OPENCODE_STAT_MANY_CHUNK) {
      const chunk = sources.slice(i, i + OPENCODE_STAT_MANY_CHUNK);
      const ids = chunk.map((s) => this.sessionIdOf(s));
      let rows: ReadonlyArray<{ id: string; time_updated: number }>;
      try {
        rows = await this.reader.query<{ id: string; time_updated: number }>(
          `SELECT id, time_updated FROM ${table} WHERE id IN (${ids.map(() => "?").join(",")})`,
          ids,
          { label: "opencode statMany worker" },
        );
      } catch (e) {
        failed.push(...chunk);
        firstError ??= e;
        continue;
      }
      const byId = new Map(
        rows.map((r) => [r.id, { mtimeMs: r.time_updated, size: r.time_updated } satisfies SourceStat]),
      );
      for (const s of chunk) partial.set(s, byId.get(this.sessionIdOf(s)) ?? null);
    }
    if (failed.length > 0) {
      throw new StatManyPartialFailure(
        failed,
        partial,
        firstError instanceof Error ? firstError.message : String(firstError),
      );
    }
    return partial;
  }

  async parseSession(source: string): Promise<SessionChunk | null> {
    const sessionId = this.sessionIdOf(source);
    if (!existsSync(this.dbPath)) return null;
    let db: Database.Database | undefined;
    try {
      db = new Database(this.dbPath, { readonly: true });
      if (tableExists(db, "session_v2")) {
        return this.parseNewSession(db, sessionId, source);
      }
      if (tableExists(db, "session")) {
        return this.parseLegacySession(db, sessionId, source);
      }
      throw new Error(
        `opencode.db at ${this.dbPath} has neither session_v2 nor session tables`,
      );
    } finally {
      db?.close();
    }
  }

  private parseNewSession(db: Database.Database, sessionId: string, source: string): SessionChunk | null {
    const session = db
      .prepare<[string], SessionV2Row>(
        `SELECT id, directory, title, time_created, time_updated
         FROM session_v2 WHERE id = ?`,
      )
      .get(sessionId);
    if (!session) return null;

    const messages = db
      .prepare<[string], NewMessageRow>(
        `SELECT id, type, seq, time_created, data FROM session_message
         WHERE session_id = ? ORDER BY seq ASC, time_created ASC`,
      )
      .all(sessionId);

    let partRows: NewPartRow[] = [];
    if (tableExists(db, "session_part")) {
      partRows = db
        .prepare<[string], NewPartRow>(
          `SELECT message_id, ordinal, type, time_created, data FROM session_part
           WHERE session_id = ? ORDER BY ordinal ASC, time_created ASC`,
        )
        .all(sessionId);
    }

    const partsByMessage = new Map<string, PartData[]>();
    for (const row of partRows) {
      let data: PartData;
      try {
        data = JSON.parse(row.data) as PartData;
      } catch {
        continue;
      }
      const bucket = partsByMessage.get(row.message_id);
      if (bucket) {
        bucket.push(data);
      } else {
        partsByMessage.set(row.message_id, [data]);
      }
    }

    const turns = extractNewTurns(messages, partsByMessage);
    if (turns.length === 0) return null;

    const startedAt = normalizeTimestamp(session.time_created);
    const endedAt = normalizeTimestamp(session.time_updated);
    const transcript = turns.map((t) => `${t.role}: ${t.text}`).join("\n\n");

    const title = session.title ?? "";
    const label =
      title && title !== "New session"
        ? title.slice(0, 80)
        : provisionalLabel(turns);

    return {
      id: `oc_${sessionId}`,
      runtime: this.runtimeVersion,
      runtimeSessionId: sessionId,
      sourcePath: `${this.dbPath}::${sessionId}`,
      startedAt,
      endedAt,
      durationMin: durationMinutes(startedAt, endedAt),
      turnCount: turns.length,
      byteRange: [0, Buffer.byteLength(transcript, "utf8")],
      projectDir: session.directory,
      gitBranch: readGitBranch(session.directory),
      text: transcript,
      label,
    };
  }

  private parseLegacySession(db: Database.Database, sessionId: string, source: string): SessionChunk | null {
    void source;
    const session = db
      .prepare<[string], SessionRow>(
        `SELECT id, directory, title, time_created, time_updated
         FROM session WHERE id = ?`,
      )
      .get(sessionId);
    if (!session) return null;

    const messages = db
      .prepare<[string], MessageRow>(
        `SELECT id, time_created, data FROM message
         WHERE session_id = ? ORDER BY time_created ASC`,
      )
      .all(sessionId);

    const partRows = db
      .prepare<[string], PartRow>(
        `SELECT message_id, time_created, data FROM part
         WHERE session_id = ? ORDER BY time_created ASC`,
      )
      .all(sessionId);

    const partsByMessage = new Map<string, PartData[]>();
    for (const row of partRows) {
      let data: PartData;
      try {
        data = JSON.parse(row.data) as PartData;
      } catch {
        continue;
      }
      const bucket = partsByMessage.get(row.message_id);
      if (bucket) {
        bucket.push(data);
      } else {
        partsByMessage.set(row.message_id, [data]);
      }
    }

    const turns = extractTurns(messages, partsByMessage);
    if (turns.length === 0) return null;

    const startedAt = normalizeTimestamp(session.time_created);
    const endedAt = normalizeTimestamp(session.time_updated);
    const transcript = turns.map((t) => `${t.role}: ${t.text}`).join("\n\n");

    const label =
      session.title && session.title !== "New session"
        ? session.title.slice(0, 80)
        : provisionalLabel(turns);

    return {
      id: `oc_${sessionId}`,
      runtime: this.runtimeVersion,
      runtimeSessionId: sessionId,
      sourcePath: `${this.dbPath}::${sessionId}`,
      startedAt,
      endedAt,
      durationMin: durationMinutes(startedAt, endedAt),
      turnCount: turns.length,
      byteRange: [0, Buffer.byteLength(transcript, "utf8")],
      projectDir: session.directory,
      gitBranch: readGitBranch(session.directory),
      text: transcript,
      label,
    };
  }
}
