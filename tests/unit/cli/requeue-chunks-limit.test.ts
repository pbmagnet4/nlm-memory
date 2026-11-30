/**
 * `nlm requeue-chunks --limit` is what bounds the run, so a value the operator
 * mistyped must not fall through to the default (T2888 pre-review): absent
 * stays absent, everything else is a strict positive integer or an error.
 */

import { describe, expect, it } from "vitest";
import { parseRequeueLimit, parseRequeueSession } from "../../../src/cli/nlm.js";

describe("requeue-chunks --limit parsing", () => {
  it("leaves absent to the core default and takes a positive integer literally", () => {
    expect(parseRequeueLimit(undefined)).toBeUndefined();
    expect(parseRequeueLimit("7")).toBe(7);
    expect(parseRequeueLimit(" 7 ")).toBe(7);
  });

  it("refuses what an operator could otherwise mistake for a smaller run", () => {
    for (const raw of ["0", "-1", "1.5", "0.5", "abc", "", "  ", "1e3", "7x", "٢"]) {
      expect(() => parseRequeueLimit(raw), raw).toThrow(/positive integer/);
    }
  });
});

describe("requeue-chunks --session parsing", () => {
  it("leaves an absent scope to the whole tenant", () => {
    expect(parseRequeueSession(undefined)).toBeUndefined();
    expect(parseRequeueSession("s-1")).toBe("s-1");
  });

  it("fails closed on a blank scope instead of widening the run to the tenant", () => {
    for (const raw of ["", " ", "   "]) {
      expect(() => parseRequeueSession(raw), JSON.stringify(raw)).toThrow(/session id/);
    }
  });
});
