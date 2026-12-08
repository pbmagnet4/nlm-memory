/**
 * T1782 Part 2: the nightly relevance judge (T3333: classifier lane).
 *
 * What is load-bearing here and therefore tested: the sampling rule (which hook
 * records are judgeable at all, the 24 h window, the capped even stride), the
 * call shape the eval measured (one call per prompt, `chunk` memories per call,
 * one score question per memory), the kept-share aggregation, the bounded store
 * reads, and the failure policy — one WARN, the previous sample left standing,
 * never a throw into the caller.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aggregateRelevance,
  expandMemories,
  isNightlyEligiblePrompt,
  parseInjectionRecord,
  relevanceQuestionKey,
  relevanceQuestions,
  relevanceJudgeEnabled,
  relevanceSettings,
  relevancePairsDir,
  relevanceStatePath,
  RELEVANCE_CHUNK_DEFAULT,
  RELEVANCE_PAIRS_KEEP_DAYS,
  RELEVANCE_THRESHOLD_DEFAULT,
  runRelevanceNightly,
  sampleRecords,
  writePairs,
  type InjectionRecord,
  type RelevanceMemory,
  type ScoredPair,
} from "../../../../src/core/health/relevance-judge.js";
import type { JudgeAnswer, JudgeQuestion } from "../../../../src/core/health/relevance-judge.js";
import {
  askViaClassifyLane,
  classifierJudgeSettingsFromEnv,
} from "../../../../src/core/health/relevance-judge.js";
import type { SloRelevanceSample } from "../../../../src/core/health/slo-metrics.js";

const NOW = Date.UTC(2026, 1, 5, 12, 0, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A prompt-recall fire as the hook writes it (kind-less, recallOutcome ok, wire query). */
function recallLine(tsMs: number, ids: string[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ts: new Date(tsMs).toISOString(),
    conversationId: "conv-1",
    promptPreview: "what did we decide about the slo endpoint",
    recallQuery: "what did we decide about the slo endpoint",
    hits: ids.map((id, i) => ({ id, score: 0.9 - i * 0.01 })),
    wouldInject: ids,
    estTokens: 120,
    recallOutcome: "ok",
    ...extra,
  });
}

const MEMO: RelevanceMemory = { id: "s1", label: "SLO endpoint design", summary: "Chose a gauge, not a counter." };

function sessionsWith(memos: readonly RelevanceMemory[], spy?: string[][]) {
  return {
    getByIds: async (_tenant: string, ids: readonly string[]) => {
      spy?.push([...ids]);
      return memos.filter((m) => ids.includes(m.id));
    },
  };
}

function score(v: number): JudgeAnswer {
  return { type: "score", score: v, confidence: 0.8, probabilities: {}, legend: {} };
}

function answersFor(vs: number[]): Record<string, JudgeAnswer> {
  return Object.fromEntries(vs.map((v, i) => [relevanceQuestionKey(i), score(v)]));
}

