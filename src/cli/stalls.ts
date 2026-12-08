/**
 * On-demand stall report (T3361): parse `[loop] stall` lines out of the
 * daemon log and print the ones since a timestamp with attribution, so the
 * 250ms SLO target can be checked from logs without an observation window.
 *
 * Pure functions (tested); the `nlm stalls` subcommand wires file IO.
 */

export const STALL_TARGET_MS = 250;

export interface StallLine {
  readonly ts: number;
  readonly ms: number;
  readonly jobs: readonly string[];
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
  return { ts, ms, jobs: m[3]!.split(",").map((j) => j.trim()).filter((j) => j.length > 0) };
}

/** Stall records in `text` at/after `sinceMs`, in log order. */
export function stallsSince(text: string, sinceMs: number): StallLine[] {
  const out: StallLine[] = [];
  for (const line of text.split("\n")) {
    const s = parseStallLine(line);
    if (s && s.ts >= sinceMs) out.push(s);
  }
  return out;
}

/** Human-readable report: each stall with attribution, then the max and the
 *  target verdict. An empty window reports itself explicitly. */
export function formatStallReport(stalls: readonly StallLine[], sinceMs: number): string {
  const since = new Date(sinceMs).toISOString();
  if (stalls.length === 0) return `no stalls since ${since}`;
  const lines = stalls.map(
    (s) => `${new Date(s.ts).toISOString()} ${s.ms}ms during: ${s.jobs.join(", ")}`,
  );
  const max = stalls.reduce((a, b) => (b.ms > a.ms ? b : a));
  const verdict = max.ms > STALL_TARGET_MS
    ? `OVER ${STALL_TARGET_MS}ms target`
    : `under ${STALL_TARGET_MS}ms target`;
  return [
    `stalls since ${since} (${stalls.length}):`,
    ...lines,
    `max ${max.ms}ms at ${new Date(max.ts).toISOString()} — ${verdict}`,
  ].join("\n");
}
