/**
 * UserPromptSubmit hook entrypoint for NLM recall.
 *
 * runHook is the testable orchestration; main() is the thin process wrapper
 * (stdin / stdout / fetch / env). Every path is fail-open: any error yields
 * no output and a clean exit, so the hook can never block or fail a prompt.
 *
 * Mode is read from NLM_HOOK_MODE (default "shadow"). Runtime attribution is
 * read from NLM_HOOK_RUNTIME (default "claude-code") so packaged hooks can
 * share this entrypoint without polluting query logs.
 */

import { classifyPrompt, unwrapAgentEnvelope } from "@core/hook/gate.js";
import { recentConversationContext, topicalWordCount } from "./recent-context.js";
import { appendHookLog, RECALL_QUERY_LOG_CHARS } from "@core/hook/hook-log.js";
import { loadSurfaced, recordSurfaced } from "@core/hook/memo.js";
import { applyHubness, HUB_WINDOW_DAYS } from "@core/hook/hubness.js";
import { countRecentInjectionPrompts } from "@core/recall/hook-recall-log.js";
import { DEFAULT_TEAM_ID } from "@core/tenancy/default-team.js";
import { formatPointerBlock, type PointerConcept, type PointerExemplar, type PointerFact } from "@core/hook/pointer-block.js";
import { selectHits, type RecallHitInput } from "@core/hook/select.js";
import { autoloadEnv } from "../llm/env-autoload.js";
import { recallOverHttp, type RecallOutcome } from "./recall-over-http.js";
import { parseScoreFloor, parseRelativeFloor } from "./score-floor.js";
import { readStdin, hookModeFromEnv, isMainModule } from "./hook-helpers.js";
import { promptRecallEnabled } from "@core/hook/prompt-recall-enabled.js";

// Keyword recall returns raw BM25 scores (unbounded, not the 0..1 hybrid
// scale). FTS5 MATCH already gates relevance — only lexically-matching
// sessions come back — so the default floor is 0. NLM_RECALL_SCORE_FLOOR lets
// an operator raise it once the shadow log's surfaced-vs-cited score
// distribution (nlm precision --verbose) justifies a real cutoff.
// parseScoreFloor guards against a bad env value: a non-numeric / non-finite /
// negative input falls back to 0 instead of silently deny-all'ing recall
// (matchScore >= NaN is always false in select.ts).
// Lazy, not module-scope: autoloadEnv() runs inside main(), after imports are
// evaluated, so an eager read silently ignores ~/.nlm/.env. See recallTimeoutMs
// in recall-over-http.ts.
const scoreThreshold = () => parseScoreFloor(process.env["NLM_RECALL_SCORE_FLOOR"]);
// Portable per-fire noise floor: drop tail hits below this fraction of the
// fire's median score. Default 0.9 (calibrated, #284) — trims weak tail recalls
// while keeping ~97% of cited ones. Only the per-message keyword path runs this;
// the session-start hybrid path is left unfiltered (unmeasured).
const relativeFloor = () => parseRelativeFloor(process.env["NLM_RECALL_REL_FLOOR"], 0.9);

// T1783 hub damping — settings live in env like the floors above, read per
// call (autoloadEnv runs inside main()). Defaults are the shipped posture;
// Part 3 of the T1783 eval (docs/eval/T1783-recall-hubs.md) set the shipped
// default for NLM_HOOK_HUB_DAMP from the replayed precision.
//   NLM_HOOK_HUB_DAMP=off|0  disables both steps below (pre-T1783 behavior).
//   NLM_HOOK_HUB_ALPHA       penalty weight in score/(1+alpha*ln(1+spread));
//                            spread = distinct prompts injected into over
//                            HUB_WINDOW_DAYS, armed from 2 up (a recurring
//                            single prompt re-firing recall is not hubness).
//   NLM_HOOK_LEX_FLOOR       a hit below this raw score with ZERO shared
//                            content terms with the prompt is dropped.
// Replay posture (T1783 Part 3, tables in docs/eval/T1783-recall-hubs.md):
// the penalty ships on at alpha 0.5 (+1.2pp precision-at<=3 micro / +1.1pp
// macro, named-hub fires 4 -> 2, relevant injections -2.9% — inside the 5%
// guardrail). The guard measured EXACTLY inert on 110 real prompts (a
// same-domain corpus shares some content term with almost every prompt), so
// it ships disabled at floor 0 — set NLM_HOOK_LEX_FLOOR>0 to arm it.
const DEFAULT_HUB_DAMP = true;
const DEFAULT_HUB_ALPHA = 0.5;
const DEFAULT_LEX_FLOOR = 0;

