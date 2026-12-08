/**
 * Codex adapter.
 *
 * Reads ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl files. Each rollout is
 * one session containing a `session_meta` header line plus a stream of
 * `event_msg`, `response_item`, `turn_context`, and `token_count` events.
 *
 * Conversation extraction reads `event_msg` payloads, never
 * `response_item.message`, because Codex stuffs AGENTS.md and permission
 * preambles into a synthetic `response_item.message` with role=user on
 * session start. Two shapes carry the real text: `user_message` /
 * `agent_message` (codex 0.148.0 only) and `item_completed` with a
 * `UserMessage` / `AgentMessage` item (every other version). A rollout has
 * one shape or the other, never both.
 *
 * Tool surface: `response_item.function_call` / `custom_tool_call` →
 * `[tool_use: <name>]`. `response_item.function_call_output` /
 * `custom_tool_call_output` → `[tool_result: <preview>]`. Reasoning,
 * web_search_call, turn_context, token_count, and task lifecycle events
 * are intentionally dropped — they are noise for recall purposes.
 *
 * Format reference: verified against Edward's ~/.codex/sessions on
 * 2026-10-28 (codex 0.118 through 0.165).
 */

import { promises as fs } from "node:fs";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type {
  DetectionResult,
  DiscoverOptions,
  SessionChunk,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import { dirChangedSince, durationMinutes, safeSessionId } from "./common.js";
import { forEachJsonLinePaced, type JsonlParsePacing } from "./jsonl-paced.js";

const TOOL_RESULT_PREVIEW_CHARS = 240;

export interface CodexAdapterOptions {
  readonly sessionsPath?: string;
  readonly idleMinutes?: number;
}

interface Turn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: string;
}

export class CodexAdapter implements TranscriptAdapter {
  readonly name = "codex";
  readonly runtimeVersion = "codex/1.0";
  readonly transcriptKind = "codex-jsonl";

  private readonly sessionsPath: string;
  readonly idleMinutes: number;

