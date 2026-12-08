/**
 * Muse adapter.
 *
 * Reads ${XDG_DATA_HOME:-~/.local/share}/muse/sessions/YYYY/MM/DD/<session-id>/session.jsonl
 * files. Each line is an event-sourced record (`record_type: "event"`,
 * microsecond `recorded_at`); conversation turns come from a small set of
 * payloads and everything else is recall noise:
 *
 * Conversation extraction:
 * - `runtime.user_intent.accepted` (`surface: "main"`, `refill_blocks[].text`)
 *   -> [user] turn. The `run.started` event's `prompt` duplicates this text
 *   and is skipped. Non-main surfaces are steering, not conversation.
 * - `runtime.session` / `assistant_message_committed.text` -> [assistant] turn.
 *
 * Tool surface: `assistant_tool_calls_committed.tool_calls[].name` ->
 * `[tool_use: <name>]`; `tool_result_batch_committed.results[].text` ->
 * `[tool_result: <240-char preview>]`.
 *
 * Dropped: hooks, reasoning, reminders, approvals, task lifecycle,
 * resource samples, `model_user_messages` (a skill-body bundle), and the
 * `session.*.observed` bookkeeping events.
 *
 * Session id is the parent directory name; project dir comes from the
 * `runtime.session.metadata` record's `workspace_root`.
 *
 * Format reference: verified against a live 11k-line session on 2026-09-27.
 */

import { promises as fs, readdirSync } from "node:fs";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import type {
  DetectionResult,
  DiscoverOptions,
  SessionChunk,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import { dirChangedSince, durationMinutes, normalizeTimestamp, safeSessionId } from "./common.js";
import { forEachJsonLinePaced, type JsonlParsePacing } from "./jsonl-paced.js";

const TOOL_RESULT_PREVIEW_CHARS = 240;

export interface MuseAdapterOptions {
  readonly sessionsPath?: string;
  readonly idleMinutes?: number;
}

interface Turn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: string;
}

export function defaultSessionsPath(): string {
  const dataHome = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(dataHome, "muse", "sessions");
}

/**
 * Subagent runs live at `<parent>/subagent/<id>/session.jsonl`. They take the
 * `<parent>/agent-<id>` shape claude-code uses, so deriveSubagentMeta links
 * them to their parent instead of ingesting them as standalone sessions.
 */
export function museRuntimeSessionId(path: string): string {
  const sessionDir = dirname(path);
  const container = dirname(sessionDir);
  if (basename(container) === "subagent") {
    return `${basename(dirname(container))}/agent-${basename(sessionDir)}`;
  }
  return basename(sessionDir);
}

/**
 * True when dir holds session activity under `subagent/` newer than the
 * high-water mark. Fail-open like dirChangedSince: only a provably absent
 * child (ENOENT) reads as stale — absence carries no information and the
 * parent dir's own mtime already covers the case where the child was just
 * created — while any other stat failure reads as fresh so doubt leads to
 * scanning rather than pruning.
 */
function subagentFresh(dir: string, sinceMs: number): boolean {
  let st;
  try {
    st = statSync(join(dir, "subagent"));
  } catch (e) {
    return (e as { code?: unknown })?.code !== "ENOENT";
  }
  if (!st.isDirectory()) return false;
  if (st.mtimeMs >= sinceMs) return true;
  // A transcript created inside a pre-existing <subid>/ bumps only that
  // dir, never subagent/ itself: probe one bounded extra level before
  // pruning the session subtree.
  return grandchildFresh(join(dir, "subagent"), sinceMs);
}

/** True when a direct child dir of `sub` is fresh (or doubtfully statted). */
function grandchildFresh(sub: string, sinceMs: number): boolean {
  let entries;
  try {
    entries = readdirSync(sub, { withFileTypes: true });
  } catch (e) {
    return (e as { code?: unknown })?.code !== "ENOENT";
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    try {
      if (statSync(join(sub, ent.name)).mtimeMs >= sinceMs) return true;
    } catch (e) {
      if ((e as { code?: unknown })?.code !== "ENOENT") return true;
    }
  }
  return false;
}

/** Muse `recorded_at` is microseconds; common.normalizeTimestamp wants ms. */
function museTimestamp(ts: unknown): string {
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
    return normalizeTimestamp(Math.trunc(ts / 1000));
  }
  return "";
}

export class MuseAdapter implements TranscriptAdapter {
  readonly name = "muse";
  readonly runtimeVersion = "muse/1.0";
  readonly transcriptKind = "muse-jsonl";

  private readonly sessionsPath: string;
  readonly idleMinutes: number;

  constructor(opts: MuseAdapterOptions = {}) {
    this.sessionsPath = opts.sessionsPath ?? defaultSessionsPath();
    this.idleMinutes = opts.idleMinutes ?? 15;
  }