/** "off"/"0" disables, anything else enables, unset falls back to default. */
export function parseHubDampEnabled(raw: string | undefined, fallback: boolean): boolean {
  const s = raw?.trim().toLowerCase();
  if (s === undefined || s === "") return fallback;
  return s !== "off" && s !== "0";
}

/** Non-negative finite weight; bad input collapses to the default (never deny-all). */
export function parseHubNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const hubDampEnabled = () =>
  parseHubDampEnabled(process.env["NLM_HOOK_HUB_DAMP"], DEFAULT_HUB_DAMP);
const hubAlpha = () => parseHubNumber(process.env["NLM_HOOK_HUB_ALPHA"], DEFAULT_HUB_ALPHA);
const hubLexicalFloor = () => parseHubNumber(process.env["NLM_HOOK_LEX_FLOOR"], DEFAULT_LEX_FLOOR);

const PER_FIRE_CAP = 3;
const PER_CONVERSATION_CAP = 10;
const PROMPT_PREVIEW_CHARS = 200;

export function parseHookDeadline(raw: string | undefined, defaultMs = 4000): number {
  if (raw === undefined) return defaultMs;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : defaultMs;
}

// #396: the outer deadline wraps recall + formatting and must exceed
// RECALL_TIMEOUT_MS (default 4000ms in recall-over-http.ts) with headroom.
// Invariant: HOOK_DEADLINE_MS > RECALL_TIMEOUT_MS at defaults. If the outer
// equals the inner, the deadline fires before post-recall work can complete.
export function hookDeadlineMs(): number {
  return parseHookDeadline(process.env["NLM_HOOK_DEADLINE_MS"], 6000);
}

async function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  if (ms <= 0) return fallback;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export type HookMode = "shadow" | "live";

export function hookRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = env["NLM_HOOK_RUNTIME"]?.trim();
  return raw ? raw : "claude-code";
}

/**
 * Whether the per-prompt ambient recall hook should run at all.
 *
 * Pull-first posture (default since #392, 2026-07-03): fresh installs run
 * per-prompt ambient recall OFF and agents pull memory on demand via the
 * recall MCP tools. Measured basis (U1, locked judge): pulls 72.4% useful
 * vs ambient injection 18.2%/7.9%. NLM_HOOK_PROMPT_RECALL=on opts back in;
 * any other already-set value keeps its pre-flip meaning (non-"off" = on)
 * so existing installs are untouched. Independent of NLM_HOOK_MODE, which
 * governs the once-per-session passive layer (session-start hook), which
 * stays on.
 *
 * Single source of truth lives in `@core/hook/prompt-recall-enabled.js`;
 * this re-export keeps the existing import path working.
 */
export { promptRecallEnabled };

export interface HookInput {
  readonly prompt: string;
  readonly conversationId: string;
  /** Runtime transcript path, when the runtime exposes one (Claude Code does). */
  readonly transcriptPath?: string;
}

/**
 * The recall query. Default is the bare prompt (today's behavior). When the
 * context-recall flag is on AND the prompt is thin (few content words — the
 * measured off-topic failure band) AND a transcript is available, prepend the
 * recent conversation turns so the query carries the topic the thin prompt
 * lacks. Flag-gated + thin-only + fallback => never worse than today.
 */
