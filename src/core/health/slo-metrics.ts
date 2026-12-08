/**
 * SLO metrics store (T1771): rolling 24h/7d counters behind GET
 * /api/health/slo.
 *
 * Sources, in order of how they arrive:
 *   • Prompt-recall outcomes — the hook processes (not the daemon) append
 *     records to hook-log.jsonl, so the daemon tail-reads the file by byte
 *     offset instead of watching a writer it does not own. Records carrying a
 *     known `recallOutcome` (the ones without `kind`: prompt-recall and
 *     session-start fires) count toward the timeout-rate SLO; a numeric
 *     `latencyMs` on a record becomes a latency sample (p95). No latency
 *     field exists in the hook build today, so real deployments report
 *     `p95Ms: null` and the route omits the recallP95Ms breach — the shape is
 *     fixed now so the hook can add the field without an endpoint change.
 *   • Loop stalls — `recordStall(ms)` is fed by the lag monitor's
 *     `onStallObserved` (blocks over SLO_TARGETS.maxStallMs).
 *   • Ingest/classify lag — the last /api/health/ingest report the daemon
 *     sampled (`recordIngestReport`), reduced to minute gauges. A gauge, not
 *     a counter: a sample older than the queried window reads as missing.
 *   • Relevance precision — the nightly relevance judge (T1782, see
 *     core/health/relevance-judge.ts) records the share of sampled injections
 *     it judged relevant. Also a gauge, and deliberately *not* a target: on the
 *     eval holdout the judge cannot both keep most of the relevant memories and
 *     drop most of the noise, so this number is trend-only and nothing in the
 *     recall path reads it.
 *
 * Persistence: one small JSON file (slo-metrics.json) in the tenant state
 * dir, written atomically by `persist()` on the daemon's refresh timer —
 * same shape as the other small state files (update-check.json). Everything
 * is best-effort: a missing/corrupt file starts the counters empty, a failed
 * poll never throws into the timer.
 */

import {
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  fstatSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { timeSyncSlice, type SyncSliceTimingOptions } from "@core/scheduler/loop-monitor.js";
import { tenantStatePath } from "@core/tenancy/tenant-state-path.js";
import { DEFAULT_TEAM_ID } from "@core/tenancy/default-team.js";
import { hookLogPath } from "@core/recall/hook-recall-log.js";
import { queryLogPath } from "@core/recall/query-log.js";
import type { IngestLagReport } from "./ingest-lag.js";

export type SloWindow = "24h" | "7d";

export const SLO_WINDOW_MS: Record<SloWindow, number> = {
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
};

/**
 * Whether ambient per-prompt hook recall is off (T3360). Same reading as the
 * operator digest (`src/cli/digest.ts`): "off"/"0"/"false"/"no" (case and
 * surrounding whitespace ignored) disable it; unset or any other value leaves
 * the hook lane in the judged union, so pre-existing hook samples keep their
 * old meaning until the operator explicitly turns the lane off.
 * Entry points only (the /api/health/slo route): the pure computation takes
 * the basis via SloComputeOptions and must never call this.
 */
export function isHookPromptRecallOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env["NLM_HOOK_PROMPT_RECALL"] ?? "").trim().toLowerCase();
  return raw !== "" && ["off", "0", "false", "no"].includes(raw);
}

/** Targets GET /api/health/slo reports against. Fixed for now; the response
 *  echoes them so a dashboard never hardcodes a copy. */
export const SLO_TARGETS = {
  /** Fraction of judged recall outcomes that timed out — the MCP pull path
   *  (all recall_* tools) when the hook lane is off, the hook+MCP union
   *  when it is on. */
  timeoutRate: 0.02,
  /** Judged recall p95 latency; not evaluated when no latency samples exist. */
  recallP95Ms: 1000,
  /** Longest tolerated synchronous event-loop block. */
  maxStallMs: 250,
  /** Oldest wait past ingest eligibility (last write + idle window), in minutes. */
  lagMinutes: 15,
} as const;

export type SloTargetName = keyof typeof SLO_TARGETS;

export const RECALL_OUTCOMES = ["ok", "timeout", "unreachable", "http-error", "skipped"] as const;
export type RecallOutcome = (typeof RECALL_OUTCOMES)[number];

function isRecallOutcome(v: unknown): v is RecallOutcome {
  return typeof v === "string" && (RECALL_OUTCOMES as readonly string[]).includes(v);
}

export interface SloRecallEvent {
  readonly ts: number;
  readonly outcome: RecallOutcome;
  readonly latencyMs?: number;
}

/** Outcomes for directly-recorded recall calls (T3332: MCP recall_* tools and
 *  the HTTP recall routes). Distinct from the hook-lane RECALL_OUTCOMES above:
 *  hook outcomes arrive via the hook-log tail; these are recorded in-process by
 *  the caller and carry their tool + source labels. `degraded` means the call
 *  returned evidence with a lane down (modeUnavailable / partial coverage). */
export const MCP_RECALL_OUTCOMES = ["ok", "timeout", "error", "degraded"] as const;
export type McpRecallOutcome = (typeof MCP_RECALL_OUTCOMES)[number];

function isMcpRecallOutcome(v: unknown): v is McpRecallOutcome {
  return typeof v === "string" && (MCP_RECALL_OUTCOMES as readonly string[]).includes(v);
}

export const MCP_RECALL_SOURCES = ["mcp", "http"] as const;
export type McpRecallSource = (typeof MCP_RECALL_SOURCES)[number];

function isMcpRecallSource(v: unknown): v is McpRecallSource {
  return typeof v === "string" && (MCP_RECALL_SOURCES as readonly string[]).includes(v);
}

export interface SloMcpRecallEvent {
  readonly ts: number;
  /** Recall entry point: recall_sessions, recall_context, recall_facts, ... */
  readonly tool: string;
  readonly source: McpRecallSource;
  readonly outcome: McpRecallOutcome;
  readonly latencyMs: number;
  /** Degraded reason (modeUnavailable, partial-coverage reason). */
  readonly reason?: string;
}