  constructor(opts: CodexAdapterOptions = {}) {
    this.sessionsPath =
      opts.sessionsPath ?? join(homedir(), ".codex", "sessions");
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
      hint: "Codex source directory is missing or not a directory.",
    };
  }

  async discover(options: DiscoverOptions = {}): Promise<ReadonlyArray<string>> {
    if (!existsSync(this.sessionsPath)) return [];

    const found: { mtime: number; path: string }[] = [];
    const seen = new Set<string>();
    // T3331 incremental scan: prune date-subtrees untouched since the high-
    // water mark; per-file `since` filtering is off in prune mode. Without
    // the flag this is the old behavior exactly.
    const prune = options.pruneUnchangedDirs === true && options.since !== undefined;

    await this.walk(this.sessionsPath, seen, found, options.since, prune);

    found.sort((a, b) => a.mtime - b.mtime);
    return found.map((f) => f.path);
  }

  async parseSession(path: string, pacing: JsonlParsePacing = {}): Promise<SessionChunk | null> {
    const turns: Turn[] = [];
    let startedAt = "";
    let endedAt = "";
    let projectDir = "";
    let runtimeSessionId = "";

    const raw = await fs.readFile(path, "utf8");
    const totalBytes = Buffer.byteLength(raw, "utf8") + 1;

    await forEachJsonLinePaced(
      raw,
      (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }

        const outerType = evt["type"];
        const outerTs = typeof evt["timestamp"] === "string" ? evt["timestamp"] : "";
        const payload =
          (evt["payload"] as Record<string, unknown> | undefined) ?? {};

        if (outerType === "session_meta") {
          // A forked rollout replays its parent's session_meta after its own; the first is this file's.
          if (!runtimeSessionId && typeof payload["id"] === "string") runtimeSessionId = payload["id"];
          if (!projectDir && typeof payload["cwd"] === "string") {
            projectDir = payload["cwd"];
          }
          const metaTs =
            typeof payload["timestamp"] === "string" ? payload["timestamp"] : outerTs;
          if (metaTs && !startedAt) startedAt = metaTs;
          if (metaTs) endedAt = metaTs;
          return;
        }

        const turn = extractTurn(outerType, payload, outerTs);
        if (!turn) return;

        if (turn.timestamp && !startedAt) startedAt = turn.timestamp;
        if (turn.timestamp) endedAt = turn.timestamp;
        turns.push(turn);
      },
      pacing,
    );

    if (turns.length === 0) return null;

    const transcript = turns.map((t) => `[${t.role}] ${t.text}`).join("\n\n");
    const duration = durationMinutes(startedAt, endedAt);
    const label = provisionalLabel(turns);

    const stem = basename(path, ".jsonl");
    const rawId = runtimeSessionId || stem;
    return {
      id: safeSessionId("codex", rawId),
      runtime: this.runtimeVersion,
      runtimeSessionId: runtimeSessionId || stem,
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
  }

  private async walk(
    dir: string,
    seen: Set<string>,
    out: { mtime: number; path: string }[],
    since: Date | undefined,
    prune = false,
    depth = 0,
  ): Promise<void> {
    // Only day dirs (depth 3+: YYYY/MM/DD[/...], the level directly
    // containing rollout files) are pruned: a new rollout bumps only DD/,
    // never MM/ or YYYY/. See muse.ts for the same shape.
    if (prune && since && depth >= 3 && !dirChangedSince(dir, since.getTime())) return;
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
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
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

function extractTurn(
  outerType: unknown,
  payload: Record<string, unknown>,
  outerTs: string,
): Turn | null {
  if (outerType === "event_msg") {
    const pType = payload["type"];
    if (pType === "user_message") {
      const text = typeof payload["message"] === "string" ? payload["message"] : "";
      if (!text.trim()) return null;
      return { role: "user", text, timestamp: outerTs };
    }
    if (pType === "agent_message") {
      const phase = payload["phase"];
      if (phase && phase !== "final_answer") return null;
      const text = typeof payload["message"] === "string" ? payload["message"] : "";
      if (!text.trim()) return null;
      return { role: "assistant", text, timestamp: outerTs };
    }
    if (pType === "item_completed") {
      const item = payload["item"];
      if (typeof item !== "object" || item === null) return null;
      const { type, phase, content } = item as Record<string, unknown>;
      if (type !== "UserMessage" && type !== "AgentMessage") return null;
      if (type === "AgentMessage" && phase && phase !== "final_answer") return null;
      const text = joinText(content);
      if (!text) return null;
      return { role: type === "UserMessage" ? "user" : "assistant", text, timestamp: outerTs };
    }
    return null;
  }

  if (outerType === "response_item") {
    const pType = payload["type"];
    if (pType === "function_call" || pType === "custom_tool_call") {
      const name = typeof payload["name"] === "string" ? payload["name"] : "tool";
      return { role: "assistant", text: `[tool_use: ${name}]`, timestamp: outerTs };
    }
    if (pType === "function_call_output" || pType === "custom_tool_call_output") {
      const output = payload["output"];
      const outStr = typeof output === "string" ? output : "";
      if (!outStr) return null;
      const preview = outStr.slice(0, TOOL_RESULT_PREVIEW_CHARS);
      const ellipsis = outStr.length > TOOL_RESULT_PREVIEW_CHARS ? "…" : "";
      return {
        role: "assistant",
        text: `[tool_result: ${preview}${ellipsis}]`,
        timestamp: outerTs,
      };
    }
    return null;
  }

  return null;
}

/** Joins the text parts of an `item_completed` message's content array. */
function joinText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const text = (part as Record<string, unknown> | null)?.["text"];
      return typeof text === "string" ? text : "";
    })
    .filter((t) => t.length > 0)
    .join("\n")
    .trim();
}

function provisionalLabel(turns: ReadonlyArray<Turn>): string {
  for (const t of turns) {
    if (t.role !== "user") continue;
    const firstLine = t.text.split("\n", 1)[0]?.trim();
    if (firstLine) return firstLine.slice(0, 80);
  }
  return "Untitled session";
}
