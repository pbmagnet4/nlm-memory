/**
 * Claude Code adapter.
 *
 * Reads ~/.claude/projects/<encoded-path>/<uuid>.jsonl files. Each .jsonl is
 * one session containing structured events (user/assistant messages, tool
 * uses, snapshots). The adapter discovers files and parses one into a
 * normalized SessionChunk. The scan_once incremental path lives in the
 * Scheduler (Phase D); this slice is pure parsing.
 *
 * Format reference: verified on Edward's machine 2026-05-07. Each line is
 * a JSON object with a `type` field. Relevant types: user, assistant.
 * Tool envelopes are summarized inline so the classifier sees the
 * conversational flow but not raw JSON payloads.
 */

import { promises as fs } from "node:fs";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { homedir } from "node:os";
import type {
  DetectionResult,
  DiscoverOptions,
  SessionChunk,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import { dirChangedSince, durationMinutes, safeSessionId } from "./common.js";

const TOOL_RESULT_PREVIEW_CHARS = 240;

export interface ClaudeCodeAdapterOptions {
  readonly projectsPath?: string;
  readonly idleMinutes?: number;
}

interface Turn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: string;
}

export class ClaudeCodeAdapter implements TranscriptAdapter {
  readonly name = "claude-code";
  readonly runtimeVersion = "claude-code/1.0";
  readonly transcriptKind = "claude-code-jsonl";

  private readonly projectsPath: string;
  readonly idleMinutes: number;

  constructor(opts: ClaudeCodeAdapterOptions = {}) {
    this.projectsPath =
      opts.projectsPath ?? join(homedir(), ".claude", "projects");
    this.idleMinutes = opts.idleMinutes ?? 15;
  }

  detect(): DetectionResult {
    const p = this.projectsPath;
    if (existsSync(p) && statSync(p).isDirectory()) {
      return { adapterName: this.name, enabled: true, path: p, hint: null };
    }
    return {
      adapterName: this.name,
      enabled: false,
      path: null,
      hint: "Claude Code source directory is missing or not a directory.",
    };
  }

  async discover(options: DiscoverOptions = {}): Promise<ReadonlyArray<string>> {
    if (!existsSync(this.projectsPath)) return [];

    const found: { mtime: number; path: string }[] = [];
    const seen = new Set<string>();

    // T3331 incremental scan: with pruning, an untouched directory cannot
    // hide a new file. In prune mode the per-file `since` filter is off:
    // files in an entered dir are returned regardless of age, and the
    // caller unions with its known paths (content appends never bump dir
    // mtime). Without the flag this is byte-for-byte the old behavior.
    const prune = options.pruneUnchangedDirs === true && options.since !== undefined;
    const sinceMs = options.since?.getTime() ?? 0;

    // Top-level sessions: <projects>/<project>/<uuid>.jsonl
    const projects = await fs.readdir(this.projectsPath, { withFileTypes: true });
    for (const proj of projects) {
      if (!proj.isDirectory()) continue;
      const projDir = join(this.projectsPath, proj.name);
      // A new top-level file bumps projDir; when it is untouched, only the
      // uuid/subagents levels below can hide anything new.
      const projFresh = !prune || dirChangedSince(projDir, sinceMs);
      const entries = await fs.readdir(projDir, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isFile() && extname(ent.name) === ".jsonl") {
          if (projFresh) {
            await this.maybeAdd(join(projDir, ent.name), seen, found, prune ? undefined : options.since);
          }
        } else if (ent.isDirectory()) {
          // Subagent transcripts: <project>/<uuid>/subagents/agent-<id>.jsonl
          // A new agent file bumps subagents/; a new subagents/ bumps the
          // uuid dir — neither bumps projDir, so both levels are gated.
          const subDir = join(projDir, ent.name, "subagents");
          if (!existsSync(subDir)) continue;
          if (prune && !dirChangedSince(join(projDir, ent.name), sinceMs) && !dirChangedSince(subDir, sinceMs)) continue;
          const subEntries = await fs.readdir(subDir, { withFileTypes: true });
          for (const sub of subEntries) {
            if (sub.isFile() && extname(sub.name) === ".jsonl") {
              await this.maybeAdd(join(subDir, sub.name), seen, found, prune ? undefined : options.since);
            }
          }
        }
      }
    }

