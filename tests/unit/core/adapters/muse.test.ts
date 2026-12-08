/**
 * MuseAdapter tests. Mirrors the pi adapter suite — parser-only slice
 * (scheduler ingest is Phase D work).
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MuseAdapter, museRuntimeSessionId } from "../../../../src/core/adapters/muse.js";
import { deriveSubagentMeta } from "../../../../src/core/adapters/claude-code.js";

const FIXTURES = resolve(__dirname, "../../../fixtures/muse");

describe("MuseAdapter.parseSession — successful session", () => {
  const adapter = new MuseAdapter({ sessionsPath: FIXTURES });

  it("short-successful: 5 turns, muse/1.0 runtime, muse_ id prefix", async () => {
    const chunk = await adapter.parseSession(`${FIXTURES}/short-successful.jsonl`);
    expect(chunk).not.toBeNull();
    if (!chunk) return;
    expect(chunk.runtime).toBe("muse/1.0");
    expect(chunk.id.startsWith("muse_")).toBe(true);
    expect(chunk.turnCount).toBe(5);
    expect(chunk.label).toBe("Wire up the gateway");
  });

  it("short-successful: project dir and model from metadata record", async () => {
    const chunk = await adapter.parseSession(`${FIXTURES}/short-successful.jsonl`);
    expect(chunk?.projectDir).toBe("/tmp/proj");
    expect(chunk?.model).toBe("muse-test-1");
  });

  it("short-successful: microsecond timestamps become ISO strings", async () => {
    const chunk = await adapter.parseSession(`${FIXTURES}/short-successful.jsonl`);
    expect(chunk?.startedAt).toMatch(/^2026-09-27T/);
    expect(chunk?.endedAt).toMatch(/^2026-09-27T/);
  });

  it("short-successful: tool calls and results become marker turns", async () => {
    const chunk = await adapter.parseSession(`${FIXTURES}/short-successful.jsonl`);
    expect(chunk?.text).toContain("[tool_use: bash]");
    expect(chunk?.text).toContain("[tool_use: read_file]");
    expect(chunk?.text).toContain("[tool_result: gateway listening on :4000]");
  });
});

describe("MuseAdapter.parseSession — noise exclusion", () => {
  const adapter = new MuseAdapter({ sessionsPath: FIXTURES });

  it("drops reasoning, skill-body bundles, and non-main surfaces", async () => {
    const chunk = await adapter.parseSession(`${FIXTURES}/short-successful.jsonl`);
    expect(chunk?.text).not.toContain("internal deliberation");
    expect(chunk?.text).not.toContain("skill-body");
    expect(chunk?.text).not.toContain("internal nudge");
  });

  it("empty transcript returns null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muse-adapter-"));
    try {
      const file = join(dir, "session.jsonl");
      writeFileSync(file, '{"record_type":"event","payload_type":"noop","payload":{}}\n');
      expect(await adapter.parseSession(file)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MuseAdapter.discover", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "muse-discover-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds session.jsonl under date sharding, ignores other files", async () => {
    const shard = join(dir, "2026", "09", "27", "abc123");
    mkdirSync(shard, { recursive: true });
    writeFileSync(join(shard, "session.jsonl"), "{}\n");
    writeFileSync(join(shard, "notes.txt"), "hi\n");
    const adapter = new MuseAdapter({ sessionsPath: dir });
    const found = await adapter.discover();
    expect(found).toEqual([join(shard, "session.jsonl")]);
  });

  it("missing root discovers nothing", async () => {
    const adapter = new MuseAdapter({ sessionsPath: join(dir, "nope") });
    expect(await adapter.discover()).toEqual([]);
  });
});

describe("MuseAdapter.resolveSession — pinned lookup touches only the target (T3335)", () => {
  const META =
    '{"recorded_at":1750000000000000,"payload_type":"runtime.session.metadata","payload":{"record":{"workspace_root":"/tmp/proj","model":"m"}}}\n';
  const sessionBody = (q: string, a: string, ts = 1750000000000000): string =>
    `${META}` +
    `{"recorded_at":${ts},"payload_type":"runtime.user_intent.accepted","payload":{"surface":"main","refill_blocks":[{"kind":"text","text":"${q}"}]}}\n` +
    `{"recorded_at":${ts + 1000},"payload_type":"runtime.session","payload":{"event":{"kind":"assistant_message_committed","text":"${a}"}}}\n`;

  function layout(): { dir: string; target: string; other: string } {
    const dir = mkdtempSync(join(tmpdir(), "muse-resolve-"));
    const targetDir = join(dir, "2026", "12", "07", "target-id");
    const otherDir = join(dir, "2026", "12", "06", "other-id");
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    const target = join(targetDir, "session.jsonl");
    const other = join(otherDir, "session.jsonl");
    writeFileSync(target, sessionBody("target question", "target answer"));
    writeFileSync(other, sessionBody("other question", "other answer"));
    return { dir, target, other };
  }

  it("resolves a top-level session id to its session.jsonl", async () => {
    const { dir, target } = layout();
    try {
      const adapter = new MuseAdapter({ sessionsPath: dir });
      expect(await adapter.resolveSession("target-id")).toBe(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts the muse_-prefixed id form", async () => {
    const { dir, target } = layout();
    try {
      const adapter = new MuseAdapter({ sessionsPath: dir });
      expect(await adapter.resolveSession("muse_target-id")).toBe(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a <parent>/agent-<sub> id to the subagent session.jsonl", async () => {
    const { dir } = layout();
    try {
      const subDir = join(dir, "2026", "12", "07", "target-id", "subagent", "sub-1");
      mkdirSync(subDir, { recursive: true });
      const subFile = join(subDir, "session.jsonl");
      writeFileSync(subFile, sessionBody("sub question", "sub answer"));
      const adapter = new MuseAdapter({ sessionsPath: dir });
      expect(await adapter.resolveSession("target-id/agent-sub-1")).toBe(subFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null for an unknown id", async () => {
    const { dir } = layout();
    try {
      const adapter = new MuseAdapter({ sessionsPath: dir });
      expect(await adapter.resolveSession("nope")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a single-segment query never resolves a subagent leaf sharing the basename (review 1)", async () => {
    const { dir } = layout();
    try {
      // No top-level dir by that name exists — only a subagent leaf, whose
      // runtime id (<parent>/agent-<sub>) can never equal the query.
      rmSync(join(dir, "2026", "12", "07", "target-id"), { recursive: true, force: true });
      const leafDir = join(dir, "2026", "12", "06", "other-id", "subagent", "target-id");
      mkdirSync(leafDir, { recursive: true });
      writeFileSync(join(leafDir, "session.jsonl"), sessionBody("sub question", "sub answer"));
      const adapter = new MuseAdapter({ sessionsPath: dir });
      expect(await adapter.resolveSession("target-id")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers the top-level session when a subagent leaf shares its basename (review 1)", async () => {
    const { dir, target } = layout();
    try {
      const leafDir = join(dir, "2026", "12", "06", "other-id", "subagent", "target-id");
      mkdirSync(leafDir, { recursive: true });
      writeFileSync(join(leafDir, "session.jsonl"), sessionBody("sub question", "sub answer"));
      const adapter = new MuseAdapter({ sessionsPath: dir });
      expect(await adapter.resolveSession("target-id")).toBe(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a session dir literally named with a muse_ prefix (review 3)", async () => {
    const { dir } = layout();
    try {
      const literalDir = join(dir, "2026", "12", "07", "muse_abc");
      mkdirSync(literalDir, { recursive: true });
      const literal = join(literalDir, "session.jsonl");
      writeFileSync(literal, sessionBody("literal question", "literal answer"));
      const adapter = new MuseAdapter({ sessionsPath: dir });
      expect(await adapter.resolveSession("muse_abc")).toBe(literal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers the literal dir when both muse_abc and abc exist (review 3)", async () => {
    const { dir } = layout();
    try {
      const literalDir = join(dir, "2026", "12", "07", "muse_abc");
      const strippedDir = join(dir, "2026", "12", "07", "abc");
      mkdirSync(literalDir, { recursive: true });
      mkdirSync(strippedDir, { recursive: true });
      const literal = join(literalDir, "session.jsonl");
      writeFileSync(literal, sessionBody("literal question", "literal answer"));
      writeFileSync(join(strippedDir, "session.jsonl"), sessionBody("stripped question", "stripped answer"));
      const adapter = new MuseAdapter({ sessionsPath: dir });
      // Matches legacy discover+parse-all, which equated runtimeSessionId muse_abc.
      expect(await adapter.resolveSession("muse_abc")).toBe(literal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a bare <parent>/<sub> query returns the subagent session (review 2)", async () => {
    const { dir } = layout();
    try {
      const subDir = join(dir, "2026", "12", "07", "target-id", "subagent", "sub-1");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(join(subDir, "session.jsonl"), sessionBody("sub question", "sub answer"));
      const adapter = new MuseAdapter({ sessionsPath: dir });
      const { findCurrentSession } = await import("../../../../src/core/transcript/current-session.js");
      const res = await findCurrentSession({ adapters: [adapter], sessionId: "target-id/sub-1" });
      expect(res?.selection).toBe("exact-session-id");
      expect(res?.session.runtimeSessionId).toBe("target-id/agent-sub-1");
      expect(res?.session.text).toContain("sub question");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a pinned findCurrentSession parses only the resolved file", async () => {
    const { dir } = layout();
    try {
      const adapter = new MuseAdapter({ sessionsPath: dir });
      const seen: string[] = [];
      const orig = adapter.parseSession.bind(adapter);
      adapter.parseSession = async (path: string, pacing = {}) => {
        seen.push(path);
        return orig(path, pacing);
      };
      const { findCurrentSession } = await import("../../../../src/core/transcript/current-session.js");
      const res = await findCurrentSession({ adapters: [adapter], sessionId: "target-id" });
      expect(res?.selection).toBe("exact-session-id");
      expect(res?.session.text).toContain("target question");
      expect(res?.session.text).not.toContain("other question");
      expect(seen).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("museRuntimeSessionId", () => {
  it("uses the session directory for a top-level session", () => {
    expect(museRuntimeSessionId("/s/2026/09/17/01a0-top/session.jsonl")).toBe("01a0-top");
  });

  it("encodes a subagent run as <parent>/agent-<id> so it links to its parent", () => {
    const id = museRuntimeSessionId("/s/2026/09/17/01a0-top/subagent/29b5-sub/session.jsonl");
    expect(id).toBe("01a0-top/agent-29b5-sub");
    expect(deriveSubagentMeta(id, "")).toEqual({ persona: null, parentSessionId: "01a0-top" });
  });
});

describe("MuseAdapter.parseSession — paced large-file parse (T1770)", () => {
  const PAIRS = 1000;
  const BATCH = 200;

  function syntheticLines(): string[] {
    const lines = [
      '{"recorded_at":1750000000000000,"payload_type":"runtime.session.metadata","payload":{"record":{"workspace_root":"/tmp/proj-paced","model":"paced-model"}}}',
    ];
    for (let i = 0; i < PAIRS; i++) {
      const ts = 1750000000000000 + i * 2000;
      lines.push(
        `{"recorded_at":${ts},"payload_type":"runtime.user_intent.accepted","payload":{"surface":"main","refill_blocks":[{"kind":"text","text":"paced question ${i}"}]}}`,
        `{"recorded_at":${ts + 1000},"payload_type":"runtime.session","payload":{"event":{"kind":"assistant_message_committed","text":"paced answer ${i}"}}}`,
      );
    }
    return lines;
  }

  it("parses the full output and yields cooperatively, with the preserved byte total", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muse-paced-"));
    try {
      const lines = syntheticLines();
      const raw = `${lines.join("\n")}\n`;
      const file = join(dir, "session.jsonl");
      writeFileSync(file, raw);
      let yields = 0;
      const adapter = new MuseAdapter({ sessionsPath: dir });
      const chunk = await adapter.parseSession(file, {
        yieldEveryLines: BATCH,
        yieldFn: async () => void yields++,
      });
      expect(chunk).not.toBeNull();
      if (!chunk) return;
      expect(chunk.turnCount).toBe(PAIRS * 2);
      expect(chunk.text).toContain("[user] paced question 0");
      expect(chunk.text).toContain("[assistant] paced answer 999");
      expect(chunk.label).toBe("paced question 0");
      expect(chunk.projectDir).toBe("/tmp/proj-paced");
      expect(chunk.model).toBe("paced-model");
      expect(chunk.byteRange).toEqual([0, Buffer.byteLength(raw, "utf8") + 1]);
      expect(yields).toBe(Math.floor(lines.length / BATCH));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses CRLF bytes to the same turns, text and label as LF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muse-crlf-"));
    try {
      const lines = syntheticLines().slice(0, 11);
      const lf = `${lines.join("\n")}\n`;
      const crlf = lf.replaceAll("\n", "\r\n");
      const lfFile = join(dir, "lf.jsonl");
      const crlfFile = join(dir, "crlf.jsonl");
      writeFileSync(lfFile, lf);
      writeFileSync(crlfFile, crlf);
      const adapter = new MuseAdapter({ sessionsPath: dir });
      const lfChunk = await adapter.parseSession(lfFile);
      const crlfChunk = await adapter.parseSession(crlfFile);
      expect(lfChunk?.turnCount).toBe(crlfChunk?.turnCount);
      expect(crlfChunk?.text).toBe(lfChunk?.text);
      expect(crlfChunk?.label).toBe(lfChunk?.label);
      expect(crlfChunk?.byteRange).toEqual([0, Buffer.byteLength(crlf, "utf8") + 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves UTF8 text through the paced path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muse-utf8-"));
    try {
      const raw =
        '{"recorded_at":1750000000000000,"payload_type":"runtime.user_intent.accepted","payload":{"surface":"main","refill_blocks":[{"kind":"text","text":"héllo ✓ 😀 日本語"}]}}\n' +
        '{"recorded_at":1750000001000000,"payload_type":"runtime.session","payload":{"event":{"kind":"assistant_message_committed","text":"réponse ✓ 🎉 世界"}}}\n';
      const file = join(dir, "session.jsonl");
      writeFileSync(file, raw);
      const adapter = new MuseAdapter({ sessionsPath: dir });
      const chunk = await adapter.parseSession(file);
      expect(chunk?.text).toContain("héllo ✓ 😀 日本語");
      expect(chunk?.text).toContain("réponse ✓ 🎉 世界");
      expect(chunk?.byteRange).toEqual([0, Buffer.byteLength(raw, "utf8") + 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
