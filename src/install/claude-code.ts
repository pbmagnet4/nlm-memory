/**
 * `nlm connect claude-code` / `nlm disconnect claude-code` — writes the
 * nlm-memory MCP server block into ~/.mcp.json and removes it on disconnect.
 *
 * ~/.mcp.json is the global MCP config file that Claude Code reads on
 * startup. We merge our entry into the existing mcpServers object rather
 * than replacing the file, so other MCP servers the user has configured are
 * preserved.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClaudeHookEvent } from "../core/hook/claude-settings.js";
import { buildMcpBlock, isStdioBlock, type McpTransport } from "./mcp-block.js";

export interface ConnectClaudeCodeOptions {
  readonly nlmBinPath: string;
  readonly nodeExecPath: string;
  readonly dryRun?: boolean;
  /** Defaults to "http" — see mcp-block.ts for why. */
  readonly transport?: McpTransport;
  readonly token?: string;
  readonly port?: string;
}

export interface ConnectClaudeCodeReport {
  readonly mcpConfigPath: string;
  readonly alreadyPresent: boolean;
  readonly written: boolean;
  readonly dryRun: boolean;
  readonly transport: McpTransport;
  /** True when an existing stdio block was rewritten to HTTP in place. */
  readonly migratedFromStdio: boolean;
}

export interface DisconnectClaudeCodeReport {
  readonly mcpConfigPath: string;
  readonly removed: boolean;
  readonly dryRun: boolean;
}

export function mcpConfigPath(): string {
  return process.env["NLM_MCP_CONFIG"] ?? join(homedir(), ".mcp.json");
}

/** User-scope registrations (`claude mcp add --scope user`) live here, not in ~/.mcp.json. */
export function claudeUserConfigPath(): string {
  return process.env["NLM_CLAUDE_USER_CONFIG"] ?? join(homedir(), ".claude.json");
}

/**
 * Project-scoped `.mcp.json` candidates for the current working context: the
 * cwd itself plus its git root (when different). Missing files are harmless —
 * `hasNlmMcpServer` treats them as unconfigured — so callers pass the result
 * straight into the candidate list.
 */
export function projectMcpPaths(cwd: string = process.cwd()): string[] {
  const out = [join(cwd, ".mcp.json")];
  try {
    const root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (root && root !== cwd) out.push(join(root, ".mcp.json"));
  } catch {
    // Not a git checkout (or git unavailable): cwd alone is the candidate.
  }
  return [...new Set(out)];
}

/** True when any of the given Claude Code config files registers the `nlm-memory` MCP server. */
export function hasNlmMcpServer(paths: readonly string[]): boolean {
  return paths.some((path) => {
    try {
      const cfg = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> };
      return Boolean(cfg.mcpServers && "nlm-memory" in cfg.mcpServers);
    } catch {
      return false; // missing or malformed: treated as unconfigured
    }
  });
}

function readConfig(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`${path} is not valid JSON. Fix or remove it, then re-run \`nlm connect claude-code\`.`);
  }
}

export function connectClaudeCode(opts: ConnectClaudeCodeOptions): ConnectClaudeCodeReport {
  const configPath = mcpConfigPath();
  const config = readConfig(configPath);
  const mcpServers = (config["mcpServers"] ?? {}) as Record<string, unknown>;
  const alreadyPresent = "nlm-memory" in mcpServers;
  const transport: McpTransport = opts.transport ?? "http";
  // Re-running connect on an install predating the HTTP default rewrites the
  // stale stdio block rather than leaving it, so existing users are carried
  // over instead of silently keeping a process-per-session config forever.
  const migratedFromStdio =
    transport === "http" && alreadyPresent && isStdioBlock(mcpServers["nlm-memory"]);

  // Built before the dry-run branch so a missing token fails the same way in
  // both modes — a dry run that "succeeds" then errors for real is a trap.
  const block = buildMcpBlock({
    transport,
    nlmBinPath: opts.nlmBinPath,
    nodeExecPath: opts.nodeExecPath,
    ...(opts.token ? { token: opts.token } : {}),
    ...(opts.port ? { port: opts.port } : {}),
  });

  if (!opts.dryRun) {
    mcpServers["nlm-memory"] = block;
    config["mcpServers"] = mcpServers;
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  }

  return {
    mcpConfigPath: configPath,
    alreadyPresent,
    written: !opts.dryRun,
    dryRun: opts.dryRun ?? false,
    transport,
    migratedFromStdio,
  };
}

// ── Hook install helper (shared by setup wizard + connect --with-hooks) ──────

export interface HookSpec {
  readonly event: ClaudeHookEvent;
  readonly script: string;
  readonly label: string;
}

export interface HookInstallOptions {
  readonly nodeExecPath: string;
  readonly hooks: ReadonlyArray<HookSpec>;
  readonly settingsPath: string;
  readonly addHook: (path: string, command: string, event?: ClaudeHookEvent) => void;
  readonly removeHook: (path: string, event?: ClaudeHookEvent | "*") => void;
  readonly buildHookCommand: (nodeExec: string, script: string, mode: "shadow" | "live") => string;
}

export interface HookInstallResult {
  readonly ok: boolean;
  readonly count: number;
  readonly failedLabel?: string;
  readonly errorMessage?: string;
}

/**
 * `nlm hook install` bakes `process.execPath` into every hook command
 * (~/.claude/settings.json). nvm users who later `nvm install`/`nvm use` a
 * different node version silently break every hook - Claude Code doesn't
 * surface hook subprocess stderr, so the failure is invisible. Detect the
 * nvm path shape so the installer can warn instead. (#151)
 */
export function detectNvmPinnedVersion(execPath: string, homeDir: string): string | null {
  const prefix = `${homeDir}/.nvm/versions/node/`;
  if (!execPath.startsWith(prefix)) return null;
  const version = execPath.slice(prefix.length).split("/")[0];
  return version || null;
}

export function nvmPinnedHookWarning(execPath: string, homeDir: string): string | null {
  const version = detectNvmPinnedVersion(execPath, homeDir);
  if (!version) return null;
  return `hooks pin node ${version}; after an nvm upgrade re-run: nlm hook install`;
}

export function installClaudeCodeHooks(opts: HookInstallOptions): HookInstallResult {
  const installed: HookSpec[] = [];
  for (const spec of opts.hooks) {
    try {
      const command = opts.buildHookCommand(opts.nodeExecPath, spec.script, "live");
      opts.addHook(opts.settingsPath, command, spec.event);
      installed.push(spec);
    } catch (e) {
      for (const prior of installed) opts.removeHook(opts.settingsPath, prior.event);
      return { ok: false, count: installed.length, failedLabel: spec.label, errorMessage: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: true, count: installed.length };
}

export function disconnectClaudeCode(opts?: { dryRun?: boolean }): DisconnectClaudeCodeReport {
  const configPath = mcpConfigPath();
  const config = readConfig(configPath);
  const mcpServers = config["mcpServers"] as Record<string, unknown> | undefined;

  if (!mcpServers || !("nlm-memory" in mcpServers)) {
    return { mcpConfigPath: configPath, removed: false, dryRun: opts?.dryRun ?? false };
  }

  if (!opts?.dryRun) {
    delete mcpServers["nlm-memory"];
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  }

  return { mcpConfigPath: configPath, removed: true, dryRun: opts?.dryRun ?? false };
}