    found.sort((a, b) => a.mtime - b.mtime);
    return found.map((f) => f.path);
  }

  async parseSession(path: string): Promise<SessionChunk | null> {
    const isSubagent = this.isSubagentPath(path);
    const turns: Turn[] = [];
    let startedAt = "";
    let endedAt = "";
    let projectDir = "";
    let gitBranch = "";
    let runtimeSessionId = "";
    let agentId = "";
    let agentSlug = "";
    let parentSessionId = "";
    let totalBytes = 0;

    let lastModel: string | undefined;
    const raw = await fs.readFile(path, "utf8");

    for (const line of raw.split("\n")) {
      totalBytes += Buffer.byteLength(line, "utf8") + 1; // +1 for newline
      const trimmed = line.trim();
      if (!trimmed) continue;

      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (!runtimeSessionId && typeof evt["sessionId"] === "string") {
        runtimeSessionId = evt["sessionId"];
      }
      if (isSubagent) {
        if (!agentId && typeof evt["agentId"] === "string") agentId = evt["agentId"];
        if (!agentSlug && typeof evt["slug"] === "string") agentSlug = evt["slug"];
        if (!parentSessionId && typeof evt["sessionId"] === "string") {
          parentSessionId = evt["sessionId"];
        }
      }
      if (!projectDir && typeof evt["cwd"] === "string") projectDir = evt["cwd"];
      if (!gitBranch && typeof evt["gitBranch"] === "string") gitBranch = evt["gitBranch"];

      const evtType = evt["type"];
      if (evtType !== "user" && evtType !== "assistant") continue;

      const msg = (evt["message"] as Record<string, unknown> | undefined) ?? {};

      if (evtType === "assistant" && typeof msg["model"] === "string" && msg["model"]) {
        lastModel = msg["model"] as string;
      }

      const text = extractText(msg["content"]);
      if (!text.trim()) continue;

      const cleaned = evtType === "user" ? stripEnvelopes(text) : text;
      if (!cleaned.trim()) continue;

      const timestamp =
        typeof evt["timestamp"] === "string" ? evt["timestamp"] : "";
      if (timestamp && !startedAt) startedAt = timestamp;
      if (timestamp) endedAt = timestamp;

      turns.push({ role: evtType, text: cleaned, timestamp });
    }

    if (turns.length === 0) return null;

    const transcript = turns.map((t) => `[${t.role}] ${t.text}`).join("\n\n");
    const duration = durationMinutes(startedAt, endedAt);
    let label = provisionalLabel(turns);

    if (isSubagent && agentId) {
      const slugTag = agentSlug || "anon";
      label = `[subagent ${slugTag}] ${label}`;
      return {
        id: safeSessionId("cc_sub", agentId),
        runtime: this.runtimeVersion,
        runtimeSessionId: `${parentSessionId || "unknown"}/agent-${agentId}`,
        sourcePath: path,
        startedAt,
        endedAt,
        durationMin: duration,
        turnCount: turns.length,
        byteRange: [0, totalBytes],
        projectDir,
        gitBranch,
        text: transcript,
        label,
        ...(lastModel ? { model: lastModel } : {}),
      };
    }

    const stem = basename(path, ".jsonl");
    const rawId = runtimeSessionId || stem;
    return {
      id: safeSessionId("cc", rawId),
      runtime: this.runtimeVersion,
      runtimeSessionId: runtimeSessionId || stem,
      sourcePath: path,
      startedAt,
      endedAt,
      durationMin: duration,
      turnCount: turns.length,
      byteRange: [0, totalBytes],
      projectDir,
      gitBranch,
      text: transcript,
      label,
      ...(lastModel ? { model: lastModel } : {}),
    };
  }

  private isSubagentPath(path: string): boolean {
    return basename(dirname(path)) === "subagents";
  }

  private async maybeAdd(
    path: string,
    seen: Set<string>,
    out: { mtime: number; path: string }[],
    since?: Date,
  ): Promise<void> {
    if (seen.has(path)) return;
    seen.add(path);
    let st;
    try {
      st = await fs.stat(path);
    } catch {
      return;
    }
    if (st.size === 0) return;
    if (since && st.mtime < since) return;
    out.push({ mtime: st.mtimeMs, path });
  }
}