describe("relevanceJudgeEnabled / relevanceSettings", () => {
  it("is off unless the flag says on", () => {
    expect(relevanceJudgeEnabled({})).toBe(false);
    expect(relevanceJudgeEnabled({ NLM_RELEVANCE_JUDGE: "true" })).toBe(false);
    expect(relevanceJudgeEnabled({ NLM_RELEVANCE_JUDGE: " on " })).toBe(true);
  });

  it("defaults are the measured configuration", () => {
    expect(relevanceSettings({})).toEqual({
      sample: 60,
      threshold: RELEVANCE_THRESHOLD_DEFAULT,
      phrasing: "same",
      chunk: RELEVANCE_CHUNK_DEFAULT,
    });
    // The doc's tune-fit for `same` at 8 memories/call — the number is only
    // comparable night to night while these stay put.
    expect(RELEVANCE_THRESHOLD_DEFAULT).toBe(1.43);
    expect(RELEVANCE_CHUNK_DEFAULT).toBe(8);
  });

  it("honours overrides and falls back on anything invalid", () => {
    expect(relevanceSettings({
      NLM_RELEVANCE_SAMPLE: "20",
      NLM_RELEVANCE_THRESHOLD: "1.11",
      NLM_RELEVANCE_PHRASING: "dev",
      NLM_RELEVANCE_CHUNK: "1",
    })).toEqual({ sample: 20, threshold: 1.11, phrasing: "dev", chunk: 1 });
    for (const bad of ["", "abc", "0", "-3", "NaN"]) {
      expect(relevanceSettings({ NLM_RELEVANCE_SAMPLE: bad, NLM_RELEVANCE_THRESHOLD: bad, NLM_RELEVANCE_CHUNK: bad }).sample)
        .toBe(60);
      expect(relevanceSettings({ NLM_RELEVANCE_THRESHOLD: bad }).threshold).toBe(RELEVANCE_THRESHOLD_DEFAULT);
      expect(relevanceSettings({ NLM_RELEVANCE_CHUNK: bad }).chunk).toBe(RELEVANCE_CHUNK_DEFAULT);
    }
    // A score at or above the threshold keeps, so 0 would keep everything: that
    // is "off" wearing the metric's clothes, and as invalid as a typo. Above the
    // rubric's ceiling nothing would ever be kept.
    expect(relevanceSettings({ NLM_RELEVANCE_THRESHOLD: "4" }).threshold).toBe(RELEVANCE_THRESHOLD_DEFAULT);
    expect(relevanceSettings({ NLM_RELEVANCE_THRESHOLD: "1.4" }).threshold).toBe(1.4);
    expect(relevanceSettings({ NLM_RELEVANCE_PHRASING: "vibes" }).phrasing).toBe("same");
  });

  it("keeps its marker next to the other state files, under an override", () => {
    expect(relevanceStatePath({ NLM_RELEVANCE_STATE: "/tmp/x.json" })).toBe("/tmp/x.json");
    expect(relevanceStatePath({})).toMatch(/relevance-nightly\.json$/);
  });
});

describe("parseInjectionRecord", () => {
  it("takes a kind-less ok recall fire with a prompt, a wire query, and injections", () => {
    expect(parseInjectionRecord(recallLine(NOW, ["s1", "s2"]))).toEqual({
      ts: NOW,
      conversationId: "conv-1",
      promptPreview: "what did we decide about the slo endpoint",
      memoryIds: ["s1", "s2"],
    });
  });

  it("ignores everything the judge cannot score", () => {
    const sessionStart = {
      promptPreview: "nlm-memory myrepo main Fix login bug Add tests Update docs",
      recallQuery: undefined,
    };
    const cases: [string, string][] = [
      [recallLine(NOW, ["s1"], { kind: "stop" }), "kind-carrying fire"],
      [recallLine(NOW, ["s1"], { recallOutcome: "timeout" }), "recall did not return"],
      [recallLine(NOW, ["s1"], { recallOutcome: undefined }), "no outcome field at all"],
      [recallLine(NOW, []), "injected nothing"],
      [recallLine(NOW, ["s1"], { promptPreview: "" }), "no prompt to judge against"],
      [recallLine(NOW, ["s1"], { recallQuery: undefined }), "legacy fire without a wire query"],
      [recallLine(NOW, ["s1"], { recallQuery: "   " }), "blank wire query"],
      [recallLine(NOW, ["s1"], sessionStart), "generated session-start query is not a prompt"],
      [recallLine(NOW, ["s1"], { ts: "not-a-date" }), "unparseable ts"],
      ["{corrupt", "malformed line"],
      ["", "blank line"],
    ];
    for (const [line, why] of cases) expect(parseInjectionRecord(line), why).toBeNull();
  });
});