export interface SloStallEvent {
  readonly ts: number;
  readonly ms: number;
  /** Active-job snapshot at the stall (T3330). Absent on records written before T3330. */
  readonly jobs?: readonly string[];
}

/** One hook-sourced query_log line carrying per-stage recall timings (T1770).
 *  `timingsMs` is the logged `timings_ms` object: only the stages that ran,
 *  plus `total`. */
export interface SloStageSample {
  readonly ts: number;
  readonly timingsMs: Readonly<Record<string, number>>;
}

export interface SloIngestSample {
  readonly sampledAt: number;
  /** Oldest wait past ingest eligibility at sample time; null when nothing was pending. */
  readonly lagMinutes: number | null;
  /** Minutes since the classifier last progressed; null when never. */
  readonly classifyLagMinutes: number | null;
  readonly lagging: boolean;
  readonly timeouts1h: number;
  readonly summary: string;
}

/** One night's relevance measurement (T1782). `threshold`/`model`/
 *  `phrasing` travel with the value because the number is only comparable
 *  night to night while they stay fixed. */
export interface SloRelevanceSample {
  readonly at: number;
  /** Share of the sampled (prompt, memory) pairs the judge kept, 0-1. */
  readonly value: number;
  readonly pairs: number;
  readonly threshold: number;
  readonly model: string;
  readonly phrasing: string;
}

export interface SloState {
  readonly savedAt: number;
  readonly recall: readonly SloRecallEvent[];
  /** Directly-recorded recall calls (T3332), labelled by tool + source. The
   *  hook-lane `recall` array above is untouched, so hook stats stay separate. */
  readonly mcpRecall: readonly SloMcpRecallEvent[];
  readonly stalls: readonly SloStallEvent[];
  /** Per-stage recall timings from the hook-sourced query_log tail (T1770). */
  readonly stageSamples: readonly SloStageSample[];
  readonly ingest: SloIngestSample | null;
  readonly relevance: SloRelevanceSample | null;
}

const MAX_WINDOW_MS = SLO_WINDOW_MS["7d"];
/** Retention cap for stage samples. Every sample carries one reading per stage
 *  it ran, so capping samples caps each stage at the same bound per window.
 *  7d of hook recall is well under this in practice; the cap bounds the state
 *  file if a daemon was down for days and re-tails a busy log. */
const MAX_STAGE_SAMPLES = 5_000;
/** Retention cap for directly-recorded recall events (T3332). Agent recall
 *  volume is far higher than hook fires; the cap bounds the state file while
 *  7d of MCP traffic stays well under it in practice. */
const MAX_MCP_RECALL_EVENTS = 5_000;
const EMPTY_STATE: SloState = {
  savedAt: 0,
  recall: [],
  mcpRecall: [],
  stalls: [],
  stageSamples: [],
  ingest: null,
  relevance: null,
};

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** Drop events past the largest supported window (clock-skewed future ts kept
 *  — they belong to a window query, not to pruning). Both gauges survive:
 *  window membership is decided at query time, not here. */
export function pruneSloState(state: SloState, nowMs: number): SloState {
  const cutoff = nowMs - MAX_WINDOW_MS;
  const stageSamples = state.stageSamples.filter((e) => e.ts >= cutoff);
  const mcpRecall = state.mcpRecall.filter((e) => e.ts >= cutoff);
  return {
    savedAt: state.savedAt,
    recall: state.recall.filter((e) => e.ts >= cutoff),
    // Appended in record order (≈ ts order), so dropping the oldest is a slice.
    mcpRecall: mcpRecall.length > MAX_MCP_RECALL_EVENTS
      ? mcpRecall.slice(mcpRecall.length - MAX_MCP_RECALL_EVENTS)
      : mcpRecall,
    stalls: state.stalls.filter((e) => e.ts >= cutoff),
    // Appended in poll order (≈ ts order), so dropping the oldest is a slice.
    stageSamples: stageSamples.length > MAX_STAGE_SAMPLES
      ? stageSamples.slice(stageSamples.length - MAX_STAGE_SAMPLES)
      : stageSamples,
    ingest: state.ingest,
    relevance: state.relevance,
  };
}

// ── computation (pure) ────────────────────────────────────────────────

/** Per-tool MCP-path recall stats (T3332). */
export interface SloMcpToolActual {
  readonly samples: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  /** timeouts/total, null when the tool has no samples in the window. */
  readonly timeoutRate: number | null;
}

/** The recall numbers the timeoutRate/recallP95Ms breaches are judged on
 *  (T3360). `basis` names the judged set: "mcp" (every directly-recorded
 *  recall_* call, all tools and sources) when the hook lane is off,
 *  "union" (hook outcomes plus those calls) when it is on. The hook-lane
 *  `outcomes`/`recallLatency` sections keep reporting their own numbers
 *  either way. */
export interface SloJudgedRecall {
  readonly basis: "mcp" | "union";
  readonly samples: number;
  readonly timeoutRate: number | null;
  readonly p95Ms: number | null;
}

export interface SloActual {
  readonly outcomes: {
    readonly total: number;
    readonly byOutcome: Readonly<Record<RecallOutcome, number>>;
    /** timeouts/total, null when the window holds no outcomes. */
    readonly timeoutRate: number | null;
  };
  readonly recallLatency: {
    readonly samples: number;
    /** Nearest-rank p95; null when no latency sample exists (older hook builds). */
    readonly p95Ms: number | null;
  };
  /** Recall p50/p95 + timeout rate over the MCP path (T3332), keyed from
   *  directly-recorded recall_* calls labelled source "mcp". The hook-lane
   *  `outcomes`/`recallLatency` above are untouched, so hook stats stay
   *  separate. HTTP-source recalls are recorded in the same store but excluded
   *  here — this section is the MCP agent path only. */
  readonly mcpRecall: {
    readonly samples: number;
    readonly p50Ms: number | null;
    readonly p95Ms: number | null;
    readonly timeoutRate: number | null;
    readonly byTool: Readonly<Record<string, SloMcpToolActual>>;
  };
  /** Breach basis for timeoutRate/recallP95Ms (T3360). */
  readonly judgedRecall: SloJudgedRecall;
  readonly stalls: {
    readonly count: number;
    readonly maxMs: number | null;
  };
  /** Per-stage recall timing stats (T1770), keyed by stage name (rewrite,
   *  embed, semantic, keyword, facts, exemplars, concepts, total) over the
   *  hook-sourced query_log samples in the window. Stages with no samples
   *  are absent. Diagnostic only — never a breach target. */
  readonly recallStages: Readonly<Record<string, {
    readonly samples: number;
    readonly p50Ms: number | null;
    readonly p95Ms: number | null;
  }>>;
  readonly ingest: {
    readonly sampledAt: string;
    readonly lagMinutes: number | null;
    readonly classifyLagMinutes: number | null;
    readonly lagging: boolean;
    readonly timeouts1h: number;
    readonly summary: string;
  } | null;
  /** Nightly relevance-precision gauge; null when the last sample falls
   *  outside the queried window (or the job is off). */
  readonly relevancePrecision: {
    readonly value: number;
    readonly pairs: number;
    readonly threshold: number;
    readonly model: string;
    readonly at: string;
  } | null;
}