// ── subagent metadata derivation ─────────────────────────────────────────

// Matches the `<parent>/agent-<id>` shape parseSession stamps onto
// runtimeSessionId for subagent chunks (see the isSubagent branch above).
const SUBAGENT_ID_PATTERN = /^(.+)\/agent-([^/]+)$/;
// Matches the `[subagent <slug>] ...` prefix parseSession stamps onto label
// for the same chunks.
const SUBAGENT_LABEL_PATTERN = /^\[subagent ([^\]]+)\]/;

/**
 * Re-derives subagent persona + parent link from a claude-code chunk's
 * already-computed `runtimeSessionId` and `label` — the same two fields the
 * ingest stamp site has on hand, without re-reading the raw transcript.
 * Reverse of the encoding parseSession performs above: id has no slash ->
 * top-level session ("orchestrator", no parent); id matches
 * `<parent>/agent-<id>` -> parent + persona parsed from the label's
 * `[subagent <slug>]` prefix. Any other shape is treated as malformed and
 * returns nulls rather than throwing.
 */
export function deriveSubagentMeta(
  runtimeSessionId: string,
  label: string,
): { persona: string | null; parentSessionId: string | null } {
  if (!runtimeSessionId.includes("/")) {
    return { persona: "orchestrator", parentSessionId: null };
  }
  const idMatch = SUBAGENT_ID_PATTERN.exec(runtimeSessionId);
  if (!idMatch) {
    return { persona: null, parentSessionId: null };
  }
  const parentSessionId = idMatch[1]!;
  const labelMatch = SUBAGENT_LABEL_PATTERN.exec(label);
  const persona = labelMatch ? labelMatch[1]!.trim() || null : null;
  return { persona, parentSessionId };
}

// ── content extraction ───────────────────────────────────────────────────

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    const btype = b["type"];
    if (btype === "text") {
      const t = b["text"];
      if (typeof t === "string" && t) parts.push(t);
    } else if (btype === "tool_use") {
      const name = typeof b["name"] === "string" ? b["name"] : "tool";
      parts.push(`[tool_use: ${name}]`);
    } else if (btype === "tool_result") {
      let res = b["content"];
      if (Array.isArray(res)) {
        res = res
          .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
          .map((x) => (typeof x["text"] === "string" ? (x["text"] as string) : ""))
          .join("\n");
      }
      if (typeof res === "string" && res) {
        const preview = res.slice(0, TOOL_RESULT_PREVIEW_CHARS);
        const ellipsis = res.length > TOOL_RESULT_PREVIEW_CHARS ? "…" : "";
        parts.push(`[tool_result: ${preview}${ellipsis}]`);
      }
    } else if (btype === "image") {
      parts.push("[image]");
    }
  }
  return parts.filter((p) => p).join("\n");
}

const IDE_TAG_RE = /<ide_[^>]*>[\s\S]*?<\/ide_[^>]*>/g;
const IDE_SELF_RE = /<ide_[^/]*?\/>/g;
const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const COMMAND_RE = /<command-(?:name|message|args)>[^<]*<\/command-(?:name|message|args)>/g;

function stripEnvelopes(text: string): string {
  return text
    .replace(IDE_TAG_RE, "")
    .replace(IDE_SELF_RE, "")
    .replace(REMINDER_RE, "")
    .replace(COMMAND_RE, "")
    .trim();
}

function provisionalLabel(turns: ReadonlyArray<Turn>): string {
  for (const t of turns) {
    if (t.role !== "user") continue;
    const cleaned = stripEnvelopes(t.text);
    if (!cleaned) continue;
    const firstLine = cleaned.split("\n", 1)[0]?.trim();
    if (firstLine) return firstLine.slice(0, 80);
  }
  return "Untitled session";
}
