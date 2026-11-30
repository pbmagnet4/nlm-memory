/**
 * Daemon-facing entry points: read persisted alert state, evaluate the
 * relevant transition, fire the webhook if the transition says so, and
 * persist the updated state. This is the only module the CLI wiring
 * (src/cli/nlm.ts) needs to import — it doesn't touch transition logic
 * or the webhook POST directly.
 */

import { getUpdateStatus, type UpdateCheckDeps } from "../update-check/check.js";
import { warmupSnapshot } from "../health/warmup-state.js";
import { readAlertState, writeAlertState, defaultAlertStatePath } from "./alert-state.js";
import { evaluateDriftTransition } from "./drift-transition.js";
import { evaluateEmbedderTransition } from "./embedder-transition.js";
import { evaluateIngestLagTransition } from "./ingest-lag-transition.js";
import {
  BACKLOG_AGE_ALERT_MINUTES,
  evaluateClassifierBacklogTransition,
  evaluateEmbeddingBacklogTransition,
  type BacklogAgeObservation,
} from "./backlog-age-transition.js";
import type { PendingBacklogAge } from "../facts/embed-missing.js";
import type { IngestLagReport } from "../health/ingest-lag.js";
import { fireAlert } from "./fire-alert.js";

export interface CheckDriftDeps {
  readonly currentVersion: string;
  readonly now?: () => Date;
  readonly fetchImpl?: typeof fetch;
  readonly statePath?: string;
  readonly updateCheckDeps?: Partial<UpdateCheckDeps>;
}

/** Refresh path: calls the real (cache-respecting) update check, then
 *  evaluates + fires the version-drift transition. Safe to call on a
 *  tight interval — getUpdateStatus's own 24h TTL means this is a cache
 *  read except once a day. */