/** Nearest-rank p95 (ceil(0.95*n)); null for an empty sample set. */
export function p95(samples: readonly number[]): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[idx]!;
}

/** Nearest-rank p50 (ceil(0.5*n)); null for an empty sample set. */
export function p50(samples: readonly number[]): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(0.5 * sorted.length) - 1);
  return sorted[idx]!;
}

/** Options for the pure SLO computation (review round: the computation itself
 *  never reads ambient env). Omit `hookPromptRecallOff` (or leave it
 *  undefined) for the legacy union basis; pass true for the MCP-only basis.
 *  Only route/daemon entry points read `NLM_HOOK_PROMPT_RECALL` (via
 *  isHookPromptRecallOff) and pass the result in here. */
export interface SloComputeOptions {
  readonly hookPromptRecallOff?: boolean;
}

export function computeSloActual(
  state: SloState,
  window: SloWindow,
  nowMs: number,
  opts: SloComputeOptions = {},
): SloActual {
  const from = nowMs - SLO_WINDOW_MS[window];
  const recall = state.recall.filter((e) => e.ts >= from && e.ts <= nowMs);
  const byOutcome: Record<RecallOutcome, number> = {
    ok: 0,
    timeout: 0,
    unreachable: 0,
    "http-error": 0,
    skipped: 0,
  };
  const latencies: number[] = [];
  for (const e of recall) {
    byOutcome[e.outcome] += 1;
    if (typeof e.latencyMs === "number" && Number.isFinite(e.latencyMs) && e.latencyMs >= 0) {
      latencies.push(e.latencyMs);
    }
  }
  const stalls = state.stalls.filter((e) => e.ts >= from && e.ts <= nowMs);
  const mcpEvents = (state.mcpRecall ?? []).filter((e) => e.ts >= from && e.ts <= nowMs && e.source === "mcp");
  const mcpLatencies = mcpEvents.map((e) => e.latencyMs);
  const mcpTimeouts = mcpEvents.filter((e) => e.outcome === "timeout").length;
  const mcpToolAcc = new Map<string, { latencies: number[]; timeouts: number }>();
  for (const e of mcpEvents) {
    let acc = mcpToolAcc.get(e.tool);
    if (!acc) {
      acc = { latencies: [], timeouts: 0 };
      mcpToolAcc.set(e.tool, acc);
    }
    acc.latencies.push(e.latencyMs);
    if (e.outcome === "timeout") acc.timeouts += 1;
  }
  const mcpToolActual: Record<string, SloMcpToolActual> = {};
  for (const [tool, acc] of mcpToolAcc) {
    mcpToolActual[tool] = {
      samples: acc.latencies.length,
      p50Ms: p50(acc.latencies),
      p95Ms: p95(acc.latencies),
      timeoutRate: acc.latencies.length === 0 ? null : round1((acc.timeouts / acc.latencies.length) * 10000) / 10000,
    };
  }
  const mcpTimeoutRate = mcpEvents.length === 0 ? null : round1((mcpTimeouts / mcpEvents.length) * 10000) / 10000;
  // T3360: the breach basis. Every directly-recorded recall_* call (all
  // tools, every source) judges when the hook lane is off; the hook+MCP
  // union judges when it is on. mcpEvents above is the MCP-source slice for
  // the per-path view; the judged set takes the whole recorded array.
  const judgedMcp = (state.mcpRecall ?? []).filter((e) => e.ts >= from && e.ts <= nowMs);
  const hookOff = opts.hookPromptRecallOff ?? false;
  const judgedLatencies = hookOff
    ? judgedMcp.map((e) => e.latencyMs)
    : [...latencies, ...judgedMcp.map((e) => e.latencyMs)];
  const judgedTimeouts = hookOff
    ? judgedMcp.filter((e) => e.outcome === "timeout").length
    : byOutcome.timeout + judgedMcp.filter((e) => e.outcome === "timeout").length;
  const judgedTotal = hookOff ? judgedMcp.length : recall.length + judgedMcp.length;
  const judgedRecall: SloJudgedRecall = {
    basis: hookOff ? "mcp" : "union",
    samples: judgedTotal,
    timeoutRate: judgedTotal === 0 ? null : round1((judgedTimeouts / judgedTotal) * 10000) / 10000,
    p95Ms: p95(judgedLatencies),
  };
  const stageValues = new Map<string, number[]>();
  for (const s of state.stageSamples) {
    if (s.ts < from || s.ts > nowMs) continue;
    for (const [stage, ms] of Object.entries(s.timingsMs)) {
      let arr = stageValues.get(stage);
      if (!arr) {
        arr = [];
        stageValues.set(stage, arr);
      }
      arr.push(ms);
    }
  }
  const recallStages: Record<string, { samples: number; p50Ms: number | null; p95Ms: number | null }> = {};
  for (const [stage, values] of stageValues) {
    recallStages[stage] = { samples: values.length, p50Ms: p50(values), p95Ms: p95(values) };
  }
  // A gauge is only meaningful if it was sampled inside the window; a 7-day-
  // old ingest sample says nothing about "now" and must not mask a lag breach
  // (or invent one) for a window it never covered.
  const ingest = state.ingest && state.ingest.sampledAt >= from && state.ingest.sampledAt <= nowMs
    ? {
        sampledAt: new Date(state.ingest.sampledAt).toISOString(),
        lagMinutes: state.ingest.lagMinutes,
        classifyLagMinutes: state.ingest.classifyLagMinutes,
        lagging: state.ingest.lagging,
        timeouts1h: state.ingest.timeouts1h,
        summary: state.ingest.summary,
      }
    : null;
  const relevance = state.relevance
    && state.relevance.at >= from && state.relevance.at <= nowMs
    ? {
        value: state.relevance.value,
        pairs: state.relevance.pairs,
        threshold: state.relevance.threshold,
        model: state.relevance.model,
        at: new Date(state.relevance.at).toISOString(),
      }
    : null;
  return {
    outcomes: {
      total: recall.length,
      byOutcome,
      timeoutRate: recall.length === 0 ? null : round1((byOutcome.timeout / recall.length) * 10000) / 10000,
    },
    recallLatency: { samples: latencies.length, p95Ms: p95(latencies) },
    mcpRecall: {
      samples: mcpEvents.length,
      p50Ms: p50(mcpLatencies),
      p95Ms: p95(mcpLatencies),
      timeoutRate: mcpTimeoutRate,
      byTool: mcpToolActual,
    },
    judgedRecall,
    stalls: {
      count: stalls.length,
      maxMs: stalls.length === 0 ? null : Math.max(...stalls.map((e) => e.ms)),
    },
    recallStages,
    ingest,
    relevancePrecision: relevance,
  };
}