describe("isNightlyEligiblePrompt", () => {
  const envelope = (kind: string, msg: string) =>
    `<paseo-system version="1" kind="${kind}" source-agent-id="f440eee4" message-id="827cb6a2" source-agent-title="x">${msg}</paseo-system>`;
  it("keeps genuine user prompts, including html-flavoured ones", () => {
    for (const p of [
      "what did we decide about the slo endpoint",
      "why does <p> wrap this div",
      "the paséo café wifi password",
      "please generate a weekly summary of merged PRs",
    ]) expect(isNightlyEligiblePrompt(p), p).toBe(true);
  });
  it("excludes leading Paseo envelopes, whole or truncated", () => {
    const full = (k: string) => `<paseo-system version="1" kind="${k}" source-agent-id="f" message-id="m">${"a".repeat(150)}`;
    for (const [p, why] of [
      [envelope("agent-message", "do the thing"), "agent message"],
      [envelope("agent-notification", "status update"), "agent notification"],
      [full("agent-message"), "full opening tag, truncated message"],
      [full("agent-notification"), "full opening tag, notification"],
      ["<paseo-system", "bare opening tag"],
      ["<paseo-sys", "truncated tag"],
      ["<paseo-", "truncated tag head"],
      ["<paseo", "shortest recognizable prefix"],
      ["  <paseo-system kind=\"x\">hi", "leading whitespace then envelope"],
    ] as [string, string][]) expect(isNightlyEligiblePrompt(p), why).toBe(false);
  });
  it("excludes the session titler opener, only when leading", () => {
    for (const p of ["Generate a title for this session", "  generate   a   title: login flow", "GENERATE A TITLE"]) {
      expect(isNightlyEligiblePrompt(p), p).toBe(false);
    }
    expect(isNightlyEligiblePrompt("tokens used to generate a title are billed")).toBe(true);
  });
});

describe("sampleRecords", () => {
  function lines(n: number, tsStepMs = 60_000): string {
    return Array.from({ length: n }, (_, i) => recallLine(NOW - i * tsStepMs, [`s${i}`])).join("\n") + "\n";
  }

  it("keeps only the last 24h", () => {
    const text = recallLine(NOW - 23 * HOUR, ["a"]) + "\n" + recallLine(NOW - 25 * HOUR, ["b"]) + "\n";
    const picked = sampleRecords(text, { now: NOW, sample: 60 });
    expect(picked.map((r) => r.memoryIds[0])).toEqual(["a"]);
  });

  it("caps at n and spreads the sample over the window", () => {
    const picked = sampleRecords(lines(100), { now: NOW, sample: 10 });
    expect(picked).toHaveLength(10);
    const gaps = picked.slice(1).map((r, i) => picked[i]!.ts - r.ts);
    // Newest first in the file, so gaps are positive and roughly the same size:
    // a stride sample, not "the last ten minutes of traffic".
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(60_000);
    expect(picked[0]!.ts).toBe(NOW);
  });

  it("is deterministic for the same file and returns all of it under the cap", () => {
    const text = lines(7);
    const a = sampleRecords(text, { now: NOW, sample: 60 });
    expect(a).toHaveLength(7);
    expect(sampleRecords(text, { now: NOW, sample: 3 }).map((r) => r.ts))
      .toEqual(sampleRecords(text, { now: NOW, sample: 3 }).map((r) => r.ts));
  });

  it("skips junk lines among the records", () => {
    const text = "nope\n" + recallLine(NOW, ["a"]) + "\n\n";
    expect(sampleRecords(text, { now: NOW, sample: 60 })).toHaveLength(1);
  });

  it("keeps only true prompt fires: drops session-start, envelopes, and titler", () => {
    const text = [
      recallLine(NOW, ["good"]),
      recallLine(NOW - 1000, ["s"], { promptPreview: "nlm-memory myrepo main Fix it", recallQuery: undefined }),
      recallLine(NOW - 2000, ["s"], { promptPreview: "<paseo-system kind=\"agent-message\">do the thing" }),
      recallLine(NOW - 3000, ["s"], { promptPreview: "Generate a title for this session" }),
      recallLine(NOW - 4000, ["s"], { recallQuery: "   " }),
    ].join("\n") + "\n";
    const picked = sampleRecords(text, { now: NOW, sample: 60 });
    expect(picked.map((r) => r.memoryIds)).toEqual([["good"]]);
  });
});

describe("relevanceQuestions", () => {
  it("asks one score question per memory, keyed positionally", () => {
    const q = relevanceQuestions([MEMO, { ...MEMO, id: "s2" }], "same");
    expect(Object.keys(q)).toEqual(["m0", "m1"]);
    const m0 = q["m0"]!;
    expect(m0.type).toBe("score");
    if (m0.type !== "score") return;
    expect(m0.instructions).toContain("same task or the same system");
    expect(m0.instructions).toContain(MEMO.label);
    expect(m0.instructions).toContain(MEMO.summary);
    expect(m0.criteria).toHaveLength(4);
    expect(m0.criteria[3]).toContain("Same task");
  });

  it("swaps only the wording between phrasings, and caps a long summary", () => {
    const long = { id: "s", label: "L", summary: "y".repeat(3000) };
    const direct = relevanceQuestions([long], "direct")["m0"]!;
    expect(direct.type === "score" && direct.instructions).toContain("How relevant is this memory");
    expect(direct.type === "score" && direct.instructions.length).toBeLessThan(1600);
  });
});

