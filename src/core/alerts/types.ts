/**
 * Alert event shapes for NLM_ALERT_WEBHOOK daemon self-reporting.
 *
 * Field naming follows the CloudEvents 1.0 attribute set (specversion,
 * id, source, type, time, data) so a receiving webhook can decode the
 * envelope with an off-the-shelf CloudEvents SDK instead of a bespoke
 * NLM schema. `fireAlert` (see fire-alert.ts) builds the envelope; this
 * file only defines the event-specific `data` payload callers construct.
 */

export type AlertEventType =
  | "nlm.drift.version_behind"
  | "nlm.health.embedder_cold"
  | "nlm.health.ingest_lagging"
  | "nlm.job.stalled"
  | "nlm.wiki.projection_failed"
  | "nlm.wiki.coverage_drift"
  | "nlm.facts.embedding_drop"
  | "nlm.health.classifier_backlog"
  | "nlm.health.embedding_backlog";

/**
 * Generic across the transition-based event types: `current` is the
 * observed value, `latest` is the target/expected value, `since` is the
 * ISO timestamp the current state began holding. For version drift that's
 * the installed vs. npm-latest version; for embedder health it's the
 * degraded ("cold") vs. healthy ("ready") state label. The embedder
 * event extends this — see `EmbedderColdAlertEventData`.
 */
export interface AlertEventData {
  readonly current: string;
  readonly latest: string;
  readonly since: string;
}

/**
 * `nlm.job.stalled` payload — built by core/alerts/job-alert.ts from a
 * JobSupervisor event (core/jobs/job-supervisor.ts). Unlike the two
 * transition-based events above there's no debounce state: JobSupervisor
 * itself only emits "stalled"/"exhausted"/"spawn_failed" once per episode,
 * so every JobSupervisorEvent maps 1:1 to a fired alert.
 *
 * `restarts` is the restarts-without-progress counter AT the moment of
 * firing — for an "exhausted" event this is the number of respawns that
 * actually happened (it is always exactly the configured cap, e.g. 3), not
 * a count of restarts still to come, and not the cap plus the refused final
 * attempt. `message` spells this out in prose so a receiving Slack
 * relay/PagerDuty rule can't misread the number as restarts remaining.
 *
 * `restartsTotal` is the run's lifetime respawn count (never reset by
 * progress, unlike `restarts`) — see job-supervisor.ts's file-level doc.
 * It surfaces OOM-churn on a run that keeps making progress between
 * crashes, where `restarts` alone would read 0.
 *
 * `reason: "spawn_failed"` covers the case where `spawnChild` itself threw
 * synchronously (EMFILE/ENOMEM/bad binary) instead of the child ever
 * running — distinct from "exhausted" (ran, kept dying, used up its
 * restart budget) so an operator isn't left guessing why a job never
 * produced a single progress line.
 */
export interface JobAlertEventData {
  readonly job: string;
  readonly reason: "stalled" | "exhausted" | "spawn_failed";
  readonly processed: number;
  readonly total: number;
  readonly restarts: number;
  readonly restartsTotal: number;
  readonly lastAdvanceAt: string | null;
  readonly message: string;
}

/**
 * Wiki projection self-report. `drift` is qualifying-subjects minus
 * pages-on-disk after a run: positive means pages the corpus earned are
 * missing, negative means stale pages survived removal. Either direction
 * means the run did not fully apply, so both fire.
 */
export interface WikiAlertEventData {
  readonly reason: "projection_failed" | "coverage_drift";
  readonly qualifying: number;
  readonly onDisk: number;
  readonly drift: number;
  readonly message: string;
}

/** Fact vectors missing above the E1 threshold (T732). `share` is a fraction of active facts. */
export interface FactEmbedAlertEventData {
  readonly missing: number;
  readonly active: number;
  readonly share: number;
  readonly threshold: number;
  readonly pending: number;
  readonly message: string;
}

/**
 * `nlm.health.embedder_cold` payload. The first alert of a cold episode
 * carries only the inherited three fields; a re-alert (T1867 — the same
 * episode still down 6h after the last message) adds `repeat` and
 * `downMinutes` so a relay can escalate instead of replaying the same
 * sentence. Consumers that ignore unknown fields are unaffected.
 */
export interface EmbedderColdAlertEventData extends AlertEventData {
  readonly repeat?: true;
  /** Whole minutes down as of this event, measured from `since`. */
  readonly downMinutes?: number;
}

export type AlertEvent =
  | { readonly type: "nlm.drift.version_behind"; readonly data: AlertEventData }
  | { readonly type: "nlm.health.embedder_cold"; readonly data: EmbedderColdAlertEventData }
  | { readonly type: "nlm.health.ingest_lagging"; readonly data: AlertEventData }
  | { readonly type: "nlm.job.stalled"; readonly data: JobAlertEventData }
  | { readonly type: "nlm.wiki.projection_failed"; readonly data: WikiAlertEventData }
  | { readonly type: "nlm.wiki.coverage_drift"; readonly data: WikiAlertEventData }
  | { readonly type: "nlm.facts.embedding_drop"; readonly data: FactEmbedAlertEventData }
  | { readonly type: "nlm.health.classifier_backlog"; readonly data: AlertEventData }
  | { readonly type: "nlm.health.embedding_backlog"; readonly data: AlertEventData };

/**
 * Per-producer narrowings of `AlertEvent`. Each transition/builder module
 * only ever constructs one union member, but declaring its return type as
 * the full `AlertEvent` erases the discriminant for callers (including
 * tests) that don't re-narrow via a type guard — `event.type` checked
 * through `expect()` doesn't narrow `event.data`. Producers should return
 * these instead; `fireAlert` still accepts any of them since each is a
 * subtype of `AlertEvent`.
 */
export type DriftAlertEvent = Extract<AlertEvent, { type: "nlm.drift.version_behind" }>;
export type EmbedderAlertEvent = Extract<AlertEvent, { type: "nlm.health.embedder_cold" }>;
export type IngestLagAlertEvent = Extract<AlertEvent, { type: "nlm.health.ingest_lagging" }>;
export type JobAlertEvent = Extract<AlertEvent, { type: "nlm.job.stalled" }>;
export type ClassifierBacklogAlertEvent = Extract<AlertEvent, { type: "nlm.health.classifier_backlog" }>;
export type EmbeddingBacklogAlertEvent = Extract<AlertEvent, { type: "nlm.health.embedding_backlog" }>;
