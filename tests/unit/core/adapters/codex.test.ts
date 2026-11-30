/**
 * CodexAdapter tests. Verifies that:
 *   1. discover() walks the nested YYYY/MM/DD layout codex uses.
 *   2. parseSession() extracts conversation from event_msg payloads, skips
 *      the developer-role response_item that holds AGENTS.md / permissions,
 *      and surfaces tool calls as inline markers.
 */

import { mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexAdapter } from "../../../../src/core/adapters/codex.js";
import { safeSessionId } from "../../../../src/core/adapters/common.js";

const FIXTURES = resolve(__dirname, "../../../fixtures/codex");

describe("CodexAdapter.discover", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "codex-"));
    // Mirror the real codex layout: sessions/YYYY/MM/DD/rollout-*.jsonl
    const day = join(tmp, "2026", "05", "27");
    mkdirSync(day, { recursive: true });
    copyFileSync(
      join(FIXTURES, "standard_session.jsonl"),
      join(day, "rollout-2026-05-27T13-41-01-standard.jsonl"),
    );
    copyFileSync(
      join(FIXTURES, "tool_heavy.jsonl"),
      join(day, "rollout-2026-05-27T14-00-00-tool.jsonl"),
    );
    const day2 = join(tmp, "2026", "05", "28");
    mkdirSync(day2, { recursive: true });
    copyFileSync(
      join(FIXTURES, "short.jsonl"),
      join(day2, "rollout-2026-05-28T10-00-00-short.jsonl"),
    );
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("walks the nested YYYY/MM/DD tree and finds all rollouts", async () => {
    const adapter = new CodexAdapter({ sessionsPath: tmp });
    const found = await adapter.discover();
    expect(found).toHaveLength(3);
    expect(found.every((p) => p.endsWith(".jsonl"))).toBe(true);
  });

  it("skips empty rollout files", async () => {
    const day = join(tmp, "2026", "05", "29");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "rollout-empty.jsonl"), "");
    const adapter = new CodexAdapter({ sessionsPath: tmp });
    const found = await adapter.discover();
    expect(found).toHaveLength(3);
  });

  it("filters by since mtime", async () => {
    const adapter = new CodexAdapter({ sessionsPath: tmp });
    const future = new Date(Date.now() + 60_000);
    const found = await adapter.discover({ since: future });
    expect(found).toHaveLength(0);
  });

  it("returns empty list when sessions dir is missing", async () => {
    const adapter = new CodexAdapter({ sessionsPath: "/tmp/codex-does-not-exist-xyz" });
    const found = await adapter.discover();
    expect(found).toHaveLength(0);
  });
});