/** Names of the targets the actuals violate. A null/absent measurement is
 *  never a breach — absence is reported by the null in `actual`. Note there is
 *  no relevance target: the nightly judge is a metric, not a gate (T1782). */
export function sloBreaches(
  actual: SloActual,
  targets: typeof SLO_TARGETS = SLO_TARGETS,
): SloTargetName[] {
  const breaches: SloTargetName[] = [];
  // T3360: timeoutRate/recallP95Ms judge the judged recall set (MCP pull
  // path when the hook lane is off, hook+MCP union when on) — never the
  // hook lane alone. The hook sections stay reported separately above.
  const rate = actual.judgedRecall.timeoutRate;
  if (rate !== null && rate > targets.timeoutRate) breaches.push("timeoutRate");
  const p = actual.judgedRecall.p95Ms;
  if (p !== null && p > targets.recallP95Ms) breaches.push("recallP95Ms");
  const stall = actual.stalls.maxMs;
  if (stall !== null && stall > targets.maxStallMs) breaches.push("maxStallMs");
  const lag = actual.ingest?.lagMinutes ?? null;
  if (lag !== null && lag > targets.lagMinutes) breaches.push("lagMinutes");
  return breaches;
}

export interface SloResponse {
  readonly window: SloWindow;
  readonly targets: typeof SLO_TARGETS;
  readonly actual: SloActual;
  readonly breaches: readonly SloTargetName[];
}

export function buildSloResponse(
  state: SloState,
  window: SloWindow,
  nowMs: number,
  targets: typeof SLO_TARGETS = SLO_TARGETS,
  opts: SloComputeOptions = {},
): SloResponse {
  const actual = computeSloActual(state, window, nowMs, opts);
  return { window, targets, actual, breaches: sloBreaches(actual, targets) };
}

/**
 * Reduce an /api/health/ingest report to the minute gauges the SLO reads.
 * lagMinutes is the wait past eligibility (eligibility = last write + idle
 * window), not the age since last write — the idle gate is expected
 * quiescence, so the idle floor must not read as a breach. Persisted samples
 * keep the same shape; values sampled before the T3331 follow-up are
 * mtime-based and read ~idleMinutes higher than post-change ones.
 */
export function computeIngestSample(report: IngestLagReport, nowMs: number): SloIngestSample {
  let oldestEligible: number | null = null;
  for (const lag of Object.values(report.adapters)) {
    if (lag.oldest_eligible_at === null) continue;
    const ms = Date.parse(lag.oldest_eligible_at);
    if (Number.isFinite(ms) && (oldestEligible === null || ms < oldestEligible)) oldestEligible = ms;
  }
  const progressAt = report.last_progress_at !== null ? Date.parse(report.last_progress_at)
    : report.last_success_at !== null ? Date.parse(report.last_success_at)
    : null;
  return {
    sampledAt: nowMs,
    lagMinutes: oldestEligible === null ? null : round1((nowMs - oldestEligible) / 60_000),
    classifyLagMinutes: progressAt === null || !Number.isFinite(progressAt)
      ? null
      : round1((nowMs - progressAt) / 60_000),
    lagging: report.lagging,
    timeouts1h: report.timeouts_1h,
    summary: report.summary,
  };
}

// ── persistence (epoch in memory, ISO in the file) ───────────────────

interface PersistedEvent { ts: string; outcome?: string; latencyMs?: number; ms?: number; jobs?: unknown }
/** Byte offset into hook-log.jsonl plus the file identity it belongs to
 *  (T1769). `dev`/`ino` bind the offset to one file: a new inode means the
 *  log rotated and the offset restarts at zero; `size < offset` on the same
 *  file means truncation and likewise restarts. Absent in files written
 *  before T1769; read back as "no cursor" and handled by the legacy
 *  one-shot dedupe in pollHookLog. */
