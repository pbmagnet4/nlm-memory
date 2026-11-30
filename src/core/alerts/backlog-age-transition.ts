/**
 * Backlog-age alert transitions (T1769) — classifier and embedding backlogs
 * older than 15 minutes.
 *
 * Two backlogs, one shape. Each instance fires once when its oldest item
 * stays past the age target for two consecutive checks (a single old reading
 * is a blip, e.g. a sweep that just started) and once more when it drains.
 *
 * Sources (see check-and-alert.ts for the callers):
 *   • Classifier backlog: PROXY over the shared ingest backlog, labeled as
 *     such — pending transcripts per the ingest report (scan-once.ts
 *     semantics) combined with classifier progress recency
 *     (core/health/classify-outcomes.ts). It does not measure a separate
 *     classifier queue: there is no durable classifier queue, only discovered
 *     files awaiting the scheduler and the in-process progress counters. The
 *     alert means "work is waiting while the classifier makes no progress",
 *     which is the classifier-phase facet of the shared backlog. The file
 *     mtime is never used here: a source modified long ago but discovered
 *     recently would read old without the classifier ever having been slow.
 *   • Embedding backlog: MIN(created_at) over the *pending* tables
 *     (`fact_embed_pending` / `chunk_embed_pending`) — the durable entry
 *     time of the first failed embed, which reads as queue wait because
 *     vectors are attempted inline at ingest. Deliberately NOT
 *     `facts.created_at` (source session/transcript time, often historical)
 *     and never `next_attempt_at` (retry scheduling, not entry time).
 *     Partial scope: recorded failures only — unrecorded drops have no
 *     enqueue timestamp (the repair sweeps still fix them; only the age is
 *     unknown), and pre-migration chunk rows carry NULL (unknown, not idle).
 *
 * Target: 15 minutes, the same value as SLO_TARGETS.lagMinutes — the SLO
 * reports the breach, these transitions page on it. The existing 6h
 * ingest-lag threshold (NLM_INGEST_LAG_ALERT_HOURS) and its transition are
 * untouched.
 *
 * Idle vs unknown: `idle` (resolved, nothing waiting) resets the streak and
 * recovers an armed alert. `unknown` (store unreachable, or waiting work with
 * no timestamp) leaves state untouched — unknown never clears an armed alert
 * and never starts a streak.
 *
 * Pure and clock-injected; see check-and-alert.ts for the callers.
 */

import type {
  ClassifierBacklogAlertEvent,
  EmbeddingBacklogAlertEvent,
} from "./types.js";

export interface BacklogAgeAlertState {
  /** Consecutive over-age checks seen so far (resets to 0 once drained). */
  readonly overAgeStreak: number;
  /** ISO timestamp of the first over-age check in the current episode, or null. */
  readonly since: string | null;
  /** True once the entry alert has gone out, so recovery knows to announce itself. */
  readonly alerted: boolean;
}

export const DEFAULT_BACKLOG_AGE_ALERT_STATE: BacklogAgeAlertState = {
  overAgeStreak: 0,
  since: null,
  alerted: false,
};

/** Same value as SLO_TARGETS.lagMinutes: the SLO reports the breach, this pages on it. */
export const BACKLOG_AGE_ALERT_MINUTES = 15;

const SUSTAIN_CHECK_COUNT = 2;
const CAUGHT_UP = "caught up";
const TARGET_LABEL = "backlog under 15m";

export type BacklogAgeAlertEvent = ClassifierBacklogAlertEvent | EmbeddingBacklogAlertEvent;

export interface BacklogAgeTransitionResult {
  readonly event: BacklogAgeAlertEvent | null;
  readonly next: BacklogAgeAlertState;
}

/**
 * What the caller resolved this check: nothing waiting (idle), a wait with a
 * known oldest-entry time (waiting), or a wait/store it cannot timestamp
 * (unknown). Unknown is distinct from idle on purpose — see the module docs.
 */
export type BacklogAgeObservation =
  | { readonly status: "idle" }
  | { readonly status: "unknown" }
  | { readonly status: "waiting"; readonly oldestAt: string; readonly summary: string };

function evaluate(
  state: BacklogAgeAlertState,
  observation: BacklogAgeObservation,
  now: Date,
  eventType: BacklogAgeAlertEvent["type"],
): BacklogAgeTransitionResult {
  if (observation.status === "unknown") {
    // Unknown, not idle — leave state untouched so an armed alert stays
    // armed and a streak neither grows nor resets.
    return { event: null, next: state };
  }
  const oldestAt = observation.status === "idle" ? null : observation.oldestAt;
  const summary = observation.status === "idle" ? CAUGHT_UP : observation.summary;
  if (oldestAt === null) {
    if (!state.alerted) return { event: null, next: DEFAULT_BACKLOG_AGE_ALERT_STATE };
    return {
      event: { type: eventType, data: { current: CAUGHT_UP, latest: TARGET_LABEL, since: state.since ?? now.toISOString() } },
      next: DEFAULT_BACKLOG_AGE_ALERT_STATE,
    };
  }
  const oldestMs = Date.parse(oldestAt);
  if (!Number.isFinite(oldestMs)) {
    return { event: null, next: state };
  }
  const ageMinutes = (now.getTime() - oldestMs) / 60_000;
  if (ageMinutes <= BACKLOG_AGE_ALERT_MINUTES) {
    if (!state.alerted) return { event: null, next: DEFAULT_BACKLOG_AGE_ALERT_STATE };
    return {
      event: { type: eventType, data: { current: CAUGHT_UP, latest: TARGET_LABEL, since: state.since ?? now.toISOString() } },
      next: DEFAULT_BACKLOG_AGE_ALERT_STATE,
    };
  }

  const overAgeStreak = state.overAgeStreak + 1;
  const since = state.since ?? now.toISOString();
  if (overAgeStreak === SUSTAIN_CHECK_COUNT) {
    return {
      event: { type: eventType, data: { current: summary, latest: TARGET_LABEL, since } },
      next: { overAgeStreak, since, alerted: true },
    };
  }
  return { event: null, next: { overAgeStreak, since, alerted: state.alerted } };
}

export function evaluateClassifierBacklogTransition(
  state: BacklogAgeAlertState,
  observation: BacklogAgeObservation,
  now: Date,
): BacklogAgeTransitionResult {
  return evaluate(state, observation, now, "nlm.health.classifier_backlog");
}

export function evaluateEmbeddingBacklogTransition(
  state: BacklogAgeAlertState,
  observation: BacklogAgeObservation,
  now: Date,
): BacklogAgeTransitionResult {
  return evaluate(state, observation, now, "nlm.health.embedding_backlog");
}