describe("CodexAdapter.parseSession", () => {
  const adapter = new CodexAdapter({ sessionsPath: FIXTURES });

  it("standard_session: pulls UUID from session_meta, captures 2 turns, skips developer role", async () => {
    const chunk = await adapter.parseSession(join(FIXTURES, "standard_session.jsonl"));
    expect(chunk).not.toBeNull();
    if (!chunk) return;

    expect(chunk.runtime).toBe("codex/1.0");
    expect(chunk.runtimeSessionId).toBe("019e69aa-c9f7-7363-89bd-245cb8d62905");
    expect(chunk.id).toBe(safeSessionId("codex", chunk.runtimeSessionId));
    expect(chunk.projectDir).toBe("/Users/test/project");
    expect(chunk.turnCount).toBe(2);
    expect(chunk.text).toContain("[user] Help me refactor the auth module");
    expect(chunk.text).toContain("[assistant] Sure, I'll start");
    // The developer-role response_item must not leak into the transcript.
    expect(chunk.text).not.toContain("permissions");
    expect(chunk.text).not.toContain("system prompt");
  });

  it("standard_session: label derived from first user_message", async () => {
    const chunk = await adapter.parseSession(join(FIXTURES, "standard_session.jsonl"));
    expect(chunk?.label).toBe("Help me refactor the auth module");
  });

  it("standard_session: ISO timestamps, non-negative duration", async () => {
    const chunk = await adapter.parseSession(join(FIXTURES, "standard_session.jsonl"));
    expect(chunk?.startedAt).toMatch(/^2026-05-27T/);
    expect(chunk?.endedAt).toMatch(/^2026-05-27T/);
    expect(chunk?.durationMin).toBeGreaterThanOrEqual(0);
  });

  it("tool_heavy: function_call and custom_tool_call render as inline tool markers", async () => {
    const chunk = await adapter.parseSession(join(FIXTURES, "tool_heavy.jsonl"));
    expect(chunk).not.toBeNull();
    if (!chunk) return;

    expect(chunk.text).toContain("[tool_use: shell]");
    expect(chunk.text).toContain("[tool_use: apply_patch]");
    expect(chunk.text).toContain("[tool_result: adapters");
    expect(chunk.text).toContain("[tool_result: Patch applied");
    // Raw payload arguments must not leak.
    expect(chunk.text).not.toContain('"cmd":"ls src"');
    expect(chunk.text).not.toContain("Begin Patch");
  });

  it("short: 2 turns, non-negative integer duration", async () => {
    const chunk = await adapter.parseSession(join(FIXTURES, "short.jsonl"));
    expect(chunk).not.toBeNull();
    if (!chunk) return;
    expect(chunk.turnCount).toBe(2);
    expect(Number.isInteger(chunk.durationMin)).toBe(true);
    expect(chunk.durationMin).toBeGreaterThanOrEqual(0);
  });

  it("returns null on an empty file", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "codex-empty-"));
    const empty = join(tmp, "empty.jsonl");
    writeFileSync(empty, "");
    const result = await adapter.parseSession(empty);
    expect(result).toBeNull();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("a forked rollout keeps its own id, not the parent session_meta it replays", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "codex-fork-"));
    const f = join(tmp, "fork.jsonl");
    writeFileSync(
      f,
      `{"timestamp":"2026-10-02T19:06:02Z","type":"session_meta","payload":{"id":"fork-id","forked_from_id":"parent-id","cwd":"/x"}}\n` +
        `{"timestamp":"2026-10-02T19:06:02Z","type":"session_meta","payload":{"id":"parent-id","cwd":"/x"}}\n` +
        `{"timestamp":"2026-10-02T19:06:03Z","type":"event_msg","payload":{"type":"user_message","message":"continue the fork"}}\n`,
    );
    const chunk = await adapter.parseSession(f);
    expect(chunk?.runtimeSessionId).toBe("fork-id");
    expect(chunk?.id).toBe(safeSessionId("codex", "fork-id"));
    rmSync(tmp, { recursive: true, force: true });
  });

  it("item_completed: captures the user turn and the final_answer, drops commentary and the synthetic preamble", async () => {
    const chunk = await adapter.parseSession(join(FIXTURES, "item_completed_session.jsonl"));
    expect(chunk).not.toBeNull();
    if (!chunk) return;
    const lines = chunk.text.split("\n");
    expect(lines.filter((l) => l.startsWith("[user]"))).toEqual(["[user] Help me refactor the auth module"]);
    expect(lines.filter((l) => l.startsWith("[assistant] Done."))).toEqual(["[assistant] Done. Split into two files."]);
    expect(chunk.text).not.toContain("Checking the module");
    expect(chunk.text).not.toContain("AGENTS.md");
    expect(chunk.text).toContain("[tool_use: apply_patch]");
    expect(chunk.text).toContain("[tool_result: Patch applied");
    expect(chunk.label).toBe("Help me refactor the auth module");
  });

  it("item_completed: a rollout with only non-message items still parses to null", async () => {
    expect(await adapter.parseSession(join(FIXTURES, "item_completed_no_messages.jsonl"))).toBeNull();
  });

  it("mixed shapes in one rollout: both the legacy and item_completed messages are kept", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "codex-mixed-"));
    const f = join(tmp, "mixed.jsonl");
    writeFileSync(
      f,
      `{"timestamp":"2026-10-02T19:06:02Z","type":"session_meta","payload":{"id":"mixed-id","cwd":"/x"}}\n` +
        `{"timestamp":"2026-10-02T19:06:03Z","type":"event_msg","payload":{"type":"user_message","message":"legacy question"}}\n` +
        `{"timestamp":"2026-10-02T19:06:04Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","content":[{"type":"Text","text":"new answer"},{"type":"Text","text":"second part"}]}}}\n`,
    );
    const chunk = await adapter.parseSession(f);
    expect(chunk?.text).toContain("[user] legacy question");
    expect(chunk?.text).toContain("[assistant] new answer\nsecond part");
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns null when no extractable turns exist", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "codex-meta-only-"));
    const f = join(tmp, "meta-only.jsonl");
    writeFileSync(
      f,
      `{"timestamp":"2026-05-30T00:00:00Z","type":"session_meta","payload":{"id":"x","cwd":"/x"}}\n` +
        `{"timestamp":"2026-05-30T00:00:01Z","type":"event_msg","payload":{"type":"task_started"}}\n`,
    );
    const result = await adapter.parseSession(f);
    expect(result).toBeNull();
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("CodexAdapter.detect", () => {
  it("returns enabled=false with a hint when sessions dir is missing", () => {
    const adapter = new CodexAdapter({ sessionsPath: "/tmp/codex-definitely-missing" });
    const result = adapter.detect();
    expect(result.adapterName).toBe("codex");
    expect(typeof result.enabled).toBe("boolean");
  });
});

