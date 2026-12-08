import { describe, expect, it, vi } from "vitest";
import { closeAdapters } from "../../../../src/core/adapters/from-source.js";
import type { TranscriptAdapter } from "../../../../src/ports/transcript-adapter.js";

function stub(name: string, close?: () => void | Promise<void>): TranscriptAdapter {
  return {
    name,
    ...(close ? { close } : {}),
    detect: () => ({ adapterName: name, enabled: true, path: null, hint: null }),
    discover: async () => [],
    parseSession: async () => null,
  } as unknown as TranscriptAdapter;
}

describe("closeAdapters", () => {
  it("closes every adapter and reports nothing on success", async () => {
    const closed: string[] = [];
    const errors: unknown[] = [];
    await closeAdapters(
      [stub("a", () => { closed.push("a"); }), stub("b", async () => { closed.push("b"); }), stub("no-close")],
      (name, error) => { errors.push([name, error]); },
    );
    expect(closed.sort()).toEqual(["a", "b"]);
    expect(errors).toEqual([]);
  });

  it("still closes the rest and reports when one close rejects", async () => {
    const closed: string[] = [];
    const errors: Array<[string, unknown]> = [];
    await closeAdapters(
      [
        stub("ok", () => { closed.push("ok"); }),
        stub("bad", () => Promise.reject(new Error("worker exploded"))),
        stub("also-ok", () => { closed.push("also-ok"); }),
      ],
      (name, error) => { errors.push([name, error]); },
    );
    expect(closed.sort()).toEqual(["also-ok", "ok"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]![0]).toBe("bad");
    expect(errors[0]![1]).toBeInstanceOf(Error);
  });
});
