import { describe, expect, it } from "vitest";
import {
  formatStallReport,
  parseSinceMs,
  parseStallLine,
  resolveStallLogs,
  stallsSince,
} from "../../../src/cli/stalls.js";

const L1 = "2026-12-08T07:01:23.177Z INFO [loop] stall 369.8ms during: scheduler-tick, slo-metrics, wal-predrain";
const L2 = "2026-12-08T07:05:00.971Z INFO [loop] stall 507.8ms during: scheduler-tick, http POST /mcp";
const LAG = "2026-12-08T07:02:17.523Z INFO [loop] lag p99=52.3ms (p50=22.1ms max=369.8ms window=300s)";

describe("parseStallLine", () => {
  it("parses timestamp, ms and attribution", () => {
    expect(parseStallLine(L1)).toEqual({
      ts: Date.parse("2026-12-08T07:01:23.177Z"),
      ms: 369.8,
      jobs: ["scheduler-tick", "slo-metrics", "wal-predrain"],
    });
  });

  it("keeps concrete HTTP routes verbatim", () => {
    expect(parseStallLine(L2)?.jobs).toEqual(["scheduler-tick", "http POST /mcp"]);
  });

  it("returns null for lag lines, boot lines and garbage", () => {
    expect(parseStallLine(LAG)).toBeNull();
    expect(parseStallLine("nlm-deploy: switching current to 0.21.21-rc13.1 1796713026")).toBeNull();
    expect(parseStallLine("")).toBeNull();
    expect(parseStallLine("[loop] stall broken")).toBeNull();
  });
});

describe("stallsSince", () => {
  const text = [L1, LAG, L2].join("\n") + "\n";

  it("filters to lines at/after sinceMs", () => {
    const since = Date.parse("2026-12-08T07:05:00.000Z");
    expect(stallsSince(text, since).map((s) => s.ms)).toEqual([507.8]);
    expect(stallsSince(text, 0).map((s) => s.ms)).toEqual([369.8, 507.8]);
    expect(stallsSince(text, Date.parse("2026-12-08T08:00:00.000Z"))).toEqual([]);
  });

  it("returns merged multi-file input in chronological order", () => {
    expect(stallsSince([L2, L1].join("\n"), 0).map((s) => s.ms)).toEqual([369.8, 507.8]);
  });
});

describe("parseSinceMs", () => {
  it("accepts ISO timestamps and in-range epoch millis", () => {
    expect(parseSinceMs("2026-12-08T07:00:00.000Z")).toBe(Date.parse("2026-12-08T07:00:00.000Z"));
    expect(parseSinceMs("1765170000000")).toBe(1765170000000);
    expect(parseSinceMs("0")).toBe(0);
  });

  it("rejects garbage, empty input, and magnitudes outside the Date range", () => {
    expect(parseSinceMs("nope")).toBeNull();
    expect(parseSinceMs("")).toBeNull();
    expect(parseSinceMs("   ")).toBeNull();
    expect(parseSinceMs("99999999999999999999")).toBeNull();
    expect(parseSinceMs("-99999999999999999999")).toBeNull();
    expect(parseSinceMs("8640000000000001")).toBeNull();
  });
});

describe("resolveStallLogs", () => {
  const root = "/state";
  const installed = `${root}/logs/daemon-err.log`;
  const legacy = `${root}/daemon.err`;
  const exists = (present: readonly string[]) => (p: string) => present.includes(p);

  it("explicit --log wins untouched", () => {
    expect(resolveStallLogs("/custom/x.log", root, () => false)).toEqual({ paths: ["/custom/x.log"] });
  });

  it("reads every default that exists, install path first", () => {
    expect(resolveStallLogs(undefined, root, exists([installed, legacy]))).toEqual({ paths: [installed, legacy] });
    expect(resolveStallLogs(undefined, root, exists([legacy]))).toEqual({ paths: [legacy] });
    expect(resolveStallLogs(undefined, root, exists([installed]))).toEqual({ paths: [installed] });
  });

  it("errors naming both candidates when neither exists", () => {
    const resolved = resolveStallLogs(undefined, root, () => false);
    expect("error" in resolved).toBe(true);
    if ("error" in resolved) {
      expect(resolved.error).toContain("logs/daemon-err.log");
      expect(resolved.error).toContain("daemon.err");
    }
  });
});

describe("formatStallReport", () => {
  const text = [L1, L2].join("\n") + "\n";

  it("prints each stall with attribution plus the max and the target verdict", () => {
    const out = formatStallReport(stallsSince(text, 0), 0);
    expect(out).toContain("369.8ms during: scheduler-tick, slo-metrics, wal-predrain");
    expect(out).toContain("507.8ms during: scheduler-tick, http POST /mcp");
    expect(out).toContain("max 507.8ms");
    expect(out).toContain("OVER 250ms target");
  });

  it("reports a clean window explicitly", () => {
    const out = formatStallReport([], Date.parse("2026-12-08T08:00:00.000Z"));
    expect(out).toContain("no stalls");
    expect(out).not.toContain("OVER");
  });

  it("passes when the max stays under the target", () => {
    const small = formatStallReport(
      stallsSince("2026-12-08T07:01:23.177Z INFO [loop] stall 100.7ms during: scheduler-tick\n", 0),
      0,
    );
    expect(small).toContain("max 100.7ms");
    expect(small).toContain("under 250ms target");
    expect(small).not.toContain("OVER");
  });
});

  it("parses and filters load-bearing stalls", () => {
    const stalls = stallsSince([L1, L2 + " load=7.9", L2 + " load=8.0"].join("\n"), 0);
    expect(stalls[1]?.load).toBe(7.9);
    expect(stalls[1]?.jobs).toEqual(["scheduler-tick", "http POST /mcp"]);
    const report = formatStallReport(stalls, 0, 8);
    expect(report).toContain("load=7.9");
    expect(report).not.toContain("load=8.0");
    expect(report).toContain("1 stall(s) excluded for missing load");
  });
