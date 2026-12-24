/**
 * Adapter factory — instantiates a TranscriptAdapter for a SourceRow.
 *
 * The three legacy preset kinds (claude-code, hermes, pi) stay as their
 * own classes; this factory just injects the path from the registry row.
 * The `jsonl-generic` kind delegates to JsonlGenericAdapter with the row's
 * parseConfig. `webhook` returns null — push-based ingest doesn't poll.
 */

import type { TranscriptAdapter } from "@ports/transcript-adapter.js";
import type { SourceRow } from "../sources/source-registry.js";
import { AiderAdapter } from "./aider.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { CursorAdapter } from "./cursor.js";
import { HermesAdapter } from "./hermes.js";
import { HermesAgentAdapter } from "./hermes-agent.js";
import { JsonlGenericAdapter, type JsonlGenericConfig } from "./jsonl-generic.js";
import { MuseAdapter } from "./muse.js";
import { NxtAdapter } from "./nxt.js";
import { OpenCodeAdapter } from "./opencode.js";
import { PiAdapter } from "./pi.js";
import { WindsurfAdapter } from "./windsurf.js";

export function adapterFromSource(source: SourceRow): TranscriptAdapter | null {
  switch (source.kind) {
    case "aider":
      return source.pathOrUrl
        ? new AiderAdapter({ historyFile: source.pathOrUrl })
        : new AiderAdapter();
    case "antigravity":
      return source.pathOrUrl
        ? new AntigravityAdapter({ sessionsPath: source.pathOrUrl })
        : new AntigravityAdapter();
    case "claude-code":
      return source.pathOrUrl
        ? new ClaudeCodeAdapter({ projectsPath: source.pathOrUrl })
        : new ClaudeCodeAdapter();
    case "codex":
      return source.pathOrUrl
        ? new CodexAdapter({ sessionsPath: source.pathOrUrl })
        : new CodexAdapter();
    case "cursor":
      return source.pathOrUrl
        ? new CursorAdapter({ dbPath: source.pathOrUrl })
        : new CursorAdapter();
    case "hermes":
      return source.pathOrUrl
        ? new HermesAdapter({ sessionsPath: source.pathOrUrl })
        : new HermesAdapter();
    case "hermes-agent": {
      const exclude = source.parseConfig["excludeSources"];
      return new HermesAgentAdapter({
        ...(source.pathOrUrl ? { dbPath: source.pathOrUrl } : {}),
        ...(Array.isArray(exclude) ? { excludeSources: exclude.filter((x): x is string => typeof x === "string") } : {}),
      });
    }
    case "muse":
      return source.pathOrUrl
        ? new MuseAdapter({ sessionsPath: source.pathOrUrl })
        : new MuseAdapter();
    case "nxt":
      return source.pathOrUrl
        ? new NxtAdapter({ statePath: source.pathOrUrl })
        : new NxtAdapter();
    case "opencode":
      return source.pathOrUrl
        ? new OpenCodeAdapter({ dbPath: source.pathOrUrl })
        : new OpenCodeAdapter();
    case "pi":
      return source.pathOrUrl
        ? new PiAdapter({ sessionsPath: source.pathOrUrl })
        : new PiAdapter();
    case "windsurf":
      return source.pathOrUrl
        ? new WindsurfAdapter({ userDir: source.pathOrUrl })
        : new WindsurfAdapter();
    case "jsonl-generic":
      if (!source.pathOrUrl) return null;
      return new JsonlGenericAdapter({
        name: `jsonl:${source.name}`,
        path: source.pathOrUrl,
        runtime: source.runtimeLabel,
        config: source.parseConfig as JsonlGenericConfig,
      });
    case "webhook":
      return null;
  }
}

/**
 * Close every adapter, never throwing: one bad close must not skip the
 * remaining closes, and callers (daemon shutdown) close the DB regardless.
 * Rejections are reported through onError so they stay visible. Each close
 * is invoked inside its own deferred task so a synchronously-throwing close
 * (the port permits sync closes) is captured too, and a throwing onError
 * cannot break the sweep.
 */
export async function closeAdapters(
  adapters: ReadonlyArray<TranscriptAdapter>,
  onError?: (adapterName: string, error: unknown) => void,
): Promise<void> {
  const results = await Promise.allSettled(
    adapters.map((a) => Promise.resolve().then(() => a.close?.())),
  );
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      try {
        onError?.(adapters[index]!.name, result.reason);
      } catch {
        // An observing hook must never break the sweep; the close failure
        // it was reporting is already captured by the caller when needed.
      }
    }
  });
}
