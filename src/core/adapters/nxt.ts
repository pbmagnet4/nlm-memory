/**
 * Nxt adapter.
 *
 * Reads the conversations of the Nxt coding harness from its state folder
 * (`$NXT_STATE_HOME/os`, else `~/.local/state/nxt/os`):
 *
 *   workspaces/<key>/sessions/<uuid>.jsonl   chats in a project
 *   chats/sessions/<uuid>.jsonl              chats without one
 *   <uuid>.yaml beside each                  id, engine, legs, cwd, title
 *
 * Log format (confirmed 2026-12-24): one entry per line, append-only.
 *   - `role: user` with `text`. `origin: nxtos` marks a host notice.
 *   - `role: assistant` with `text`: one line per streamed chunk, so a run of
 *     them is one turn, joined with nothing between. An `event` key marks a
 *     permission prompt, not prose.
 *   - `role: system`, `event: tool | tool_settled | handoff | ...`.
 *
 * The same folder records conversations held with other engines (Claude Code,
 * Codex, ...), which NLM already reads from those runtimes' own stores. Only
 * the legs run by the native engine are read here; `handoff` entries say where
 * a conversation changed hands.
 */

import { promises as fs, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  DetectionResult,
  DiscoverOptions,
  SessionChunk,
  TranscriptAdapter,
} from "@ports/transcript-adapter.js";
import { dirChangedSince, durationMinutes, normalizeTimestamp, safeSessionId } from "./common.js";

const NATIVE_ENGINE = "nxtagent";
const TOOL_RESULT_PREVIEW_CHARS = 240;
const SESSION_ID = /^[A-Za-z0-9-]+$/;

export interface NxtAdapterOptions {
  readonly statePath?: string;
  readonly idleMinutes?: number;
}

interface Turn {
  readonly role: "user" | "assistant";
  text: string;
}

export function defaultNxtStatePath(): string {
  const stateHome = process.env["NXT_STATE_HOME"]?.trim() || join(homedir(), ".local", "state", "nxt");
  return join(stateHome, "os");
}

export class NxtAdapter implements TranscriptAdapter {
  readonly name = "nxt";
  readonly runtimeVersion = "nxt/1.0";
  readonly transcriptKind = "nxt-jsonl";
  readonly idleMinutes: number;
  private readonly statePath: string;

  constructor(opts: NxtAdapterOptions = {}) {
    this.statePath = opts.statePath ?? defaultNxtStatePath();
    this.idleMinutes = opts.idleMinutes ?? 15;
  }

  detect(): DetectionResult {
    const p = this.statePath;
    if (existsSync(p) && statSync(p).isDirectory()) {
      return { adapterName: this.name, enabled: true, path: p, hint: null };
    }
    return {
      adapterName: this.name,
      enabled: false,
      path: null,
      hint: "Nxt state directory is missing or not a directory.",
    };
  }

  async discover(options: DiscoverOptions = {}): Promise<ReadonlyArray<string>> {
    const since = options.since;
    const found: { mtime: number; path: string }[] = [];
    for (const dir of await this.sessionDirs()) {
      if (since && options.pruneUnchangedDirs && !dirChangedSince(dir, since.getTime())) continue;
      for (const name of await listNames(dir)) {
        if (!name.endsWith(".jsonl")) continue;
        const path = join(dir, name);
        try {
          const st = await fs.stat(path);
          if (!st.isFile() || st.size === 0) continue;
          if (since && st.mtime < since) continue;
          found.push({ mtime: st.mtimeMs, path });
        } catch {
          continue;
        }
      }
    }
    found.sort((a, b) => a.mtime - b.mtime);
    return found.map((f) => f.path);
  }

  async resolveSession(sessionId: string): Promise<string | null> {
    const raw = sessionId.startsWith("nxt_") ? sessionId.slice("nxt_".length) : sessionId;
    if (!SESSION_ID.test(raw)) return null;
    for (const dir of await this.sessionDirs()) {
      const path = join(dir, `${raw}.jsonl`);
      if (existsSync(path)) return path;
    }
    return null;
  }

  /**
   * True when Nxt deleted this conversation: its record and its log are both
   * gone from a sessions folder that is still there. A missing folder says
   * nothing (a moved home, an unmounted disk), so it never counts.
   */
  async sourceDeleted(path: string): Promise<boolean> {
    const dir = dirname(path);
    if (basename(dir) !== "sessions" || !path.startsWith(join(this.statePath, "/"))) return false;
    let names: ReadonlyArray<string>;
    try {
      names = await fs.readdir(dir);
    } catch {
      return false;
    }
    const id = basename(path, ".jsonl");
    return !names.includes(`${id}.jsonl`) && !names.includes(`${id}.yaml`);
  }