export interface HookCursor {
  readonly dev: number;
  readonly ino: number;
  readonly offset: number;
}
interface PersistedState {
  schemaVersion: 1;
  savedAt: string;
  hookCursor?: HookCursor | null;
  recall: PersistedEvent[];
  stalls: PersistedEvent[];
  /** Absent in files written before T1770; read back as empty. Additive, so
   *  schemaVersion stays 1. */
  stageSamples?: { ts: string; timingsMs: Record<string, number> }[];
  ingest: {
    sampledAt: string;
    lagMinutes: number | null;
    classifyLagMinutes: number | null;
    lagging: boolean;
    timeouts1h: number;
    summary: string;
  } | null;
  /** Absent in files written before T1782; read back as null. Additive, so
   *  schemaVersion stays 1 and an upgrade never discards live counters. */
  relevance?: {
    at: string;
    value: number;
    pairs: number;
    threshold: number;
    model: string;
    phrasing: string;
  } | null;
  /** Absent in files written before T3332; read back as empty. Additive, so
   *  schemaVersion stays 1 and an upgrade never discards live counters. */
  mcpRecall?: {
    ts: string;
    tool: string;
    source?: string;
    outcome?: string;
    latencyMs?: number;
    reason?: string;
  }[];
}

function serialize(state: SloState, hookCursor: HookCursor | null): string {
  const out: PersistedState = {
    schemaVersion: 1,
    savedAt: new Date(state.savedAt).toISOString(),
    ...(hookCursor ? { hookCursor } : {}),
    recall: state.recall.map((e) => ({
      ts: new Date(e.ts).toISOString(),
      outcome: e.outcome,
      ...(e.latencyMs !== undefined ? { latencyMs: e.latencyMs } : {}),
    })),
    stalls: state.stalls.map((e) => ({
      ts: new Date(e.ts).toISOString(),
      ms: e.ms,
      ...(e.jobs ? { jobs: [...e.jobs] } : {}),
    })),
    stageSamples: state.stageSamples.map((e) => ({
      ts: new Date(e.ts).toISOString(),
      timingsMs: { ...e.timingsMs },
    })),
    ingest: state.ingest && {
      sampledAt: new Date(state.ingest.sampledAt).toISOString(),
      lagMinutes: state.ingest.lagMinutes,
      classifyLagMinutes: state.ingest.classifyLagMinutes,
      lagging: state.ingest.lagging,
      timeouts1h: state.ingest.timeouts1h,
      summary: state.ingest.summary,
    },
    relevance: state.relevance && {
      at: new Date(state.relevance.at).toISOString(),
      value: state.relevance.value,
      pairs: state.relevance.pairs,
      threshold: state.relevance.threshold,
      model: state.relevance.model,
      phrasing: state.relevance.phrasing,
    },
    mcpRecall: (state.mcpRecall ?? []).map((e) => ({
      ts: new Date(e.ts).toISOString(),
      tool: e.tool,
      source: e.source,
      outcome: e.outcome,
      latencyMs: e.latencyMs,
      ...(e.reason !== undefined ? { reason: e.reason } : {}),
    })),
  };
  return JSON.stringify(out);
}

function isValidHookCursor(v: unknown): v is HookCursor {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Partial<HookCursor>;
  return Number.isInteger(c.dev) && (c.dev as number) >= 0
    && Number.isInteger(c.ino) && (c.ino as number) >= 0
    && Number.isInteger(c.offset) && (c.offset as number) >= 0;
}

function deserialize(raw: string): { state: SloState; hookCursor: HookCursor | null } | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;
  const p = obj as Partial<PersistedState>;
  if (p.schemaVersion !== 1 || !Array.isArray(p.recall) || !Array.isArray(p.stalls)) return null;
  const recall: SloRecallEvent[] = [];
  for (const e of p.recall) {
    const ts = Date.parse(e?.ts ?? "");
    if (!Number.isFinite(ts) || !isRecallOutcome(e.outcome)) continue;
    recall.push({
      ts,
      outcome: e.outcome,
      ...(typeof e.latencyMs === "number" && Number.isFinite(e.latencyMs) ? { latencyMs: e.latencyMs } : {}),
    });
  }
  const stalls: SloStallEvent[] = [];
  for (const e of p.stalls) {
    const ts = Date.parse(e?.ts ?? "");
    if (!Number.isFinite(ts) || typeof e.ms !== "number" || !Number.isFinite(e.ms)) continue;
    const jobs = Array.isArray(e.jobs) && e.jobs.every((j) => typeof j === "string")
      ? (e.jobs as string[]).slice(0, 8)
      : undefined;
    stalls.push({ ts, ms: e.ms, ...(jobs && jobs.length > 0 ? { jobs } : {}) });
  }
  const stageSamples: SloStageSample[] = [];
  for (const e of p.stageSamples ?? []) {
    const ts = Date.parse(e?.ts ?? "");
    if (!Number.isFinite(ts) || typeof e.timingsMs !== "object" || e.timingsMs === null) continue;
    const timingsMs: Record<string, number> = {};
    for (const [stage, ms] of Object.entries(e.timingsMs)) {
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) timingsMs[stage] = ms;
    }
    if (Object.keys(timingsMs).length > 0) stageSamples.push({ ts, timingsMs });
  }
  let ingest: SloIngestSample | null = null;
  if (p.ingest && typeof p.ingest === "object" && Number.isFinite(Date.parse(p.ingest.sampledAt))) {
    ingest = {
      sampledAt: Date.parse(p.ingest.sampledAt),
      lagMinutes: typeof p.ingest.lagMinutes === "number" ? p.ingest.lagMinutes : null,
      classifyLagMinutes: typeof p.ingest.classifyLagMinutes === "number" ? p.ingest.classifyLagMinutes : null,
      lagging: p.ingest.lagging === true,
      timeouts1h: typeof p.ingest.timeouts1h === "number" ? p.ingest.timeouts1h : 0,
      summary: typeof p.ingest.summary === "string" ? p.ingest.summary : "",
    };
  }
  const savedAt = typeof p.savedAt === "string" ? Date.parse(p.savedAt) : Number.NaN;
  let relevance: SloRelevanceSample | null = null;
  if (p.relevance && typeof p.relevance === "object") {
    const at = Date.parse(p.relevance.at);
    const { value, pairs, threshold } = p.relevance;
    if (
      Number.isFinite(at)
      && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
      && typeof pairs === "number" && Number.isInteger(pairs) && pairs > 0
      && typeof threshold === "number" && Number.isFinite(threshold)
      && typeof p.relevance.model === "string" && typeof p.relevance.phrasing === "string"
    ) {
      relevance = { at, value, pairs, threshold, model: p.relevance.model, phrasing: p.relevance.phrasing };
    }
  }
  const mcpRecall: SloMcpRecallEvent[] = [];
  for (const e of p.mcpRecall ?? []) {
    const ts = Date.parse(e?.ts ?? "");
    if (!Number.isFinite(ts)) continue;
    if (typeof e.tool !== "string" || e.tool.length === 0) continue;
    if (!isMcpRecallOutcome(e.outcome)) continue;
    if (typeof e.latencyMs !== "number" || !Number.isFinite(e.latencyMs) || e.latencyMs < 0) continue;
    mcpRecall.push({
      ts,
      tool: e.tool,
      source: isMcpRecallSource(e.source) ? e.source : "mcp",
      outcome: e.outcome,
      latencyMs: e.latencyMs,
      ...(typeof e.reason === "string" && e.reason.length > 0 ? { reason: e.reason.slice(0, 200) } : {}),
    });
  }
  return {
    state: {
      savedAt: Number.isFinite(savedAt) ? savedAt : 0,
      recall,
      mcpRecall,
      stalls,
      stageSamples,
      ingest,
      relevance,
    },
    hookCursor: isValidHookCursor(p.hookCursor) ? { dev: p.hookCursor.dev, ino: p.hookCursor.ino, offset: p.hookCursor.offset } : null,
  };
}