export function buildRecallQuery(input: HookInput, env: NodeJS.ProcessEnv = process.env): string {
  if (env["NLM_HOOK_CONTEXT_RECALL"] !== "1") return input.prompt;
  if (!input.transcriptPath) return input.prompt;
  const minWords = Number.parseInt(env["NLM_HOOK_CONTEXT_MIN_WORDS"] ?? "3", 10);
  if (topicalWordCount(input.prompt) >= minWords) return input.prompt;
  const context = recentConversationContext(input.transcriptPath);
  return context ? `${context} ${input.prompt}` : input.prompt;
}

export interface RecallFetchResult {
  readonly hits: ReadonlyArray<RecallHitInput>;
  readonly facts: ReadonlyArray<PointerFact>;
  readonly exemplars?: ReadonlyArray<PointerExemplar>;
  readonly concepts?: ReadonlyArray<PointerConcept>;
  readonly outcome?: RecallOutcome;
}

export interface RunHookDeps {
  readonly mode: HookMode;
  /**
   * Returns hits + optional related facts. Older callers may return a
   * bare hit array; runHook normalizes both shapes.
   */
  readonly recall: (
    prompt: string,
  ) => Promise<ReadonlyArray<RecallHitInput> | RecallFetchResult>;
  /** Wall-clock deadline for the recall stage. Defaults to NLM_HOOK_DEADLINE_MS (6000ms; must exceed the recall HTTP timeout, see #396). */
  readonly deadlineMs?: number;
  /**
   * id -> distinct prompts it was injected into over the recent window,
   * feeding the hubness penalty. Omitted in production: runHook then reads
   * it from the hook-log tail itself. Tests supply it directly.
   */
  readonly injectionCounts?: ReadonlyMap<string, number>;
}

function normalizeRecall(
  raw: ReadonlyArray<RecallHitInput> | RecallFetchResult,
): RecallFetchResult {
  if (Array.isArray(raw)) return { hits: raw, facts: [] };
  return raw as RecallFetchResult;
}