export async function checkDriftAndAlert(deps: CheckDriftDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const statePath = deps.statePath ?? defaultAlertStatePath();
  const state = await readAlertState(statePath);

  const status = await getUpdateStatus({
    currentVersion: deps.currentVersion,
    now,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...deps.updateCheckDeps,
  });

  const result = evaluateDriftTransition(state.drift, status, now());
  if (result.fire && result.event) {
    await fireAlert(result.event, {
      now,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  }
  await writeAlertState(statePath, { ...state, drift: result.next });
}

export interface CheckEmbedderDeps {
  readonly now?: () => Date;
  readonly fetchImpl?: typeof fetch;
  readonly statePath?: string;
}

/** Polls the in-process warmup flag (see health/warmup-state.ts) and
 *  evaluates + fires the embedder-cold transition. */
export async function checkEmbedderAndAlert(deps: CheckEmbedderDeps = {}): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const statePath = deps.statePath ?? defaultAlertStatePath();
  const state = await readAlertState(statePath);

  const ready = warmupSnapshot().ready;
  const result = evaluateEmbedderTransition(state.embedderCold, ready, now());
  if (result.fire && result.event) {
    await fireAlert(result.event, {
      now,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  }
  await writeAlertState(statePath, { ...state, embedderCold: result.next });
}

/** Evaluates + fires the ingest-lag enter/recover transition from the monitor's report. */
export async function checkIngestLagAndAlert(
  getReport: () => Promise<IngestLagReport>,
  deps: CheckEmbedderDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const statePath = deps.statePath ?? defaultAlertStatePath();
  const state = await readAlertState(statePath);

  const report = await getReport();
  const result = evaluateIngestLagTransition(state.ingestLag, report.lagging, report.summary, now());
  if (result.event) {
    await fireAlert(result.event, {
      now,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  }
  await writeAlertState(statePath, { ...state, ingestLag: result.next });
}

export interface CheckBacklogAgeDeps {
  readonly now?: () => Date;
  readonly fetchImpl?: typeof fetch;
  readonly statePath?: string;
}

function formatBacklogAge(ageMinutes: number): string {
  if (ageMinutes < 60) return `${Math.floor(ageMinutes)}m`;
  const hours = Math.floor(ageMinutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** Classifier progress as the scheduler records it (in-process, rolling 1h). */
export interface ClassifierProgress {
  readonly startedAt: number;
  readonly lastProgressAt: number | null;
}

/** Live classification calls at the scheduler boundary (in-process). */
export interface ClassifierActive {
  readonly count: number;
  readonly oldestStartedAt: number | null;
}

/**
 * Classifier-backlog observation (T1769): the labeled proxy — pending
 * transcripts per the ingest report (scan-once.ts; parked failures excluded,
 * so a parked file cannot page) plus classifier progress recency —
 * supplemented by actual in-flight age from the scheduler boundary
 * (classify-inflight.ts). There is no durable classifier queue, so the proxy
 * half means "work is waiting while the classifier makes no progress" and
 * the active half means "a classification call itself has run past the
 * target". Either pages; both are named in the summary with no session ids,
 * paths, or text. The ingest report's own file-age/6h signal is reused
 * read-only and left untouched, and file mtime is never an input: a source
 * modified long ago but discovered recently must not page as classifier
 * slowness.
 *
 * Quiet means quiet: no pending and no active call is idle even with zero
 * progress. A fresh daemon that has never progressed is unknown until it
 * outlives the target — then the wait itself is the observation — unless a
 * live call already timestamps the wait. A failing sampler is unknown, not
 * idle: the throw propagates (runAlertChecks swallows it) and state is left
 * untouched. Zero new queries on the daemon loop (cached report +
 * in-process counters).
 */
function classifierObservation(
  report: IngestLagReport,
  progress: ClassifierProgress,
  active: ClassifierActive,
  nowMs: number,
): BacklogAgeObservation {
  let pending = 0;
  for (const lag of Object.values(report.adapters)) pending += lag.pending;
  if (pending === 0 && active.count === 0) return { status: "idle" };
  // Active without a timestamp cannot be judged — unknown, never idle.
  if (active.count > 0 && active.oldestStartedAt === null) return { status: "unknown" };
  const facets: Array<{ at: number; label: string }> = [];
  if (active.count > 0 && active.oldestStartedAt !== null) {
    facets.push({
      at: active.oldestStartedAt,
      label: `${active.count} classification${active.count === 1 ? "" : "s"} in-flight for ${formatBacklogAge((nowMs - active.oldestStartedAt) / 60_000)}`,
    });
  }
  if (pending > 0) {
    const last = progress.lastProgressAt;
    if (last !== null) {
      facets.push({
        at: last,
        label: `${pending} pending, no classifier progress for ${formatBacklogAge((nowMs - last) / 60_000)}`,
      });
    } else if (nowMs - progress.startedAt > BACKLOG_AGE_ALERT_MINUTES * 60_000) {
      facets.push({
        at: progress.startedAt,
        label: `${pending} pending, no classifier progress since boot ${formatBacklogAge((nowMs - progress.startedAt) / 60_000)} ago`,
      });
    }
  }
  if (facets.length === 0) return { status: "unknown" };
  facets.sort((a, b) => a.at - b.at);
  const oldest = facets[0]!;
  return {
    status: "waiting",
    oldestAt: new Date(oldest.at).toISOString(),
    summary: facets.map((f) => f.label).join("; "),
  };
}

export async function checkClassifierBacklogAndAlert(
  getReport: () => Promise<IngestLagReport>,
  getProgress: () => ClassifierProgress | Promise<ClassifierProgress>,
  getActive: () => ClassifierActive | Promise<ClassifierActive>,
  deps: CheckBacklogAgeDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const statePath = deps.statePath ?? defaultAlertStatePath();
  const state = await readAlertState(statePath);

  const report = await getReport();
  const progress = await getProgress();
  const active = await getActive();
  const observation = classifierObservation(report, progress, active, now().getTime());
  const result = evaluateClassifierBacklogTransition(state.classifierBacklog, observation, now());
  if (result.event) {
    await fireAlert(result.event, {
      now,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  }
  await writeAlertState(statePath, { ...state, classifierBacklog: result.next });
}

/**
 * Embedding-backlog observation (T1769): the oldest pending entry across the
 * fact and chunk retry queues (durable first-enqueue times — see
 * oldestFactEmbedPending / oldestChunkEmbedPending). Combined because both
 * lanes share the embedder: one page for "embeddings are stuck", with the
 * summary naming the lane. Samplers touch only the small pending tables —
 * bounded by the failure count, never by the corpus. A throw is unknown and
 * leaves state untouched.
 *
 * Mixed known + NULL ages: a young known entry never proves the backlog
 * healthy while unknown-age rows remain, and no recovery goes out while they
 * do — but any known entry past the target still pages, with the unknown
 * count named in the summary.
 */
function embeddingObservation(
  facts: PendingBacklogAge,
  chunks: PendingBacklogAge,
  nowMs: number,
): BacklogAgeObservation {
  if (facts.pending === 0 && chunks.pending === 0) return { status: "idle" };
  const candidates: Array<{ at: string; lane: string }> = [];
  if (facts.oldestAt !== null) candidates.push({ at: facts.oldestAt, lane: "facts" });
  if (chunks.oldestAt !== null) candidates.push({ at: chunks.oldestAt, lane: "chunks" });
  const unknownAge =
    (facts.pending > 0 && facts.oldestAt === null ? facts.pending : 0) +
    (chunks.pending > 0 && chunks.oldestAt === null ? chunks.pending : 0);
  candidates.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const overAge = candidates.filter((c) => nowMs - Date.parse(c.at) > BACKLOG_AGE_ALERT_MINUTES * 60_000);
  if (overAge.length > 0) {
    const oldest = overAge[0]!;
    const parts: string[] = [];
    if (facts.pending > 0) parts.push(`${facts.pending} facts`);
    if (chunks.pending > 0) parts.push(`${chunks.pending} chunks`);
    const unknownNote = unknownAge > 0 ? ` (+${unknownAge} unknown-age)` : "";
    return {
      status: "waiting",
      oldestAt: oldest.at,
      summary: `${parts.join(", ")} pending${unknownNote}, oldest ${oldest.lane} ${formatBacklogAge((nowMs - Date.parse(oldest.at)) / 60_000)}`,
    };
  }
  // No known over-age: young knowns alone wait out the clock, but any
  // unknown-age rows keep the verdict unknown — never healthy, never recovered.
  if (unknownAge > 0 || candidates.length > 0) {
    if (unknownAge > 0) return { status: "unknown" };
    const oldest = candidates[0]!;
    const parts: string[] = [];
    if (facts.pending > 0) parts.push(`${facts.pending} facts`);
    if (chunks.pending > 0) parts.push(`${chunks.pending} chunks`);
    return {
      status: "waiting",
      oldestAt: oldest.at,
      summary: `${parts.join(", ")} pending, oldest ${oldest.lane} ${formatBacklogAge((nowMs - Date.parse(oldest.at)) / 60_000)}`,
    };
  }
  return { status: "unknown" };
}

export async function checkEmbeddingBacklogAndAlert(
  getFactBacklog: () => PendingBacklogAge | Promise<PendingBacklogAge>,
  getChunkBacklog: () => PendingBacklogAge | Promise<PendingBacklogAge>,
  deps: CheckBacklogAgeDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const statePath = deps.statePath ?? defaultAlertStatePath();
  const state = await readAlertState(statePath);

  const [facts, chunks] = await Promise.all([getFactBacklog(), getChunkBacklog()]);
  const observation = embeddingObservation(facts, chunks, now().getTime());
  const result = evaluateEmbeddingBacklogTransition(state.embeddingBacklog, observation, now());
  if (result.event) {
    await fireAlert(result.event, {
      now,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  }
  await writeAlertState(statePath, { ...state, embeddingBacklog: result.next });
}

/** Runs the checks one after another: each read-modify-writes alert-state.json,
 *  so overlapping checks would overwrite each other's state. A failed check
 *  never blocks the daemon or the checks after it. */
export async function runAlertChecks(checks: ReadonlyArray<() => Promise<void>>): Promise<void> {
  for (const check of checks) {
    await check().catch(() => {});
  }
}
