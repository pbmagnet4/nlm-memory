import { describe, expect, it, beforeEach } from "vitest";
import { resetRetiredEnvWarningForTests, warnOnRetiredEnvKeysOnce } from "../../../src/cli/retired-env.js";

describe("warnOnRetiredEnvKeysOnce", () => {
  beforeEach(resetRetiredEnvWarningForTests);

  it("warns once when a legacy NLM_CLEF_* key is set, then stays silent", () => {
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    expect(warnOnRetiredEnvKeysOnce({ NLM_CLEF_BASE_URL: "http://127.0.0.1:8080" }, log)).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("NLM_CLEF_BASE_URL");
    expect(logs[0]).toContain("ignored");
    expect(warnOnRetiredEnvKeysOnce({ NLM_CLEF_BASE_URL: "http://127.0.0.1:8080" }, log)).toBe(false);
    expect(logs).toHaveLength(1);
  });

  it("warns for a retired NLM_INGEST_GATE key (review T3333-2)", () => {
    const logs: string[] = [];
    expect(warnOnRetiredEnvKeysOnce({ NLM_INGEST_GATE: "live" }, (m) => logs.push(m))).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("NLM_INGEST_GATE");
  });

  it.each(["NLM_RELEVANCE_JUDGE", "NLM_RELEVANCE_JUDGE_BASE_URL", "NLM_RELEVANCE_JUDGE_MODEL", "NLM_RELEVANCE_SAMPLE", "NLM_RELEVANCE_THRESHOLD", "NLM_RELEVANCE_PHRASING", "NLM_RELEVANCE_CHUNK", "NLM_RELEVANCE_STATE", "NLM_RELEVANCE_DIR"])("warns for retired %s", (key) => {
    const logs: string[] = [];
    expect(warnOnRetiredEnvKeysOnce({ [key]: "on" }, (m) => logs.push(m))).toBe(true);
    expect(logs[0]).toContain(key);
    expect(logs[0]).toContain("ignored");
  });

  it("stays silent when no retired key is set", () => {
    const logs: string[] = [];
    expect(warnOnRetiredEnvKeysOnce({}, (m) => logs.push(m))).toBe(false);
    expect(warnOnRetiredEnvKeysOnce({ NLM_CLEF_MODEL: "   " }, (m) => logs.push(m))).toBe(false);
    expect(logs).toEqual([]);
  });
});
