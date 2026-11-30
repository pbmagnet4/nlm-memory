/**
 * jsonl-paced helper tests (T1770). Yield counts, not wall-clock time:
 * a stall fix must not depend on machine speed.
 */

import { describe, expect, it } from "vitest";
import {
  forEachJsonLinePaced,
  JSONL_PARSE_YIELD_EVERY_LINES,
} from "../../../../src/core/adapters/jsonl-paced.js";

describe("forEachJsonLinePaced", () => {
  it("visits the same pieces as split, in order, with and without trailing newline", async () => {
    for (const raw of ["a\nb", "a\nb\n", "", "\n", "a"]) {
      const seen: string[] = [];
      await forEachJsonLinePaced(raw, (line) => {
        seen.push(line);
      });
      expect(seen).toEqual(raw.split("\n"));
    }
  });

  it("keeps CRLF carriage returns on the line for the caller to trim", async () => {
    const seen: string[] = [];
    await forEachJsonLinePaced("a\r\nb\r\n", (line) => {
      seen.push(line);
    });
    expect(seen).toEqual(["a\r", "b\r", ""]);
  });

  it("never splits astral-plane characters across lines", async () => {
    const seen: string[] = [];
    await forEachJsonLinePaced("héllo✓\n😀🎉\n日本語\n", (line) => {
      seen.push(line);
    });
    expect(seen).toEqual(["héllo✓", "😀🎉", "日本語", ""]);
  });

  it("yields floor(newlines / batch) times on a trailing-newline file", async () => {
    const lines = 2001;
    const raw = Array.from({ length: lines }, (_, i) => `{"i":${i}}`).join("\n") + "\n";
    let yields = 0;
    const seen: string[] = [];
    await forEachJsonLinePaced(
      raw,
      (line) => {
        seen.push(line);
      },
      { yieldEveryLines: 200, yieldFn: async () => void yields++ },
    );
    expect(seen).toHaveLength(lines + 1);
    expect(yields).toBe(Math.floor(lines / 200));
  });

  it("yields after large lines even before the line-count limit", async () => {
    const large = "x".repeat(200 * 1024);
    const seen: string[] = [];
    let linesAtFirstYield: number | undefined;
    await forEachJsonLinePaced([large, large, "last"].join("\n"), (line) => {
      seen.push(line);
    }, {
      yieldFn: async () => { linesAtFirstYield ??= seen.length; },
    });
    expect(linesAtFirstYield).toBe(2);
    expect(seen).toEqual([large, large, "last"]);
  });

  it("yields nothing for a small file with the default batch", async () => {
    expect(JSONL_PARSE_YIELD_EVERY_LINES).toBeGreaterThan(10);
    let yields = 0;
    await forEachJsonLinePaced("a\nb\n", () => {}, {
      yieldFn: async () => void yields++,
    });
    expect(yields).toBe(0);
  });
});