describe("aggregateRelevance", () => {
  const pair = (score: number) => ({
    ts: NOW,
    conversationId: "c",
    promptPreview: "p",
    memory: MEMO,
    score,
    kept: score >= RELEVANCE_THRESHOLD_DEFAULT,
  });

  it("is the kept share, with the threshold inclusive", () => {
    const agg = aggregateRelevance([pair(2), pair(0.5), pair(RELEVANCE_THRESHOLD_DEFAULT), pair(1.42)]);
    expect(agg).toEqual({ value: 0.5, pairs: 4, kept: 2 });
  });

  it("rounds to 4 dp and says nothing when nothing was scored", () => {
    expect(aggregateRelevance(Array.from({ length: 3 }, () => pair(3)))!.value).toBe(1);
    expect(aggregateRelevance(Array.from({ length: 3 }, () => pair(0)))!.value).toBe(0);
    // 1 of 7 = 0.142857.. -> the same rounding the timeout rate uses.
    expect(aggregateRelevance([pair(3), ...Array.from({ length: 6 }, () => pair(0))])!.value).toBe(0.1429);
    expect(aggregateRelevance([])).toBeNull();
  });
});

describe("expandMemories", () => {
  const rec = (ids: string[]): InjectionRecord => ({ ts: NOW, conversationId: "c", promptPreview: "p", memoryIds: ids });

  it("dedupes ids and reads the store in bounded batches", async () => {
    const batches: string[][] = [];
    const memos = Array.from({ length: 120 }, (_, i) => ({ id: `s${i}`, label: `L${i}`, summary: "s" }));
    const map = await expandMemories(sessionsWith(memos, batches), [rec(["s0", "s1", "s0"]), rec(memos.map((m) => m.id))], "t1");
    expect(map.size).toBe(120);
    expect(batches.map((b) => b.length)).toEqual([50, 50, 20]);
    expect(batches.every((b) => b.length <= 50)).toBe(true);
  });

  it("drops ids the store does not have instead of judging an empty memory", async () => {
    const map = await expandMemories(sessionsWith([MEMO]), [rec(["s1", "gone"])], "t1");
    expect([...map.keys()]).toEqual(["s1"]);
  });

  it("tolerates a null label or summary from the row", async () => {
    const reader = { getByIds: async () => [{ id: "s1", label: null, summary: null }] };
    expect((await expandMemories(reader, [rec(["s1"])], "t1")).get("s1")).toEqual({ id: "s1", label: "", summary: "" });
  });
});