// ── hook-log tail reader ─────────────────────────────────────────────

/** Parse one hook-log JSONL line into a recall event, or null to ignore it.
 *  The records that carry `recallOutcome` are exactly the kind-less recall
 *  fires (prompt-recall, session-start); kind-carrying lines (stop,
 *  session-end, pre-compact) and malformed lines are skipped. */
export function parseHookRecord(line: string): SloRecallEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object" || obj["kind"] !== undefined) return null;
  if (!isRecallOutcome(obj["recallOutcome"])) return null;
  const ts = typeof obj["ts"] === "string" ? Date.parse(obj["ts"]) : Number.NaN;
  if (!Number.isFinite(ts)) return null;
  const latency = obj["latencyMs"];
  return {
    ts,
    outcome: obj["recallOutcome"],
    ...(typeof latency === "number" && Number.isFinite(latency) && latency >= 0 ? { latencyMs: latency } : {}),
  };
}

/** Parse one query_log JSONL line into a stage-timing sample, or null to
 *  ignore it. Only hook-lane recalls feed the SLO stage stats (T1770): the
 *  hook deadline is the latency budget under investigation, and non-hook
 *  callers have different (and unbounded) expectations. A line must carry
 *  `source === "hook"`, a parseable `ts`, and a `timings_ms` object with at
 *  least one finite non-negative stage. */
export function parseQueryLogRecord(line: string): SloStageSample | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object") return null;
  if (obj["source"] !== "hook") return null;
  const ts = typeof obj["ts"] === "string" ? Date.parse(obj["ts"]) : Number.NaN;
  if (!Number.isFinite(ts)) return null;
  const raw = obj["timings_ms"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const timingsMs: Record<string, number> = {};
  for (const [stage, ms] of Object.entries(raw)) {
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) timingsMs[stage] = ms;
  }
  return Object.keys(timingsMs).length > 0 ? { ts, timingsMs } : null;
}

// ── store ─────────────────────────────────────────────────────────────

export interface IngestLagSampler {
  get(): Promise<IngestLagReport>;
}

export interface SloMetricsDeps {
  readonly now?: () => number;
  /** hook-log.jsonl to tail. Defaults to the same resolution the readers use
   *  ($NLM_HOOK_LOG for the default team, tenant path otherwise). */
  readonly hookLogPath?: string;
  /** query_log.jsonl to tail for per-stage recall timings (T1770). Defaults
   *  to the readers' resolution ($NLM_QUERY_LOG / tenant path). */
  readonly queryLogPath?: string;
  /** State file. Default $NLM_SLO_STATE or <state root>/slo-metrics.json. */
  readonly statePath?: string;
  /** Loop-monitor sink/threshold for the `[loop] sync slo-metrics:<phase>` lines. */
  readonly timing?: SyncSliceTimingOptions;
}

/** Shared SLO surface (T3332): the daemon hands the same store to the MCP
 *  layer (writer) and the HTTP layer (reader + writer). Capabilities are
 *  independently optional so the stdio transport (no store) and fixture fakes
 *  keep compiling, and so one deps object serves both layers in tests. */
export interface SloSink {
  readonly snapshot?: () => SloState;
  readonly recordRecall?: SloMetricsStore["recordRecall"];
}

export interface SloMetricsStore {
  /** Load the persisted file (missing/corrupt starts empty). Idempotent. */
  load(): void;
  /** Tail the hook log from the last consumed byte offset; returns the number
   *  of new outcome records consumed. Never throws. */
  pollHookLog(): number;
  /** Tail query_log.jsonl from the last consumed byte offset for hook-sourced
   *  per-stage timings (T1770); returns the number of new samples consumed.
   *  Never throws. */
  pollQueryLog(): number;
  /** One observed event-loop stall in ms (from the lag monitor observer). */
  recordStall(ms: number, ts?: number, jobs?: readonly string[]): void;
  /** Stash the latest /api/health/ingest report as minute gauges. */
  recordIngestReport(report: IngestLagReport): void;
  /** Stash one nightly relevance sample (T1782). Whole-night only — the
   *  judge records on success and leaves the previous sample standing when it
   *  fails. Reported as `actual.relevancePrecision`, never compared to a
   *  target. */
  recordRelevance(sample: SloRelevanceSample): void;
  /** One directly-observed recall call (T3332: MCP recall_* tools, HTTP recall
   *  routes), labelled by tool + source. Reported under `actual.mcpRecall`
   *  for source "mcp"; hook stats stay in the hook-log tail. Never throws. */
  recordRecall(
    tool: string,
    outcome: McpRecallOutcome,
    latencyMs: number,
    opts?: { readonly source?: McpRecallSource; readonly reason?: string; readonly ts?: number },
  ): void;
  snapshot(): SloState;
  /** Atomic write of the pruned state. Best-effort, never throws. */
  persist(): void;
  /** poll + optional ingest sample + persist — what the daemon's timer calls. */
  refresh(ingestLag?: IngestLagSampler): Promise<void>;
}

