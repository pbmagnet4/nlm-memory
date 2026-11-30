/**
 * T1769 — in-flight classification tracking: token-based, payload-free,
 * robust to simultaneous operations, restart-quiet.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  classifyInflightEnd,
  classifyInflightSnapshot,
  classifyInflightStart,
  resetClassifyInflightForTests,
} from "../../../../src/core/scheduler/classify-inflight.js";

const T0 = 1_000_000;

describe("classifyInflight", () => {
  afterEach(() => {
    resetClassifyInflightForTests();
  });

  it("starts quiet and tracks one operation", () => {
    expect(classifyInflightSnapshot()).toEqual({ count: 0, oldestStartedAt: null });
    const op = classifyInflightStart(T0);
    expect(classifyInflightSnapshot()).toEqual({ count: 1, oldestStartedAt: T0 });
    classifyInflightEnd(op);
    expect(classifyInflightSnapshot()).toEqual({ count: 0, oldestStartedAt: null });
  });

  it("records no payload — the op carries only its start time", () => {
    const op = classifyInflightStart(T0);
    expect(Object.keys(op)).toEqual(["startedAt"]);
    expect(JSON.stringify(op)).not.toContain("sess");
  });

  it("reads the oldest of simultaneous operations", () => {
    const first = classifyInflightStart(T0);
    const second = classifyInflightStart(T0 + 60_000);
    expect(classifyInflightSnapshot()).toEqual({ count: 2, oldestStartedAt: T0 });
    classifyInflightEnd(first);
    expect(classifyInflightSnapshot()).toEqual({ count: 1, oldestStartedAt: T0 + 60_000 });
    classifyInflightEnd(second);
    expect(classifyInflightSnapshot()).toEqual({ count: 0, oldestStartedAt: null });
  });

  it("ending an unknown or already-cleared op is a no-op", () => {
    const op = classifyInflightStart(T0);
    classifyInflightEnd(op);
    expect(() => classifyInflightEnd(op)).not.toThrow();
    expect(() => classifyInflightEnd({ startedAt: T0 })).not.toThrow();
    expect(classifyInflightSnapshot()).toEqual({ count: 0, oldestStartedAt: null });
  });

  it("restarts quiet: a fresh module state has no active calls", () => {
    classifyInflightStart(T0);
    resetClassifyInflightForTests();
    expect(classifyInflightSnapshot()).toEqual({ count: 0, oldestStartedAt: null });
  });
});