describe("runRelevanceNightly", () => {
  let tmp: string;
  let log: string;
  let warns: string[];
  let recorded: SloRelevanceSample[];

  const ENV = {
    NLM_RELEVANCE_JUDGE: "on",
    NLM_CLASSIFIER_BASE_URL: "http://127.0.0.1:4000",
    NLM_CLASSIFIER_MODEL: "litellm-classifier",
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-rel-nightly-"));
    log = join(tmp, "hook-log.jsonl");
    warns = [];
    recorded = [];
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  function run(
    env: Record<string, string> = ENV,
    ask: (state: unknown, questions: Record<string, JudgeQuestion>, opts: unknown) => Promise<{ answers: Record<string, JudgeAnswer> }> = async () => ({ answers: answersFor([2]) }),
    memos: readonly RelevanceMemory[] = [MEMO],
    pairsDir = join(tmp, "relevance"),
  ) {
    return runRelevanceNightly({
      env,
      now: () => NOW,
      hookLog: log,
      pairsDir,
      sessions: sessionsWith(memos),
      ask: ask as never,
      logger: (m) => warns.push(m),
      record: (s) => recorded.push(s),
    });
  }

  it("does not exist when the flag is off: no read, no call, no log line", async () => {
    const res = await run({});
    expect(res).toEqual({ ran: false, reason: "off" });
    expect(warns).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it("scores the sample and records the kept share with its provenance", async () => {
    writeFileSync(log, [recallLine(NOW - HOUR, ["s1"]), recallLine(NOW - 2 * HOUR, ["s1"])].join("\n") + "\n", "utf8");
    const seen: { state: unknown; keys: string[]; opts: { baseUrl: string; path: string; model: string } }[] = [];
    const res = await run(ENV, async (state, questions, opts) => {
      seen.push({ state, keys: Object.keys(questions), opts: opts as never });
      // First prompt relevant, second not.
      return { answers: answersFor(seen.length === 1 ? [RELEVANCE_THRESHOLD_DEFAULT] : [0.4]) };
    });
    expect(res).toEqual({ ran: true, value: 0.5, pairs: 2, model: "litellm-classifier", pairsPath: join(tmp, "relevance", "2026-02-05.jsonl") });
    // One call per prompt, the prompt alone in state, on the classifier lane.
    expect(seen).toHaveLength(2);
    expect(seen[0]!.state).toEqual({ prompt: "what did we decide about the slo endpoint" });
    expect(seen[0]!.keys).toEqual(["m0"]);
    expect(seen[0]!.opts).toMatchObject({
      baseUrl: "http://127.0.0.1:4000",
      model: "litellm-classifier",
    });
    expect(recorded).toEqual([{
      at: NOW,
      value: 0.5,
      pairs: 2,
      threshold: RELEVANCE_THRESHOLD_DEFAULT,
      model: "litellm-classifier",
      phrasing: "same",
    }]);
    expect(warns).toEqual([]);
    // The night's pairs land next to it, in the shape the recalibration script
    // reads: what was asked, what it was asked about, what the judge said.
    if (res.ran !== true || res.pairsPath === null) throw new Error("expected the night to be scored and dumped");
    const lines = readFileSync(res.pairsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({
      ts: new Date(NOW - HOUR).toISOString(),
      conversationId: "conv-1",
      promptPreview: "what did we decide about the slo endpoint",
      memoryId: "s1",
      memoryLabel: "SLO endpoint design",
      score: RELEVANCE_THRESHOLD_DEFAULT,
      kept: true,
      threshold: RELEVANCE_THRESHOLD_DEFAULT,
      model: "litellm-classifier",
    });
    expect(lines[1]).toMatchObject({ ts: new Date(NOW - 2 * HOUR).toISOString(), score: 0.4, kept: false });
  });

  it("chunks memories into one call per chunk, in order", async () => {
    const memos = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, label: `L${i}`, summary: "x" }));
    writeFileSync(log, recallLine(NOW - HOUR, memos.map((m) => m.id)) + "\n", "utf8");
    const keySets: string[][] = [];
    const res = await run(
      ENV,
      async (_s, questions) => {
        const keys = Object.keys(questions);
        keySets.push(keys);
        return { answers: answersFor(keys.map(() => 3)) };
      },
      memos,
    );
    expect(keySets).toEqual([["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"], ["m0", "m1"]]);
    expect(res).toMatchObject({ ran: true, value: 1, pairs: 10, model: "litellm-classifier" });
  });

  it("a judge error is one WARN and no sample: the previous night stands", async () => {
    writeFileSync(log, [recallLine(NOW - HOUR, ["s1"]), recallLine(NOW - 2 * HOUR, ["s1"])].join("\n") + "\n", "utf8");
    const res = await run(ENV, async () => {
      throw new Error("judge HTTP 413");
    });
    expect(res.ran).toBe(false);
    expect(res.ran === false && res.reason).toBe("judge-error");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("judge HTTP 413");
    expect(warns[0]).toContain("skipping the night");
    expect(recorded).toEqual([]);
  });

  it("a reply missing a score is the same failure, not a dropped pair", async () => {
    writeFileSync(log, recallLine(NOW - HOUR, ["s1"]) + "\n", "utf8");
    const res = await run(ENV, async () => ({ answers: { other: score(2) } }));
    expect(res.ran === false && res.reason).toBe("judge-error");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("no score for m0");
    expect(recorded).toEqual([]);
  });

  it("warns and skips when the judge was turned on with no endpoint", async () => {
    writeFileSync(log, recallLine(NOW - HOUR, ["s1"]) + "\n", "utf8");
    const res = await run({ NLM_RELEVANCE_JUDGE: "on" });
    expect(res).toEqual({ ran: false, reason: "no-judge", detail: undefined });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("NLM_CLASSIFIER_BASE_URL");
    expect(recorded).toEqual([]);
  });

  it("says no-records when the window holds nothing judgeable", async () => {
    writeFileSync(log, recallLine(NOW - 3 * DAY, ["s1"]) + "\n", "utf8");
    expect(await run()).toEqual({ ran: false, reason: "no-records" });
    expect(warns).toEqual([]);
  });

  it("says no-pairs when every injected id is gone from the store", async () => {
    writeFileSync(log, recallLine(NOW - HOUR, ["deleted-1"]) + "\n", "utf8");
    expect(await run()).toEqual({ ran: false, reason: "no-pairs" });
    expect(recorded).toEqual([]);
  });
});

describe("classifier judge lane (T3333)", () => {
  it("resolves the daemon's classify lane: base URL required, model rides the classifier", () => {
    expect(classifierJudgeSettingsFromEnv({})).toBeNull();
    expect(classifierJudgeSettingsFromEnv({
      NLM_CLASSIFIER_BASE_URL: "http://127.0.0.1:4000",
      NLM_CLASSIFIER_MODEL: "litellm-classifier",
    })).toMatchObject({ baseUrl: "http://127.0.0.1:4000", model: "litellm-classifier" });
    // Explicit judge overrides win; the key rides the gateway vault value.
    expect(classifierJudgeSettingsFromEnv({
      NLM_CLASSIFIER_BASE_URL: "http://gw",
      NLM_RELEVANCE_JUDGE_BASE_URL: "http://other",
      NLM_RELEVANCE_JUDGE_MODEL: "judge-1",
    })).toMatchObject({ baseUrl: "http://other", model: "judge-1" });
  });

  it("parses one m<i>: score line per memory from the lane reply", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: "m0: 2\nm1: 0" } }],
    }), { status: 200 })) as typeof fetch;
    const { answers } = await askViaClassifyLane(
      { prompt: "which session fixed the slo endpoint" },
      relevanceQuestions([
        { id: "s1", label: "SLO endpoint design", summary: "Chose a gauge." },
        { id: "s2", label: "Unrelated", summary: "Grocery list." },
      ], "same"),
      { baseUrl: "http://gw", apiKey: "k", model: "litellm-classifier", timeoutMs: 1000, fetchImpl },
    );
    expect(answers["m0"]).toMatchObject({ type: "score", score: 2 });
    expect(answers["m1"]).toMatchObject({ type: "score", score: 0 });
  });

  it("rejects nonconforming score lines instead of mis-scoring the night (review T3333-4)", async () => {
    for (const content of ["m0: 12", "m0: 2.5", "m0:2x", "score: 2"]) {
      const fetchImpl = (async () => new Response(JSON.stringify({
        choices: [{ message: { content } }],
      }), { status: 200 })) as typeof fetch;
      await expect(askViaClassifyLane(
        { prompt: "p" },
        relevanceQuestions([{ id: "s1", label: "L", summary: "S" }], "same"),
        { baseUrl: "http://gw", apiKey: "k", model: "m", timeoutMs: 1000, fetchImpl },
      )).rejects.toThrow(/no score for m0/);
    }
  });

  it("accepts leading whitespace and list bullets on score lines (review T3333-round2-2)", async () => {
    for (const content of ["  m0: 2\n  m1: 0", "- m0: 2\n- m1: 0", "\tm0: 2\nm1: 0"]) {
      const fetchImpl = (async () => new Response(JSON.stringify({
        choices: [{ message: { content } }],
      }), { status: 200 })) as typeof fetch;
      const { answers } = await askViaClassifyLane(
        { prompt: "p" },
        relevanceQuestions([{ id: "s1", label: "L1", summary: "S1" }, { id: "s2", label: "L2", summary: "S2" }], "same"),
        { baseUrl: "http://gw", apiKey: "k", model: "m", timeoutMs: 1000, fetchImpl },
      );
      expect(answers["m0"]).toMatchObject({ type: "score", score: 2 });
      expect(answers["m1"]).toMatchObject({ type: "score", score: 0 });
    }
  });

  it("fails the night when the lane reply has no score line", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: "both look fine" } }],
    }), { status: 200 })) as typeof fetch;
    await expect(askViaClassifyLane(
      { prompt: "p" },
      relevanceQuestions([{ id: "s1", label: "L", summary: "S" }], "same"),
      { baseUrl: "http://gw", apiKey: "k", model: "m", timeoutMs: 1000, fetchImpl },
    )).rejects.toThrow(/no score for m0/);
  });
});

