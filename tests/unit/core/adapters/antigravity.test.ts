import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../../../../src/core/adapters/antigravity.js";
import { runtimeAdapterNames } from "../../../../src/core/transcript/current-session.js";

const dirs: string[] = [];
function makeBrainDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ag-adapter-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("AntigravityAdapter", () => {
  it("detects existing brain directory and reports missing directory", () => {
    const dir = makeBrainDir();
    expect(new AntigravityAdapter({ sessionsPath: dir }).detect().enabled).toBe(true);
    expect(new AntigravityAdapter({ sessionsPath: join(dir, "missing") }).detect().enabled).toBe(false);
  });

  it("discovers transcript.jsonl files under <uuid>/.system_generated/logs", async () => {
    const dir = makeBrainDir();
    const s1 = join(dir, "8521219b-c005-4036-93c9-bf24d47d6eb6", ".system_generated", "logs");
    const s2 = join(dir, "00000000-0000-0000-0000-000000000000", ".system_generated", "logs");
    mkdirSync(s1, { recursive: true });
    mkdirSync(s2, { recursive: true });
    writeFileSync(join(s1, "transcript.jsonl"), '{"type":"USER_INPUT","content":"hi"}\n');
    writeFileSync(join(s2, "transcript.jsonl"), ""); // empty ignored

    const found = await new AntigravityAdapter({ sessionsPath: dir }).discover();
    expect(found).toEqual([join(s1, "transcript.jsonl")]);
  });

  it("parses USER_INPUT and PLANNER_RESPONSE while skipping GENERIC and SYSTEM_MESSAGE", async () => {
    const dir = makeBrainDir();
    const uuid = "8521219b-c005-4036-93c9-bf24d47d6eb6";
    const logs = join(dir, uuid, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const file = join(logs, "transcript.jsonl");

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-24T19:25:43Z",
        content: "<USER_REQUEST>\nSwitch NLM to Glimmer 1.5\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-24T19:25:45Z",
        tool_calls: [{ name: "read_file", args: { Path: "/tmp/x" } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-12-24T19:25:46Z",
        content: "noisy tool output that should be skipped",
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-24T19:25:47Z",
        content: "background task notice",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-24T19:26:43Z",
        content: "Done — NLM is now on Glimmer 1.5.",
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    const chunk = await new AntigravityAdapter({ sessionsPath: dir }).parseSession(file);
    expect(chunk).not.toBeNull();
    expect(chunk!.runtime).toBe("antigravity/1.0");
    expect(chunk!.runtimeSessionId).toBe(uuid);
    expect(chunk!.turnCount).toBe(3);
    expect(chunk!.label).toBe("Switch NLM to Glimmer 1.5");
    expect(chunk!.text).toContain("[user] Switch NLM to Glimmer 1.5");
    expect(chunk!.text).toContain("[assistant] [tool_use: read_file]");
    expect(chunk!.text).toContain("[assistant] Done — NLM is now on Glimmer 1.5.");
    expect(chunk!.text).not.toContain("noisy tool output");
    expect(chunk!.text).not.toContain("background task notice");
    expect(chunk!.text).not.toContain("ADDITIONAL_METADATA");
  });

  it("maps --runtime antigravity and ag aliases in runtimeAdapterNames", () => {
    expect(runtimeAdapterNames("antigravity", {})).toEqual(["antigravity"]);
    expect(runtimeAdapterNames("ag", {})).toEqual(["antigravity"]);
  });
});