/** Orchestration. Returns the text to emit on stdout ("" for nothing). */
export async function runHook(input: HookInput, deps: RunHookDeps): Promise<string> {
  // An agent-notification is a status event with no query behind it, so it
  // skips exactly like harness boilerplate. Everything else is classified on
  // the envelope's message, so its routing UUIDs never reach the query.
  const envelope = unwrapAgentEnvelope(input.prompt);
  const gate = envelope.kind === "agent-notification" ? "skip" : classifyPrompt(envelope.text);
  const preview = input.prompt.slice(0, PROMPT_PREVIEW_CHARS);

  if (gate === "generative" || gate === "skip") {
    // Client-side hook composition root: no per-tenant CLI/hook concept exists
    // today, so DEFAULT_TEAM_ID is this surface's real identity, not a placeholder.
    appendHookLog(DEFAULT_TEAM_ID, {
      ts: new Date().toISOString(),
      conversationId: input.conversationId,
      promptPreview: preview,
      gate,
      hits: [],
      wouldInject: [],
      estTokens: 0,
      mode: deps.mode,
    });
    return "";
  }

  const deadline = Date.now() + (deps.deadlineMs ?? hookDeadlineMs());
  const recallQuery = buildRecallQuery({ ...input, prompt: envelope.text });

  // The outer deadline and the inner HTTP timeout are separate budgets; both
  // yield an empty result, so both must name themselves or the log conflates
  // them with a real miss.
  let fetched: RecallFetchResult = { hits: [], facts: [], outcome: "timeout" };
  const recallStart = performance.now();
  try {
    fetched = normalizeRecall(
      await withDeadline(
        deps.recall(recallQuery),
        deadline - Date.now(),
        { hits: [], facts: [], outcome: "timeout" },
      ),
    );
  } catch {
    fetched = { hits: [], facts: [], outcome: "unreachable" };
  }
  const latencyMs = Math.round(performance.now() - recallStart);
  // Hub damping (T1783): score recent over-injection down before selectHits,
  // and drop plateau-tie hits with no lexical contact with the prompt. When
  // disabled this is exactly the pre-T1783 path. countRecentInjectionPrompts is
  // fail-open, and it plus applyHubness only ever remove or reorder.
  const hits = hubDampEnabled()
    ? applyHubness(fetched.hits, {
        prompt: envelope.text,
        injectionCounts:
          deps.injectionCounts ?? countRecentInjectionPrompts(HUB_WINDOW_DAYS),
        alpha: hubAlpha(),
        lexicalFloor: hubLexicalFloor(),
      })
    : fetched.hits;

  const surfaced = loadSurfaced(DEFAULT_TEAM_ID, input.conversationId);
  const selected = selectHits({
    hits,
    surfaced,
    scoreThreshold: scoreThreshold(),
    relativeFloor: relativeFloor(),
    perFireCap: PER_FIRE_CAP,
    perConversationCap: PER_CONVERSATION_CAP,
  });

  const block = formatPointerBlock(selected, fetched.facts, fetched.exemplars, fetched.concepts ?? []);
  const estTokens = Math.ceil(block.length / 4);

  appendHookLog(DEFAULT_TEAM_ID, {
    ts: new Date().toISOString(),
    conversationId: input.conversationId,
    promptPreview: preview,
    gate,
    hits: hits.map((h) => ({ id: h.id, score: h.matchScore })),
    wouldInject: selected.map((h) => h.id),
    estTokens,
    mode: deps.mode,
    recallQuery: recallQuery.slice(0, RECALL_QUERY_LOG_CHARS),
    ...(recallQuery.length > RECALL_QUERY_LOG_CHARS ? { recallQueryTruncated: true } : {}),
    ...(fetched.outcome ? { recallOutcome: fetched.outcome } : {}),
    ...(fetched.outcome === "ok" ? { latencyMs } : {}),
  });

  if (deps.mode === "live" && selected.length > 0) {
    recordSurfaced(DEFAULT_TEAM_ID, input.conversationId, selected.map((h) => h.id));
    return block;
  }
  return "";
}

async function main(): Promise<void> {
  try {
    // Load ~/.nlm/.env so NLM_MCP_TOKEN is available before we hit /api/recall.
    // Hooks run as short-lived processes spawned by host runtimes with no shell
    // env beyond what the parent passed, so explicit .env load is required.
    autoloadEnv();
    const raw = await readStdin();
    const payload = JSON.parse(raw) as {
      prompt?: unknown;
      session_id?: unknown;
      transcript_path?: unknown;
    };
    const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
    const conversationId =
      typeof payload.session_id === "string" ? payload.session_id : "unknown";
    const transcriptPath =
      typeof payload.transcript_path === "string" ? payload.transcript_path : undefined;
    if (!prompt) return;

    // Option B (push -> pull): when per-prompt ambient recall is disabled, do
    // zero hot-path work — no recall call, no injection. Memory is
    // pulled on demand instead. The once-per-session passive layer
    // (session-start hook) is unaffected.
    if (!promptRecallEnabled()) return;

    const mode: HookMode = hookModeFromEnv();
    const runtime = hookRuntimeFromEnv();
    const out = await runHook(
      { prompt, conversationId, ...(transcriptPath ? { transcriptPath } : {}) },
      {
        mode,
        recall: (q) => recallOverHttp(q, runtime, conversationId === "unknown" ? undefined : conversationId),
      },
    );
    if (out) process.stdout.write(out);
  } catch {
    // Fail open — never block or fail a prompt.
  }
}

// Run main() only when invoked directly as a script, not when imported by tests.
if (isMainModule(import.meta.url, process.argv[1])) {
  void main();
}
