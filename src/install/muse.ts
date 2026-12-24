/**
 * `nlm connect muse` / `nlm disconnect muse` — registers the nlm-memory MCP
 * server and optional NLM lifecycle hooks (SessionStart, UserPromptSubmit, Stop)
 * in ~/.config/muse/settings.json without disturbing NxtMCP or NxtHooks entries.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mcpEndpointUrl } from "./mcp-block.js";

export interface ConnectMuseOptions {
  /** Path to plugin/scripts directory (containing session-start-hook.mjs, etc.). */
  readonly pluginScriptsDir: string;
  readonly token?: string;
  readonly withHooks?: boolean;
  readonly dryRun?: boolean;
  readonly settingsPath?: string;
}

export interface ConnectMuseReport {
  readonly settingsPath: string;
  readonly mcpAdded: boolean;
  readonly hooksAdded: number;
  readonly written: boolean;
  readonly dryRun: boolean;
}

export interface DisconnectMuseReport {
  readonly settingsPath: string;
  readonly mcpRemoved: boolean;
  readonly hooksRemoved: number;
  readonly written: boolean;
  readonly dryRun: boolean;
}

export function museSettingsPath(): string {
  return process.env["NLM_MUSE_SETTINGS_PATH"] ?? join(homedir(), ".config", "muse", "settings.json");
}

/** Float ~/.local/share/nxt/os/nlm/versions/<ver>/app/plugin/scripts -> current/app/plugin/scripts. */
function floatScriptsDir(dir: string): string {
  return dir.replace(
    /\/\.local\/share\/nxt\/os\/nlm\/versions\/[^/]+/,
    "/.local/share/nxt/os/nlm/current",
  );
}

const HOOK_EVENTS: ReadonlyArray<{ readonly event: string; readonly script: string }> = [
  { event: "SessionStart", script: "session-start-hook.mjs" },
  { event: "UserPromptSubmit", script: "prompt-recall-hook.mjs" },
  { event: "Stop", script: "stop-hook.mjs" },
];

function isNlmHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const hooks = (entry as Record<string, unknown>)["hooks"];
  if (!Array.isArray(hooks)) return false;
  return hooks.some(
    (h) =>
      h &&
      typeof h === "object" &&
      typeof (h as Record<string, unknown>)["command"] === "string" &&
      ((h as Record<string, unknown>)["command"] as string).includes("NLM_HOOK_RUNTIME=muse"),
  );
}

function readSettings(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export function connectMuse(opts: ConnectMuseOptions): ConnectMuseReport {
  const settingsPath = opts.settingsPath ?? museSettingsPath();
  const dryRun = Boolean(opts.dryRun);
  const withHooks = opts.withHooks ?? true;
  const settings = readSettings(settingsPath);

  const mcpServers =
    settings["mcpServers"] && typeof settings["mcpServers"] === "object" && !Array.isArray(settings["mcpServers"])
      ? { ...(settings["mcpServers"] as Record<string, unknown>) }
      : {};

  let mcpAdded = false;
  if (!mcpServers["nlm-memory"]) {
    const token = opts.token ?? process.env["NLM_MCP_TOKEN"] ?? "";
    mcpServers["nlm-memory"] = {
      type: "streamable-http",
      url: mcpEndpointUrl(),
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      enabled: true,
      mode: "optional",
    };
    settings["mcpServers"] = mcpServers;
    mcpAdded = true;
  }

  let hooksAdded = 0;
  if (withHooks) {
    const scriptsDir = floatScriptsDir(opts.pluginScriptsDir);
    const hooksObj =
      settings["hooks"] && typeof settings["hooks"] === "object" && !Array.isArray(settings["hooks"])
        ? { ...(settings["hooks"] as Record<string, unknown>) }
        : {};

    for (const { event, script } of HOOK_EVENTS) {
      const existing = Array.isArray(hooksObj[event]) ? [...(hooksObj[event] as unknown[])] : [];
      const command = `NLM_HOOK_RUNTIME=muse node "${join(scriptsDir, script)}"`;
      const already = existing.some(
        (e) =>
          e &&
          typeof e === "object" &&
          Array.isArray((e as Record<string, unknown>)["hooks"]) &&
          ((e as Record<string, unknown>)["hooks"] as Array<Record<string, unknown>>).some(
            (h) => h["command"] === command,
          ),
      );
      if (!already) {
        const cleaned = existing.filter((e) => !isNlmHookEntry(e));
        cleaned.push({ hooks: [{ type: "command", command, timeout: 10 }] });
        hooksObj[event] = cleaned;
        hooksAdded++;
      }
    }
    if (hooksAdded > 0) {
      settings["hooks"] = hooksObj;
    }
  }

  const changed = mcpAdded || hooksAdded > 0;
  if (changed && !dryRun) {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
  }

  return { settingsPath, mcpAdded, hooksAdded, written: changed && !dryRun, dryRun };
}

export function disconnectMuse(opts: { readonly dryRun?: boolean; readonly settingsPath?: string } = {}): DisconnectMuseReport {
  const settingsPath = opts.settingsPath ?? museSettingsPath();
  const dryRun = Boolean(opts.dryRun);
  if (!existsSync(settingsPath)) {
    return { settingsPath, mcpRemoved: false, hooksRemoved: 0, written: false, dryRun };
  }
  const settings = readSettings(settingsPath);
  let mcpRemoved = false;
  if (settings["mcpServers"] && typeof settings["mcpServers"] === "object") {
    const mcpServers = { ...(settings["mcpServers"] as Record<string, unknown>) };
    if ("nlm-memory" in mcpServers) {
      delete mcpServers["nlm-memory"];
      settings["mcpServers"] = mcpServers;
      mcpRemoved = true;
    }
  }

  let hooksRemoved = 0;
  if (settings["hooks"] && typeof settings["hooks"] === "object") {
    const hooksObj = { ...(settings["hooks"] as Record<string, unknown>) };
    for (const { event } of HOOK_EVENTS) {
      if (!Array.isArray(hooksObj[event])) continue;
      const before = hooksObj[event] as unknown[];
      const after = before.filter((e) => !isNlmHookEntry(e));
      if (after.length !== before.length) {
        hooksRemoved += before.length - after.length;
        hooksObj[event] = after;
      }
    }
    if (hooksRemoved > 0) {
      settings["hooks"] = hooksObj;
    }
  }

  const changed = mcpRemoved || hooksRemoved > 0;
  if (changed && !dryRun) {
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
  }

  return { settingsPath, mcpRemoved, hooksRemoved, written: changed && !dryRun, dryRun };
}
