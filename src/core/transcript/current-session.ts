/**
 * Resolve the live runtime transcript for "this session" — the backing for
 * `nlm transcript current`, which session-close's scanner normalizes through.
 *
 * Runtime-agnostic: it only uses TranscriptAdapter.discover/parseSession, so
 * every registered adapter works without format-specific code. An exact
 * runtime session ID wins; otherwise the newest session whose projectDir is the
 * requested cwd. No match is null, never a guess.
 */

import { join, resolve } from "node:path";
import type { SourceRow } from "../sources/source-registry.js";
import { adapterFromSource } from "../adapters/from-source.js";
import { CodexAdapter } from "../adapters/codex.js";
import type { SessionChunk, TranscriptAdapter } from "@ports/transcript-adapter.js";

export type CurrentSessionSelection = "exact-session-id" | "latest-in-project";

export interface CurrentSessionOptions {
  readonly adapters: ReadonlyArray<TranscriptAdapter>;
  readonly sessionId?: string;
  readonly cwd?: string;
  /** Discovery lookback for the newest-in-project path; ignored for an exact ID. */
  readonly since?: Date;
}

export interface CurrentSessionResult {
  readonly adapterName: string;
  readonly selection: CurrentSessionSelection;
  readonly session: SessionChunk;
}

type Env = Readonly<Record<string, string | undefined>>;

export function adapterForCurrentSession(source: SourceRow, env: Env): TranscriptAdapter | null {
  // A client profile's active transcript is separate from the daemon's registered store.
  if (source.kind === "codex" && env["CODEX_HOME"]) {
    return new CodexAdapter({ sessionsPath: join(env["CODEX_HOME"], "sessions") });
  }
  return adapterFromSource(source);
}

const RUNTIME_ALIASES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "ag": ["antigravity"],
  "antigravity": ["antigravity"],
  "claude": ["claude-code"],
  "claude-code": ["claude-code"],
  "codex": ["codex"],
  "hermes": ["hermes-agent", "hermes"],
  "hermes-agent": ["hermes-agent"],
  "muse": ["muse"],
  "nxt": ["nxt"],
  "opencode": ["opencode"],
  "open-code": ["opencode"],
  "pi": ["pi"],
};

/** Each runtime's own session-ID env vars, in detection order. Nxt is last: a
 *  runtime started from inside an Nxt chat inherits NXT_SESSION_ID, and the
 *  inner one is the current session. */
const SESSION_ENV: ReadonlyArray<readonly [string, ReadonlyArray<string>, ReadonlyArray<string>]> = [
  ["codex", ["CODEX_SESSION_ID", "CODEX_THREAD_ID"], ["codex"]],
  ["claude-code", ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID"], ["claude-code"]],
  ["hermes-agent", ["HERMES_SESSION_ID"], ["hermes-agent", "hermes"]],
  ["pi", ["PI_SESSION_ID"], ["pi"]],
  ["opencode", ["OPENCODE_SESSION_ID"], ["opencode"]],
  ["antigravity", ["ANTIGRAVITY_SESSION_ID"], ["antigravity"]],
  ["nxt", ["NXT_SESSION_ID"], ["nxt"]],
];

/** Adapter names for `--runtime`; `auto` reads the runtime from its session env
 *  var and is undefined (every adapter) when none is set. */
export function runtimeAdapterNames(runtime: string, env: Env): ReadonlyArray<string> | undefined {
  if (runtime === "auto") {
    for (const [, vars, names] of SESSION_ENV) {
      if (vars.some((v) => env[v])) return names;
    }
    return undefined;
  }
  const names = RUNTIME_ALIASES[runtime.toLowerCase()];
  if (!names) {
    throw new Error(
      `unsupported runtime ${runtime}; expected auto, ${Object.keys(RUNTIME_ALIASES).join(", ")}`,
    );
  }
  return names;
}

/** The first session-ID env var belonging to one of `adapterNames`, else NXT_SESSION_ID. */
export function sessionIdFromEnvironment(adapterNames: ReadonlyArray<string> | undefined, env: Env): string | undefined {
  const allowed = adapterNames ? new Set(adapterNames) : null;
  for (const [adapterName, vars] of SESSION_ENV) {
    if (allowed && !allowed.has(adapterName)) continue;
    const id = vars.map((v) => env[v]).find(Boolean);
    if (id) return id;
  }
  return env["NXT_SESSION_ID"] || undefined;
}

function endedAtMs(chunk: SessionChunk): number {
  const ended = Date.parse(chunk.endedAt);
  if (Number.isFinite(ended)) return ended;
  const started = Date.parse(chunk.startedAt);
  return Number.isFinite(started) ? started : 0;
}

export async function findCurrentSession(options: CurrentSessionOptions): Promise<CurrentSessionResult | null> {
  const candidates: { adapterName: string; session: SessionChunk; ref?: string }[] = [];
  await Promise.all(
    options.adapters.map(async (adapter) => {
      if (options.sessionId && adapter.resolveSession) {
        // T3335 pinned path: resolve the one session directly. A null means
        // this adapter holds no such session — never fall back to a full
        // discover+parse-all scan of a multi-GB store.
        let ref: string | null;
        try {
          ref = await adapter.resolveSession(options.sessionId);
        } catch {
          return; // one broken runtime store must not hide the others
        }
        if (!ref) return;
        let session: SessionChunk | null;
        try {
          session = await adapter.parseSession(ref);
        } catch {
          return;
        }
        if (session) candidates.push({ adapterName: adapter.name, session, ref });
        return;
      }
      let refs: ReadonlyArray<string>;
      try {
        refs = await adapter.discover(options.sessionId || !options.since ? {} : { since: options.since });
      } catch {
        return; // one broken runtime store must not hide the others
      }
      const parsed = await Promise.all(refs.map((ref) => adapter.parseSession(ref).catch(() => null)));
      for (const session of parsed) {
        if (session) candidates.push({ adapterName: adapter.name, session });
      }
    }),
  );

  const newestFirst = (a: { session: SessionChunk }, b: { session: SessionChunk }): number =>
    endedAtMs(b.session) - endedAtMs(a.session);

  if (options.sessionId) {
    const id = options.sessionId;
    // A resolved ref answers the query even under an alias form the adapter
    // accepts (e.g. muse's bare <parent>/<sub> for <parent>/agent-<sub>),
    // where the canonical ids differ textually from the query.
    const exact = candidates
      .filter(({ session, ref }) => session.runtimeSessionId === id || session.id === id || (ref !== undefined && session.sourcePath === ref))
      .sort(newestFirst)[0];
    return exact ? { adapterName: exact.adapterName, session: exact.session, selection: "exact-session-id" } : null;
  }

  const cwd = options.cwd ? resolve(options.cwd) : null;
  const latest = candidates
    .filter(({ session }) => !cwd || (session.projectDir !== "" && resolve(session.projectDir) === cwd))
    .sort(newestFirst)[0];
  return latest ? { ...latest, selection: "latest-in-project" } : null;
}