  detect(): DetectionResult {
    const p = this.sessionsPath;
    if (existsSync(p) && statSync(p).isDirectory()) {
      return { adapterName: this.name, enabled: true, path: p, hint: null };
    }
    return {
      adapterName: this.name,
      enabled: false,
      path: null,
      hint: "Muse source directory is missing or not a directory.",
    };
  }

  async discover(options: DiscoverOptions = {}): Promise<ReadonlyArray<string>> {
    if (!existsSync(this.sessionsPath)) return [];

    const found: { mtime: number; path: string }[] = [];
    const seen = new Set<string>();
    // T3331 incremental scan: prune date-subtrees untouched since the high-
    // water mark (no new session can hide there); per-file `since` filtering
    // is off in prune mode — the caller unions with known paths. Without the
    // flag this is the old behavior exactly.
    const prune = options.pruneUnchangedDirs === true && options.since !== undefined;

    await this.walk(this.sessionsPath, seen, found, options.since, prune);

    found.sort((a, b) => a.mtime - b.mtime);
    return found.map((f) => f.path);
  }

  /**
   * T3335: locate one pinned session by directory name without reading any
   * other session's file. Layout is
   * `<sessions>/YYYY/MM/DD/<session-id>/session.jsonl`, with subagent runs at
   * `<parent>/subagent/<sub-id>/session.jsonl` (runtime id
   * `<parent>/agent-<sub-id>`). Only readdir + one stat on the match; the
   * 4 GB store is never materialised. Accepts the `muse_`-prefixed chunk id
   * too (the literal id is tried first, so a session dir genuinely named
   * `muse_*` still resolves). Null when this store holds no such session.
   */
  async resolveSession(sessionId: string): Promise<string | null> {
    const raws = sessionId.startsWith("muse_") ? [sessionId, sessionId.slice("muse_".length)] : [sessionId];
    for (const raw of raws) {
      if (!raw || raw.includes("..") || raw.includes("\0")) continue;
      const slash = raw.indexOf("/");
      if (slash >= 0) {
        const parent = raw.slice(0, slash);
        const leaf = raw.slice(slash + 1);
        const sub = leaf.startsWith("agent-") ? leaf.slice("agent-".length) : leaf;
        if (!parent || !sub || parent.includes("/") || sub.includes("/")) continue;
        const found = await this.findSessionDir(
          (dir) =>
            basename(dir) === sub &&
            basename(dirname(dir)) === "subagent" &&
            basename(dirname(dirname(dir))) === parent,
        );
        if (found) return found;
        continue;
      }
      // A top-level query must not match a subagent leaf sharing the
      // basename: its derived runtime id (<parent>/agent-<sub>) can never
      // equal the query, and returning it would make the exact-ID filter
      // report "no transcript found" for an existing session.
      const found = await this.findSessionDir(
        (dir) => basename(dir) === raw && basename(dirname(dir)) !== "subagent",
      );
      if (found) return found;
    }
    return null;
  }