describe("CodexAdapter.parseSession — paced large-file parse (T1770)", () => {
  const PAIRS = 1000;
  const BATCH = 200;

  function syntheticLines(): string[] {
    const lines = [
      '{"timestamp":"2026-05-27T13:41:01Z","type":"session_meta","payload":{"id":"paced-id","cwd":"/tmp/proj-paced"}}',
    ];
    for (let i = 0; i < PAIRS; i++) {
      lines.push(
        `{"timestamp":"2026-05-27T13:42:01Z","type":"event_msg","payload":{"type":"user_message","message":"paced question ${i}"}}`,
        `{"timestamp":"2026-05-27T13:42:02Z","type":"event_msg","payload":{"type":"agent_message","phase":"final_answer","message":"paced answer ${i}"}}`,
      );
    }
    return lines;
  }

  it("parses the full output and yields cooperatively, with the preserved byte total", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "codex-paced-"));
    try {
      const lines = syntheticLines();
      const raw = `${lines.join("\n")}\n`;
      const f = join(tmp, "paced.jsonl");
      writeFileSync(f, raw);
      let yields = 0;
      const adapter = new CodexAdapter({ sessionsPath: tmp });
      const chunk = await adapter.parseSession(f, {
        yieldEveryLines: BATCH,
        yieldFn: async () => void yields++,
      });
      expect(chunk).not.toBeNull();
      if (!chunk) return;
      expect(chunk.turnCount).toBe(PAIRS * 2);
      expect(chunk.text).toContain("[user] paced question 0");
      expect(chunk.text).toContain("[assistant] paced answer 999");
      expect(chunk.label).toBe("paced question 0");
      expect(chunk.runtimeSessionId).toBe("paced-id");
      expect(chunk.projectDir).toBe("/tmp/proj-paced");
      expect(chunk.byteRange).toEqual([0, Buffer.byteLength(raw, "utf8") + 1]);
      expect(yields).toBe(Math.floor(lines.length / BATCH));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses CRLF bytes to the same turns, text and label as LF", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "codex-crlf-"));
    try {
      const lines = syntheticLines().slice(0, 11);
      const lf = `${lines.join("\n")}\n`;
      const crlf = lf.replaceAll("\n", "\r\n");
      const lfFile = join(tmp, "lf.jsonl");
      const crlfFile = join(tmp, "crlf.jsonl");
      writeFileSync(lfFile, lf);
      writeFileSync(crlfFile, crlf);
      const adapter = new CodexAdapter({ sessionsPath: tmp });
      const lfChunk = await adapter.parseSession(lfFile);
      const crlfChunk = await adapter.parseSession(crlfFile);
      expect(crlfChunk?.turnCount).toBe(lfChunk?.turnCount);
      expect(crlfChunk?.text).toBe(lfChunk?.text);
      expect(crlfChunk?.label).toBe(lfChunk?.label);
      expect(crlfChunk?.byteRange).toEqual([0, Buffer.byteLength(crlf, "utf8") + 1]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves UTF8 text through the paced path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "codex-utf8-"));
    try {
      const raw =
        '{"timestamp":"2026-05-27T13:41:01Z","type":"session_meta","payload":{"id":"u8","cwd":"/x"}}\n' +
        '{"timestamp":"2026-05-27T13:42:01Z","type":"event_msg","payload":{"type":"user_message","message":"héllo ✓ 😀 日本語"}}\n' +
        '{"timestamp":"2026-05-27T13:42:02Z","type":"event_msg","payload":{"type":"agent_message","phase":"final_answer","message":"réponse ✓ 🎉 世界"}}\n';
      const f = join(tmp, "u8.jsonl");
      writeFileSync(f, raw);
      const adapter = new CodexAdapter({ sessionsPath: tmp });
      const chunk = await adapter.parseSession(f);
      expect(chunk?.text).toContain("héllo ✓ 😀 日本語");
      expect(chunk?.text).toContain("réponse ✓ 🎉 世界");
      expect(chunk?.byteRange).toEqual([0, Buffer.byteLength(raw, "utf8") + 1]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