describe("the calibration pairs dump", () => {
  let tmp: string;
  let dir: string;
  const pair = (score: number, id = "s1"): ScoredPair => ({
    ts: NOW,
    conversationId: "conv-1",
    promptPreview: "the prompt as the hook saw it",
    memory: { id, label: `label of ${id}`, summary: "s" },
    score,
    kept: score >= RELEVANCE_THRESHOLD_DEFAULT,
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-rel-pairs-"));
    dir = join(tmp, "relevance");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("is one file per UTC night, replaced rather than appended", () => {
    const path = writePairs(dir, new Date(NOW), [pair(2), pair(0)], 1.43, "clef-flash-oQ8e");
    expect(path).toBe(join(dir, "2026-02-05.jsonl"));
    expect(readFileSync(path!, "utf8").trim().split("\n")).toHaveLength(2);
    writePairs(dir, new Date(NOW), [pair(1)], 1.43, "clef-flash-oQ8e");
    expect(readFileSync(path!, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(["2026-02-05.jsonl"]); // no tmp file left behind
  });

  it("keeps RELEVANCE_PAIRS_KEEP_DAYS nights and drops everything older", () => {
    mkdirSync(dir, { recursive: true });
    const back = (days: number) => new Date(NOW - days * 86_400_000).toISOString().slice(0, 10) + ".jsonl";
    writeFileSync(join(dir, back(RELEVANCE_PAIRS_KEEP_DAYS - 1)), "oldest kept\n", "utf8");
    writeFileSync(join(dir, back(RELEVANCE_PAIRS_KEEP_DAYS)), "one past the window\n", "utf8");
    writeFileSync(join(dir, back(120)), "ancient\n", "utf8");
    writeFileSync(join(dir, "notes.txt"), "not ours\n", "utf8"); // retention only touches dated pair files
    writePairs(dir, new Date(NOW), [pair(2)], 1.43, "m");
    expect(readdirSync(dir).sort()).toEqual([back(RELEVANCE_PAIRS_KEEP_DAYS - 1), "2026-02-05.jsonl", "notes.txt"].sort());
  });

  it("an unwritable target costs a WARN, never the night", async () => {
    const blocker = join(tmp, "blocker");
    writeFileSync(blocker, "not a directory", "utf8");
    const log: string[] = [];
    const hookLog = join(tmp, "hook-log.jsonl");
    writeFileSync(hookLog, recallLine(NOW - HOUR, ["s1"]) + "\n", "utf8");
    const recorded: SloRelevanceSample[] = [];
    const res = await runRelevanceNightly({
      env: { NLM_RELEVANCE_JUDGE: "on", NLM_CLASSIFIER_BASE_URL: "http://h" },
      now: () => NOW,
      hookLog,
      pairsDir: blocker, // a file where the pairs directory should be
      sessions: sessionsWith([MEMO]),
      ask: async () => ({ answers: answersFor([2]) }),
      logger: (m) => log.push(m),
      record: (s) => recorded.push(s),
    });
    expect(res).toMatchObject({ ran: true, value: 1, pairsPath: null });
    expect(recorded).toHaveLength(1);
    expect(log).toEqual(["[relevance] WARN could not write the calibration pairs; the metric still stands"]);
  });

  it("sits in the state directory unless NLM_RELEVANCE_DIR says otherwise", () => {
    expect(relevancePairsDir({ NLM_RELEVANCE_DIR: "/tmp/p" })).toBe("/tmp/p");
    expect(relevancePairsDir({})).toMatch(/relevance$/);
  });
});