  async parseSession(path: string): Promise<SessionChunk | null> {
    const rawId = basename(path, ".jsonl");
    const record = await readRecord(path.replace(/\.jsonl$/, ".yaml"));
    if (!record) return null;
    const raw = await fs.readFile(path, "utf8");

    let engine = firstEngine(record);
    const turns: Turn[] = [];
    let startedAt = "";
    let endedAt = "";
    let inReply = false;

    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let entry: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed)) continue;
        entry = parsed;
      } catch {
        continue;
      }
      if (entry["event"] === "handoff") {
        engine = typeof entry["to"] === "string" ? entry["to"] : "";
        inReply = false;
        continue;
      }
      if (engine !== NATIVE_ENGINE) continue;

      const reply = entry["role"] === "assistant" && !("event" in entry) && typeof entry["text"] === "string";
      const last = turns[turns.length - 1];
      if (reply && inReply && last) {
        last.text += entry["text"] as string;
      } else {
        const turn = toTurn(entry, reply);
        inReply = reply;
        if (!turn) continue;
        turns.push(turn);
      }
      const ts = normalizeTimestamp(entry["ts"]);
      if (ts) {
        if (!startedAt) startedAt = ts;
        endedAt = ts;
      }
    }

    const kept = turns.filter((t) => t.text.trim());
    if (!kept.some((t) => t.role === "user")) return null;
    if (!startedAt) startedAt = endedAt = normalizeTimestamp(record["created"]);

    return {
      id: safeSessionId("nxt", rawId),
      runtime: this.runtimeVersion,
      runtimeSessionId: rawId,
      sourcePath: path,
      startedAt,
      endedAt,
      durationMin: durationMinutes(startedAt, endedAt),
      turnCount: kept.length,
      byteRange: [0, Buffer.byteLength(raw, "utf8")],
      projectDir: typeof record["cwd"] === "string" ? record["cwd"] : "",
      gitBranch: kept.some((t) => t.role === "assistant") ? "" : "aborted",
      text: kept.map((t) => `[${t.role}] ${t.text.trim()}`).join("\n\n"),
      label: provisionalLabel(kept),
    };
  }

  private async sessionDirs(): Promise<string[]> {
    const workspaces = join(this.statePath, "workspaces");
    return [
      join(this.statePath, "chats", "sessions"),
      ...(await listNames(workspaces)).map((key) => join(workspaces, key, "sessions")),
    ];
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

async function listNames(dir: string): Promise<ReadonlyArray<string>> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

async function readRecord(path: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await fs.readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const record: unknown = parseYaml(text);
    return isRecord(record) ? record : null;
  } catch {
    return null;
  }
}

/** The engine the conversation opened with: `engine` names only the current leg. */
function firstEngine(record: Record<string, unknown>): string {
  const legs = record["legs"];
  const first: unknown = Array.isArray(legs) && legs.length > 0 ? legs[0] : record;
  const engine = isRecord(first) ? first["engine"] : "";
  return typeof engine === "string" ? engine : "";
}

function toTurn(entry: Record<string, unknown>, reply: boolean): Turn | null {
  if (reply) return { role: "assistant", text: entry["text"] as string };
  if (entry["role"] === "user" && typeof entry["text"] === "string") {
    return entry["origin"] === "nxtos" ? null : { role: "user", text: entry["text"] };
  }
  if (entry["event"] === "tool") {
    const name = entry["tool"] || entry["label"] || "tool";
    return { role: "assistant", text: `[tool_use: ${String(name)}]` };
  }
  if (entry["event"] === "tool_settled" && typeof entry["output"] === "string" && entry["output"].trim()) {
    const output = entry["output"].trim();
    const cut = output.length > TOOL_RESULT_PREVIEW_CHARS ? "..." : "";
    return { role: "assistant", text: `[tool_result: ${output.slice(0, TOOL_RESULT_PREVIEW_CHARS)}${cut}]` };
  }
  return null;
}

function provisionalLabel(turns: ReadonlyArray<Turn>): string {
  for (const t of turns) {
    if (t.role !== "user") continue;
    const firstLine = t.text.trim().split("\n", 1)[0]?.trim();
    if (firstLine) return firstLine.slice(0, 80);
  }
  return "Untitled session";
}
