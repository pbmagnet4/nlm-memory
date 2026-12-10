/**
 * On-demand stall report (T3361): parse `[loop] stall` lines out of the
 * daemon log and print the ones since a timestamp with attribution, so the
 * 250ms SLO target can be checked from logs without an observation window.
 *
 * Pure functions (tested); the `nlm stalls` subcommand wires file IO.
 */

import { join } from "node:path";

export const STALL_TARGET_MS = 250;

/** Largest magnitude a valid Date millisecond value can hold. */
export const MAX_SINCE_MS = 8.64e15;

/** Parse `--since` (ISO timestamp or epoch millis); null when unparseable or
 *  outside the valid Date range, so the caller prints the usage error instead
 *  of `formatStallReport` throwing `RangeError: Invalid time value`. */
export function parseSinceMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_SINCE_MS) return null;
  return ms;
}

/** Default daemon log candidates under a state root, install-wiring path
 *  first: the nlm install routes stderr to `logs/daemon-err.log`, while the
 *  custom launcher may write `daemon.err`. */
export function stallLogCandidates(stateRoot: string): readonly string[] {
  return [join(stateRoot, "logs", "daemon-err.log"), join(stateRoot, "daemon.err")];
}

/** Resolve which log file(s) to read: an explicit `--log` wins untouched,
 *  otherwise every default candidate that exists (the report merges them).
 *  Errors naming both candidates when neither exists, so a missing log can
 *  never read as a clean window. */
export function resolveStallLogs(
  explicit: string | undefined,
  stateRoot: string,
  exists: (path: string) => boolean,
): { readonly paths: readonly string[] } | { readonly error: string } {
  if (explicit) return { paths: [explicit] };
  const candidates = stallLogCandidates(stateRoot);
  const paths = candidates.filter(exists);
  if (paths.length === 0) {
    return { error: `no daemon log found (looked for ${candidates.join(" and ")})` };
  }
  return { paths };
}

export interface StallLine {
  readonly ts: number;
  readonly ms: number;
  readonly jobs: readonly string[];
  readonly load?: number;
}

const STALL_RE =
  /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z).*\[loop\] stall ([\d.]+)ms during: (.*)$/;

/** Parse one daemon log line into a stall record, or null to ignore it. */
export function parseStallLine(line: string): StallLine | null {
  const m = STALL_RE.exec(line.trim());
  if (!m) return null;
  const ts = Date.parse(m[1]!);
  const ms = Number.parseFloat(m[2]!);
  if (!Number.isFinite(ts) || !Number.isFinite(ms)) return null;
  const loadMatch = /^(.*) load=(\d+(?:\.\d+)?)$/.exec(m[3]!);
  const jobs = loadMatch ? loadMatch[1]! : m[3]!;
  return { ts, ms, ...(loadMatch ? { load: Number(loadMatch[2]) } : {}), jobs: jobs.split(",").map((j) => j.trim()).filter((j) => j.length > 0) };
}

/** Stall records in `text` at/after `sinceMs`, chronological. Sorting keeps
 *  merged multi-file input (install path plus legacy path) in one timeline;
 *  it is a no-op for a single already-ordered log. */
export function stallsSince(text: string, sinceMs: number): StallLine[] {
  const out: StallLine[] = [];
  for (const line of text.split("\n")) {
    const s = parseStallLine(line);
    if (s && s.ts >= sinceMs) out.push(s);
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

/** Human-readable report: each stall with attribution, then the max and the
 *  target verdict. An empty window reports itself explicitly. */
export function formatStallReport(stalls: readonly StallLine[], sinceMs: number, maxLoad?: number): string {
  const missing = maxLoad === undefined ? 0 : stalls.filter((s) => s.load === undefined).length;
  if (maxLoad !== undefined) stalls = stalls.filter((s) => s.load !== undefined && s.load < maxLoad);
  const suffix = maxLoad === undefined ? "" : `\n${missing} stall(s) excluded for missing load`;
  const since = new Date(sinceMs).toISOString();
  if (stalls.length === 0) return `no stalls since ${since}${suffix}`;
  const lines = stalls.map(
    (s) => `${new Date(s.ts).toISOString()} ${s.ms}ms during: ${s.jobs.join(", ")}${s.load === undefined ? "" : ` load=${s.load.toFixed(1)}`}`,
  );
  const max = stalls.reduce((a, b) => (b.ms > a.ms ? b : a));
  const verdict = max.ms > STALL_TARGET_MS
    ? `OVER ${STALL_TARGET_MS}ms target`
    : `under ${STALL_TARGET_MS}ms target`;
  return [
    `stalls since ${since} (${stalls.length}):`,
    ...lines,
    `max ${max.ms}ms at ${new Date(max.ts).toISOString()} — ${verdict}`,
  ].join("\n") + suffix;
}