/** Most query_log bytes one poll reads (T1770: keep every poll's synchronous slice small). */
export const QUERY_LOG_MAX_READ_BYTES = 2 * 1024 * 1024;

/** Most hook-log.jsonl bytes one poll reads (T3361: same bound as the query_log
 *  tail — the slo-metrics job takes the hit otherwise). The remainder is
 *  picked up on the next refresh; the legacy one-shot reconciliation still
 *  sees the whole file on its single pass. */
export const HOOK_LOG_MAX_READ_BYTES = 2 * 1024 * 1024;

export function createSloMetricsStore(deps: SloMetricsDeps = {}): SloMetricsStore {
  const now = deps.now ?? Date.now;
  const logPath = () => deps.hookLogPath ?? hookLogPath(DEFAULT_TEAM_ID);
  const qLogPath = () => deps.queryLogPath ?? queryLogPath(DEFAULT_TEAM_ID);
  const statePath = () =>
    deps.statePath ?? process.env["NLM_SLO_STATE"] ?? tenantStatePath(DEFAULT_TEAM_ID, "slo-metrics.json");
  const timing = deps.timing;

  let state: SloState = { ...EMPTY_STATE };
  let hookCursor: HookCursor | null = null;
  // One-shot exact-tuple normalization armed by load() when the persisted
  // file carries no valid cursor (pre-T1769 state, which reread the log from
  // byte zero on every restart and stored each reread). load() collapses the
  // restored tuples to one per key immediately, so an empty/removed log (or
  // only a partial trailing line) can never persist a cursor over
  // still-duplicated state; the first poll that sees complete lines then
  // replaces restored copies of tuples present in the raw reread with the
  // true raw lines (canonical raw occurrence counts, so two genuinely
  // identical raw lines stay two). Cleared after that first poll; a poll
  // held back on a partial trailing line keeps it armed.
  let legacyNormalize = false;
  // null until the first poll: query_log.jsonl is tens of MB, and reading it
  // whole on daemon start is a multi-second synchronous stall. Stage samples
  // already persist in the state file, so the tail starts at the current end.
  let queryOffset: number | null = null;

  return {
    load(): void {
      try {
        const parsed = deserialize(readFileSyncSafe(statePath()));
        if (parsed) {
          state = pruneSloState(parsed.state, now());
          hookCursor = parsed.hookCursor;
          legacyNormalize = !hookCursor && state.recall.length > 0;
          // Collapse here as well: an empty/removed log (or only a partial
          // trailing line) may bind offset 0 or see no complete lines, which
          // would otherwise persist a cursor over still-duplicated state and
          // make a restart treat it as reconciled.
          if (legacyNormalize) state = { ...state, recall: collapseRecallToOnePerKey(state.recall) };
        }
      } catch {
        // missing/unreadable starts empty — telemetry must never break the daemon
      }
    },

    pollHookLog(): number {
      let fd: number;
      try {
        fd = openSync(logPath(), "r");
      } catch {
        return 0;
      }
      try {
        // fstat on the opened fd binds this read to one file identity: the
        // cursor only applies when dev/ino still match, otherwise the log
        // rotated and the read restarts at zero.
        const st = fstatSync(fd);
        const size = st.size;
        let start = 0;
        if (hookCursor && hookCursor.dev === st.dev && hookCursor.ino === st.ino) {
          start = hookCursor.offset;
          // Same file shrank: truncated, re-read from the start.
          if (size < start) start = 0;
        }
        if (size === start) {
          hookCursor = { dev: st.dev, ino: st.ino, offset: start };
          // No new bytes: bind the cursor and resolve any legacy one-shot
          // normalization so later distinct events are never skipped.
          legacyNormalize = false;
          return 0;
        }
        // Bounded per poll so a long gap never becomes one big synchronous
        // read; the rest is picked up on the next refresh. The pending
        // legacy reconciliation still reads whole so its first pass sees
        // every raw line exactly like the pre-bound tail did.
        const want = legacyNormalize ? size - start : Math.min(size - start, HOOK_LOG_MAX_READ_BYTES);
        const buf = Buffer.alloc(want);
        const read = readSync(fd, buf, 0, buf.length, start);
        // Byte-exact newline scan on the read portion, before decoding: the
        // offset advances by raw bytes through the last newline, so malformed
        // UTF-8 can never desync it via re-encoding. 0x0a never appears
        // inside a multi-byte UTF-8 sequence, so the split is byte-safe.
        const lastNl = read === 0 ? -1 : buf.lastIndexOf(0x0a, read - 1);
        const end = lastNl === -1 ? 0 : lastNl + 1;
        // A trailing line without a newline may be mid-append in another
        // process. The byte offset stays on it and the next poll re-reads it
        // once the writer completes the line — no carry buffer needed.
        const chunk = end === 0 ? "" : buf.toString("utf8", 0, end);
        hookCursor = { dev: st.dev, ino: st.ino, offset: start + end };
        return consumeLines(chunk);
      } catch {
        return 0;
      } finally {
        try {
          closeSync(fd!);
        } catch {
          // ignore close failures: the poll result stands on its own
        }
      }
    },

    pollQueryLog(): number {
      let size: number;
      try {
        size = statSync(qLogPath()).size;
      } catch {
        return 0;
      }
      if (queryOffset === null) {
        queryOffset = size;
        return 0;
      }
      if (size < queryOffset) {
        // truncated or rotated: re-read from the start
        queryOffset = 0;
      }
      if (size === queryOffset) return 0;
      let chunk: string;
      const fd = openSync(qLogPath(), "r");
      try {
        // Bounded per poll so a long gap never becomes one big synchronous read;
        // the rest is picked up on the next refresh.
        const buf = Buffer.alloc(Math.min(size - queryOffset, QUERY_LOG_MAX_READ_BYTES));
        const read = readSync(fd, buf, 0, buf.length, queryOffset);
        // Same byte-exact newline-anchored offset contract as pollHookLog.
        const lastNl = read === 0 ? -1 : buf.lastIndexOf(0x0a, read - 1);
        const end = lastNl === -1 ? 0 : lastNl + 1;
        chunk = end === 0 ? "" : buf.toString("utf8", 0, end);
        queryOffset += end;
      } finally {
        closeSync(fd);
      }
      return consumeStageLines(chunk);
    },

    recordStall(ms: number, ts?: number, jobs?: readonly string[]): void {
      if (!Number.isFinite(ms) || ms < 0) return;
      const clean = Array.isArray(jobs) ? jobs.filter((j): j is string => typeof j === "string").slice(0, 8) : undefined;
      state = {
        ...state,
        stalls: [...state.stalls, { ts: ts ?? now(), ms, ...(clean && clean.length > 0 ? { jobs: clean } : {}) }],
      };
    },

    recordIngestReport(report: IngestLagReport): void {
      state = { ...state, ingest: computeIngestSample(report, now()) };
    },

    recordRelevance(sample: SloRelevanceSample): void {
      if (!Number.isFinite(sample.at) || !Number.isFinite(sample.value)) return;
      state = { ...state, relevance: sample };
    },

    recordRecall(
      tool: string,
      outcome: McpRecallOutcome,
      latencyMs: number,
      opts?: { readonly source?: McpRecallSource; readonly reason?: string; readonly ts?: number },
    ): void {
      if (typeof tool !== "string" || tool.length === 0) return;
      if (!isMcpRecallOutcome(outcome)) return;
      if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
      const ts = opts?.ts ?? now();
      if (!Number.isFinite(ts)) return;
      const event: SloMcpRecallEvent = {
        ts,
        tool,
        source: opts?.source !== undefined && isMcpRecallSource(opts.source) ? opts.source : "mcp",
        outcome,
        latencyMs,
        ...(typeof opts?.reason === "string" && opts.reason.length > 0 ? { reason: opts.reason.slice(0, 200) } : {}),
      };
      state = { ...state, mcpRecall: [...(state.mcpRecall ?? []), event] };
    },

    snapshot(): SloState {
      return state;
    },

    persist(): void {
      const snapshot = pruneSloState({ ...state, savedAt: now() }, now());
      state = snapshot;
      const path = statePath();
      try {
        mkdirSync(dirname(path), { recursive: true });
        const tmp = join(dirname(path), `.slo-metrics.${process.pid}.tmp`);
        // While the one-shot legacy reconciliation is still pending (no
        // complete lines seen since load), persist no cursor: a restart must
        // re-arm normalization rather than trust a bound-but-unreconciled
        // offset.
        writeFileSync(tmp, serialize(snapshot, legacyNormalize ? null : hookCursor), "utf8");
        renameSync(tmp, path);
      } catch {
        // same contract as appendHookLog: telemetry writes never break callers
      }
    },

    async refresh(ingestLag?: IngestLagSampler): Promise<void> {
      // Each phase is synchronous file/JSON work on the slo-metrics job; wrap
      // them so a stall inside names the phase instead of the job alone.
      timeSyncSlice("slo-metrics", "poll-hook-log", () => this.pollHookLog(), timing ?? {});
      timeSyncSlice("slo-metrics", "poll-query-log", () => this.pollQueryLog(), timing ?? {});
      if (ingestLag) {
        try {
          this.recordIngestReport(await ingestLag.get());
        } catch {
          // stale sample stays; next tick retries
        }
      }
      timeSyncSlice("slo-metrics", "persist", () => this.persist(), timing ?? {});
    },
  };

  function recallEventKey(e: SloRecallEvent): string {
    return `${e.ts}|${e.outcome}|${e.latencyMs ?? ""}`;
  }

  function collapseRecallToOnePerKey(recall: readonly SloRecallEvent[]): SloRecallEvent[] {
    const seen = new Set<string>();
    const out: SloRecallEvent[] = [];
    for (const e of recall) {
      const k = recallEventKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
    return out;
  }

  function consumeLines(chunk: string): number {
    if (!chunk) return 0;
    const raw: SloRecallEvent[] = [];
    const horizon = now();
    for (const line of chunk.split("\n")) {
      const ev = parseHookRecord(line);
      if (!ev) continue;
      // Records older than the biggest window can never be counted.
      if (ev.ts < horizon - MAX_WINDOW_MS) continue;
      raw.push(ev);
    }
    if (!legacyNormalize) {
      if (raw.length > 0) state = { ...state, recall: [...state.recall, ...raw] };
      return raw.length;
    }
    // One-shot legacy normalization: tuples present in the raw reread take
    // the raw occurrence counts (the true lines, so two genuinely identical
    // raw lines stay two); restored tuples absent from the raw log collapse
    // to one per key (rotated-out history whose multiplicity is unknowable).
    // Valid-cursor polls never enter here, so identical tuples arriving
    // through the normal tail are all preserved. A poll held back on a
    // partial trailing line returns above, leaving this armed.
    legacyNormalize = false;
    const rawKeys = new Set<string>();
    for (const ev of raw) rawKeys.add(recallEventKey(ev));
    const kept = new Map<string, SloRecallEvent>();
    for (const e of state.recall) {
      const k = recallEventKey(e);
      if (rawKeys.has(k) || kept.has(k)) continue;
      kept.set(k, e);
    }
    state = { ...state, recall: [...kept.values(), ...raw] };
    return raw.length;
  }

  function consumeStageLines(chunk: string): number {
    if (!chunk) return 0;
    const fresh: SloStageSample[] = [];
    const horizon = now();
    for (const line of chunk.split("\n")) {
      const s = parseQueryLogRecord(line);
      if (!s) continue;
      // Samples older than the biggest window can never be counted.
      if (s.ts < horizon - MAX_WINDOW_MS) continue;
      fresh.push(s);
    }
    if (fresh.length > 0) {
      state = pruneSloState({ ...state, stageSamples: [...state.stageSamples, ...fresh] }, now());
    }
    return fresh.length;
  }
}

function readFileSyncSafe(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
