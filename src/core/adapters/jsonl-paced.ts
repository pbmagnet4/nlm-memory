/**
 * Paced JSONL line iteration for transcript adapters (T1770).
 *
 * Muse/Codex scheduler ticks stalled (883ms/2541ms post-RC2) inside
 * parseSession: `readFile` + `split("\n")` + a synchronous per-line
 * JSON.parse loop over whole transcript files (up to 48MB) never yields,
 * so one source blocks the tick's event loop. Iterating with indexOf
 * avoids the intermediate line array, and awaiting the loop every batch
 * of lines or large text slices limits uninterrupted work. Lines are the raw
 * slices between "\n" (a trailing "\r" stays for the caller to trim),
 * so CRLF/UTF8 handling and per-line content are unchanged.
 */

import { yieldToEventLoop } from "@core/util/yield-loop.js";

/** Lines parsed between event-loop hand-offs. 1000 small JSON.parse calls is a few ms. */
export const JSONL_PARSE_YIELD_EVERY_LINES = 1000;
const JSONL_PARSE_YIELD_EVERY_CODE_UNITS = 256 * 1024;

export interface JsonlParsePacing {
  readonly yieldEveryLines?: number;
  readonly yieldFn?: () => Promise<void>;
}

/** Calls onLine once per "\n"-delimited piece (including the trailing piece), in order. */
export async function forEachJsonLinePaced(
  raw: string,
  onLine: (line: string) => void,
  pacing: JsonlParsePacing = {},
): Promise<void> {
  const yieldFn = pacing.yieldFn ?? yieldToEventLoop;
  const batch = Math.max(1, pacing.yieldEveryLines ?? JSONL_PARSE_YIELD_EVERY_LINES);
  let start = 0;
  let linesSinceYield = 0;
  let codeUnitsSinceYield = 0;
  for (;;) {
    if (linesSinceYield >= batch || codeUnitsSinceYield >= JSONL_PARSE_YIELD_EVERY_CODE_UNITS) {
      await yieldFn();
      linesSinceYield = 0;
      codeUnitsSinceYield = 0;
    }
    const nl = raw.indexOf("\n", start);
    if (nl === -1) {
      onLine(raw.slice(start));
      break;
    }
    onLine(raw.slice(start, nl));
    codeUnitsSinceYield += nl - start + 1;
    linesSinceYield += 1;
    start = nl + 1;
  }
}