  /** Directory-name walk for resolveSession: no file contents are read. */
  private async findSessionDir(match: (dir: string) => boolean): Promise<string | null> {
    const stack: string[] = [this.sessionsPath];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (match(dir)) {
        const candidate = join(dir, "session.jsonl");
        try {
          if ((await fs.stat(candidate)).isFile()) return candidate;
        } catch {
          // Matched a same-named dir without the transcript; keep looking.
        }
      }
      for (const ent of entries) {
        if (ent.isDirectory()) stack.push(join(dir, ent.name));
      }
    }
    return null;
  }

  async parseSession(path: string, pacing: JsonlParsePacing = {}): Promise<SessionChunk | null> {
    const turns: Turn[] = [];
    let startedAt = "";
    let endedAt = "";
    let projectDir = "";
    let model = "";

    const raw = await fs.readFile(path, "utf8");
    const totalBytes = Buffer.byteLength(raw, "utf8") + 1;

    await forEachJsonLinePaced(
      raw,
      (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let row: Record<string, unknown>;
        try {
          row = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }

        const outerTs = museTimestamp(row["recorded_at"]);
        const payload =
          (row["payload"] as Record<string, unknown> | undefined) ?? {};
        const ptype = row["payload_type"];

        if (ptype === "runtime.session.metadata") {
          const rec = payload["record"] as Record<string, unknown> | undefined;
          if (rec) {
            if (!projectDir && typeof rec["workspace_root"] === "string") {
              projectDir = rec["workspace_root"];
            }
            if (!model && typeof rec["model"] === "string") {
              model = rec["model"];
            }
          }
          return;
        }

        for (const turn of extractTurns(ptype, payload, outerTs)) {
          if (turn.timestamp && !startedAt) startedAt = turn.timestamp;
          if (turn.timestamp) endedAt = turn.timestamp;
          turns.push(turn);
        }
      },
      pacing,
    );

    if (turns.length === 0) return null;

    const transcript = turns.map((t) => `[${t.role}] ${t.text}`).join("\n\n");
    const duration = durationMinutes(startedAt, endedAt);
    const label = provisionalLabel(turns);

    const runtimeSessionId = museRuntimeSessionId(path);
    const chunk: SessionChunk = {
      id: safeSessionId("muse", runtimeSessionId),
      runtime: this.runtimeVersion,
      runtimeSessionId,
      sourcePath: path,
      startedAt,
      endedAt,
      durationMin: duration,
      turnCount: turns.length,
      byteRange: [0, totalBytes],
      projectDir,
      gitBranch: "",
      text: transcript,
      label,
    };
    return model ? { ...chunk, model } : chunk;
  }

  private async walk(
    dir: string,
    seen: Set<string>,
    out: { mtime: number; path: string }[],
    since: Date | undefined,
    prune = false,
    depth = 0,
  ): Promise<void> {
    // Only session-id dirs (depth 4: YYYY/MM/DD/<id>) are pruned: a new
    // session bumps only its own <id>/ dir and ancestors, never the
    // intermediate year/month/day dirs, so pruning on intermediate mtimes
    // would hide new sessions until the next full scan. Appends to known
    // files are still caught through the scan-once known-path union.
    // A new nested subagent (<id>/subagent/<subid>/) bumps only subagent/,
    // never <id>/ itself, so a stale session dir with a fresh subagent
    // subtree is still entered (mirrors the claude-code uuid/subagents
    // gating); a stale subagent/ dir with a fresh grandchild is entered
    // too. Deeper levels are never gated: once <id>/ is entered the walk
    // below it is complete, so a gate that passes on grandchild freshness
    // cannot be re-pruned on descent.
    if (prune && since && depth === 4 && !dirChangedSince(dir, since.getTime()) && !subagentFresh(dir, since.getTime())) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await this.walk(full, seen, out, since, prune, depth + 1);
      } else if (ent.isFile() && ent.name === "session.jsonl") {
        if (seen.has(full)) continue;
        seen.add(full);
        let st;
        try {
          st = await fs.stat(full);
        } catch {
          continue;
        }
        if (st.size === 0) continue;
        if (!prune && since && st.mtime < since) continue;
        out.push({ mtime: st.mtimeMs, path: full });
      }
    }
  }
}

// ── event extraction ─────────────────────────────────────────────────────

function extractTurns(
  outerType: unknown,
  payload: Record<string, unknown>,
  outerTs: string,
): Turn[] {
  if (outerType === "runtime.user_intent.accepted") {
    if (payload["surface"] !== "main") return [];
    const blocks = payload["refill_blocks"];
    if (!Array.isArray(blocks)) return [];
    const text = blocks
      .filter(
        (b): b is Record<string, unknown> =>
          typeof b === "object" &&
          b !== null &&
          b["kind"] === "text" &&
          typeof b["text"] === "string",
      )
      .map((b) => b["text"] as string)
      .join("")
      .trim();
    if (!text) return [];
    return [{ role: "user", text, timestamp: outerTs }];
  }

  if (outerType === "runtime.session") {
    const event = payload["event"];
    if (typeof event !== "object" || event === null) return [];
    const ev = event as Record<string, unknown>;
    if (ev["kind"] === "assistant_message_committed") {
      const text = ev["text"];
      if (typeof text !== "string" || !text.trim()) return [];
      return [{ role: "assistant", text, timestamp: outerTs }];
    }
    if (ev["kind"] === "assistant_tool_calls_committed") {
      const calls = ev["calls"] ?? ev["tool_calls"];
      if (!Array.isArray(calls)) return [];
      return calls.map((c): Turn => {
        const name =
          typeof c === "object" && c !== null && typeof (c as Record<string, unknown>)["name"] === "string"
            ? ((c as Record<string, unknown>)["name"] as string)
            : "tool";
        return { role: "assistant", text: `[tool_use: ${name}]`, timestamp: outerTs };
      });
    }
    if (ev["kind"] === "tool_result_batch_committed") {
      const results = ev["results"];
      if (!Array.isArray(results)) return [];
      const turns: Turn[] = [];
      for (const res of results) {
        if (typeof res !== "object" || res === null) continue;
        const text = (res as Record<string, unknown>)["text"];
        if (typeof text !== "string" || !text.trim()) continue;
        const preview = text.slice(0, TOOL_RESULT_PREVIEW_CHARS);
        const ellipsis = text.length > TOOL_RESULT_PREVIEW_CHARS ? "…" : "";
        turns.push({
          role: "assistant",
          text: `[tool_result: ${preview}${ellipsis}]`,
          timestamp: outerTs,
        });
      }
      return turns;
    }
    return [];
  }

  return [];
}

function provisionalLabel(turns: ReadonlyArray<Turn>): string {
  for (const t of turns) {
    if (t.role !== "user") continue;
    const firstLine = t.text.split("\n", 1)[0]?.trim();
    if (firstLine) return firstLine.slice(0, 80);
  }
  return "Untitled session";
}
