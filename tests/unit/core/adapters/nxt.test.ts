import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NxtAdapter, defaultNxtStatePath } from "../../../../src/core/adapters/nxt.js";

const ID = "9c751df8-9957-47ee-bdd5-5503e2cbe5a7";
let state: string;

beforeEach(() => { state = mkdtempSync(join(tmpdir(), "nxt-adapter-")); });
afterEach(() => { rmSync(state, { recursive: true, force: true }); });

function write(sessions: string, id: string, record: string, entries: ReadonlyArray<unknown>): string {
  const dir = join(state, sessions);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.yaml`), `id: ${id}\n${record}`);
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + "\n");
  return path;
}

const user = (text: string, ts = "2026-12-24T10:00:00+00:00") => ({ role: "user", text, ts });
const chunk = (text: string, ts = "2026-12-24T10:01:00+00:00") => ({ role: "assistant", text, ts });

describe("NxtAdapter", () => {
  it("joins streamed chunks, keeps tool calls and drops host entries", async () => {
    const path = write("workspaces/w1/sessions", ID, "engine: nxtagent\ncwd: /tmp/project\n", [
      user("Fix the parser"),
      { role: "system", event: "thinking", text: "private thought", ts: "2026-12-24T10:00:01+00:00" },
      chunk("I will "), chunk("look."),
      { role: "system", event: "tool", tool: "read_file", call_id: "c1" },
      { role: "system", event: "tool_settled", call_id: "c1", output: "x".repeat(300) },
      { role: "assistant", event: "permission", text: "Allow this?" },
      "{ torn line",
      chunk("Done.", "2026-12-24T10:05:00+00:00"),
      { role: "user", origin: "nxtos", text: "Job finished" },
    ]);
    const session = await new NxtAdapter({ statePath: state }).parseSession(path);
    expect(session).toMatchObject({
      id: `nxt_${ID}`, runtime: "nxt/1.0", runtimeSessionId: ID, projectDir: "/tmp/project",
      label: "Fix the parser", turnCount: 5, durationMin: 5, gitBranch: "",
    });
    expect(session!.text).toBe(
      `[user] Fix the parser\n\n[assistant] I will look.\n\n[assistant] [tool_use: read_file]\n\n` +
      `[assistant] [tool_result: ${"x".repeat(240)}...]\n\n[assistant] Done.`,
    );
  });

  it("skips chats held with another engine", async () => {
    const path = write("workspaces/w1/sessions", ID, "engine: claude\n", [user("hi"), chunk("hello")]);
    expect(await new NxtAdapter({ statePath: state }).parseSession(path)).toBeNull();
  });

  it("reads only the Nxt legs of a chat that changed hands", async () => {
    const path = write("workspaces/w1/sessions", ID,
      "engine: claude\nlegs:\n- engine: claude\n- engine: nxtagent\n", [
        user("claude one"), chunk("claude reply"),
        { role: "system", event: "handoff", from: "claude", to: "nxtagent" },
        user("nxt one"), chunk("nxt reply"),
        { role: "system", event: "handoff", from: "nxtagent", to: "claude" },
        user("claude two"), chunk("claude again"),
      ]);
    const session = await new NxtAdapter({ statePath: state }).parseSession(path);
    expect(session!.text).toBe("[user] nxt one\n\n[assistant] nxt reply");
  });

  it("finds chats with and without a project, and one by its id", async () => {
    const a = write("workspaces/w1/sessions", ID, "engine: nxtagent\n", [user("a")]);
    const b = write("chats/sessions", "aaaa", "engine: nxtagent\n", [user("b")]);
    mkdirSync(join(state, "workspaces", "empty"));
    const adapter = new NxtAdapter({ statePath: state });
    expect([...(await adapter.discover())].sort()).toEqual([a, b].sort());
    expect(await adapter.resolveSession(ID)).toBe(a);
    expect(await adapter.resolveSession(`nxt_${ID}`)).toBe(a);
    expect(await adapter.resolveSession("../w1/sessions/x")).toBeNull();
  });

  it("calls a chat deleted only when both files left a folder that is still there", async () => {
    const path = write("workspaces/w1/sessions", ID, "engine: nxtagent\n", [user("a")]);
    const adapter = new NxtAdapter({ statePath: state });
    expect(await adapter.sourceDeleted(path)).toBe(false);
    rmSync(path);
    expect(await adapter.sourceDeleted(path)).toBe(false);
    rmSync(path.replace(".jsonl", ".yaml"));
    expect(await adapter.sourceDeleted(path)).toBe(true);
    rmSync(join(state, "workspaces"), { recursive: true });
    expect(await adapter.sourceDeleted(path)).toBe(false);
    expect(await adapter.sourceDeleted("/elsewhere/sessions/x.jsonl")).toBe(false);
  });

  it("follows NXT_STATE_HOME", () => {
    const before = process.env["NXT_STATE_HOME"];
    process.env["NXT_STATE_HOME"] = "/tmp/nxt-state";
    try {
      expect(defaultNxtStatePath()).toBe("/tmp/nxt-state/os");
    } finally {
      if (before === undefined) delete process.env["NXT_STATE_HOME"];
      else process.env["NXT_STATE_HOME"] = before;
    }
  });
});
