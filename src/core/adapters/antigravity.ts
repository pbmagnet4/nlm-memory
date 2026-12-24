/**
 * Antigravity CLI adapter.
 *
 * Reads ~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl.
 *
 * File shape (confirmed 2026-12-24): one JSON object per line. Event types:
 *   - USER_INPUT: user prompt wrapped in <USER_REQUEST>...</USER_REQUEST> +
 *     optional <ADDITIONAL_METADATA> / <USER_SETTINGS_CHANGE> blocks.
 *   - PLANNER_RESPONSE: assistant response with `content` and/or `tool_calls`.
 *   - GENERIC / SYSTEM_MESSAGE: raw tool outputs and system notices (skipped).
 *
 * $ANTIGRAVITY_BRAIN_PATH overrides the default brain root directory.
 */

import { promises as fs, existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import type {
  DetectionResult,
  DiscoverOptions,
  SessionChunk,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import {
  durationMinutes,
  normalizeTimestamp,
  safeSessionId,
} from "./common.js";

export interface AntigravityAdapterOptions {
  readonly sessionsPath?: string;
  readonly idleMinutes?: number;
}

interface Turn {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: string;
}

export function defaultAntigravityPath(): string {
  return (
    process.env["ANTIGRAVITY_BRAIN_PATH"] ??
    join(homedir(), ".gemini", "antigravity-cli", "brain")
  );
}

export class AntigravityAdapter implements TranscriptAdapter {
  readonly name = "antigravity";
  readonly runtimeVersion = "antigravity/1.0";
  readonly transcriptKind = "antigravity-jsonl";

  private readonly sessionsPath: string;
  readonly idleMinutes: number;

  constructor(opts: AntigravityAdapterOptions = {}) {
    this.sessionsPath = opts.sessionsPath ?? defaultAntigravityPath();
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
      hint: "Antigravity brain directory is missing or not a directory.",
    };
  }

  async discover(options: DiscoverOptions = {}): Promise<ReadonlyArray<string>> {
    if (!existsSync(this.sessionsPath)) return [];

    let entries;
    try {
      entries = await fs.readdir(this.sessionsPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const found: { mtime: number; path: string }[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const transcriptPath = join(
        this.sessionsPath,
        ent.name,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      try {
        const st = await fs.stat(transcriptPath);
        if (!st.isFile() || st.size === 0) continue;
        if (options.since && st.mtime < options.since) continue;
        found.push({ mtime: st.mtimeMs, path: transcriptPath });
      } catch {
        continue;
      }
    }
    found.sort((a, b) => a.mtime - b.mtime);
    return found.map((f) => f.path);
  }

  async parseSession(path: string): Promise<SessionChunk | null> {
    const raw = await fs.readFile(path, "utf8");

    const turns: Turn[] = [];
    let startedAt = "";
    let endedAt = "";
    let totalBytes = 0;

    for (const line of raw.split("\n")) {
      totalBytes += Buffer.byteLength(line, "utf8") + 1;
      const trimmed = line.trim();
      if (!trimmed) continue;

      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const evtType = evt["type"];
      if (evtType !== "USER_INPUT" && evtType !== "PLANNER_RESPONSE") {
        continue;
      }

      const ts = normalizeTimestamp(evt["created_at"]);
      if (ts) {
        if (!startedAt) startedAt = ts;
        endedAt = ts;
      }

      if (evtType === "USER_INPUT") {
        const text = extractUserText(evt["content"]);
        if (!text) continue;
        turns.push({ role: "user", text, timestamp: ts });
      } else {
        const text = extractAssistantText(evt);
        if (!text) continue;
        turns.push({ role: "assistant", text, timestamp: ts });
      }
    }

    if (turns.length === 0) return null;

    const hasUser = turns.some((t) => t.role === "user");
    const hasAssistant = turns.some((t) => t.role === "assistant");
    const isAborted = hasUser && !hasAssistant;

    const transcript = turns.map((t) => `[${t.role}] ${t.text}`).join("\n\n");
    const duration = durationMinutes(startedAt, endedAt);
    const label = provisionalLabel(turns);
    const rawId = sessionIdFromPath(path);

    return {
      id: safeSessionId("antigravity", rawId),
      runtime: this.runtimeVersion,
      runtimeSessionId: rawId,
      sourcePath: path,
      startedAt,
      endedAt,
      durationMin: duration,
      turnCount: turns.length,
      byteRange: [0, totalBytes],
      projectDir: "",
      gitBranch: isAborted ? "aborted" : "",
      text: transcript,
      label,
    };
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function sessionIdFromPath(path: string): string {
  // <sessionsPath>/<uuid>/.system_generated/logs/transcript.jsonl
  const logsDir = dirname(path);
  const sysDir = dirname(logsDir);
  const sessionDir = dirname(sysDir);
  const id = basename(sessionDir);
  if (id && id !== "." && id !== "/") return id;
  return basename(path, ".jsonl");
}

function extractUserText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch?.[1]) {
    return reqMatch[1].trim();
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .trim();
}

function extractAssistantText(evt: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof evt["content"] === "string" && evt["content"].trim()) {
    parts.push(evt["content"].trim());
  }
  if (Array.isArray(evt["tool_calls"])) {
    for (const tc of evt["tool_calls"]) {
      if (tc && typeof tc === "object" && typeof (tc as Record<string, unknown>)["name"] === "string") {
        parts.push(`[tool_use: ${(tc as Record<string, unknown>)["name"] as string}]`);
      }
    }
  }
  return parts.join("\n");
}

function provisionalLabel(turns: ReadonlyArray<Turn>): string {
  for (const t of turns) {
    if (t.role !== "user") continue;
    const firstLine = t.text.split("\n", 1)[0]?.trim();
    if (firstLine) return firstLine.slice(0, 80);
  }
  return "Untitled session";
}
