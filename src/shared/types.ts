import type { PropertyAttribution } from "@core/properties/model.js";
/**
 * Shared domain types crossed by core, http, mcp, and ui layers.
 * No runtime behavior here — types only.
 */

/**
 * Session status as exposed to UI / recall consumers.
 *
 * Persisted values in `sessions.status` CHECK: 'active' | 'closed' |
 * 'superseded' | 'replaced'. `idle` is a derived state computed from
 * transcript mtime, returned by the storage layer alongside the persisted
 * value. `superseded`/`replaced` always win over mtime-derived state.
 *
 * `superseded` = operator-asserted epistemic overturn (markSuperseded).
 * `replaced` = mechanical re-ingest of a grown transcript (supersede-on-resume);
 * the predecessor is a strict subset of the successor. See
 * docs/plans/2026-06-10-supersedence-split.md.
 */
export type SessionStatus = "active" | "idle" | "closed" | "superseded" | "replaced";

export interface Session {
  readonly id: string;
  readonly runtime: string;
  readonly runtimeSessionId: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly durationMin: number | null;
  readonly label: string;
  readonly summary: string;
  readonly status: SessionStatus;
  readonly transcriptKind: string;
  readonly transcriptPath: string | null;
  readonly body: string;
  readonly bodyVersion?: string | null;
  readonly entities: ReadonlyArray<string>;
  readonly decisions: ReadonlyArray<string>;
  readonly open: ReadonlyArray<string>;
  /** IDs of sessions this session supersedes (newer → older). Populated by getById; absent on bulk reads. */
  readonly supersedes?: ReadonlyArray<string>;
  /** ID of the session that superseded this one, if any. Populated by getById; absent on bulk reads. */
  readonly supersededBy?: string | null;
  /** Live binding to a workstream, if any. Populated by projections that select it (e.g. listByDateRange); absent elsewhere. */
  readonly workstreamId?: string | null;
  /** Classifier that produced this session's classification. NULL = classified before provenance tracking. */
  readonly classifierProvider?: string | null;
  readonly classifierModel?: string | null;
  readonly classifierConfidence?: number | null;
  /**
   * Subagent persona slug for claude-code subagent sessions (e.g. "code-reviewer"),
   * "orchestrator" for top-level claude-code sessions, or the runtime name for
   * every other adapter. NULL when not derivable. Populated by getById; absent
   * on bulk reads. See docs/superpowers/plans/2026-07-21-352-phase2-tierb.md.
   */
  readonly agentPersona?: string | null;
  /**
   * RUNTIME parent session id (join key against `sessions.runtime_session_id`,
   * not the internal `sessions.id`) for claude-code subagent sessions; NULL
   * for top-level or non-claude-code sessions. Populated by getById; absent
   * on bulk reads.
   */
  readonly parentSessionId?: string | null;
  /**
   * Majority model across assistant messages in the transcript (claude-code
   * jsonl only, v1). NULL when not derivable (missing/unreadable transcript,
   * non-claude-code kind). Populated by getById; absent on bulk reads. See
   * docs/superpowers/plans/2026-07-21-352-phase2-tierb.md.
   */
  readonly primaryModel?: string | null;
  /** Sum of input_tokens + output_tokens across assistant messages. Same
   *  derivability/absence contract as primaryModel. */
  readonly totalTokens?: number | null;
  /** Slug of the first Skill-tool invocation in the transcript, or NULL.
   *  Same derivability/absence contract as primaryModel. */
  readonly skill?: string | null;
}

/**
 * Supersedence-relation edge kinds in `session_edges.kind`.
 *
 * `supersedes` = operator-asserted overturn (markSuperseded); paired with
 * predecessor status `superseded`. `replaces` = mechanical re-ingest of a
 * grown transcript; paired with predecessor status `replaced`. Both are
 * traversed together for cycle detection and the supersedence graph; only
 * `supersedes` counts toward the provenance-integrity KPI. See
 * docs/plans/2026-06-10-supersedence-split.md.
 *
 * `session_edges` also stores `continues` (and the schema CHECK permits
 * `branched_from`/`merged_from`); those are not supersedence relations.
 */
export type SessionEdgeKind = "supersedes" | "replaces";

export type RecallMode = "keyword" | "semantic" | "hybrid";

export type RecallKindFilter = "decision" | "open";

export interface RecallQuery {
  readonly property?: string;
  readonly query: string;
  readonly entity?: string;
  readonly kind?: RecallKindFilter;
  readonly mode?: RecallMode;
  readonly limit?: number;
  /**
   * If true, RecallService runs an LLM rewrite pass on the query before
   * keyword/semantic search — useful for vague natural-language queries.
   * Falls back to the raw query on LLM errors. Adds ~hundreds of ms.
   * Off by default; MCP `recall_sessions` tool defaults to true since
   * callers there have already committed to a memory search. Hot-path
   * callers (hooks) pass false; the HTTP handler force-overrides to false
   * when the `x-recall-source: hook` header is present.
   */
  readonly rewrite?: boolean;
  /**
   * If true, RecallService attaches a `relatedFacts` array of current
   * high-confidence facts about the entities in the top hits. Defaults
   * to true for the HTTP hook caller (so the pointer block can include
   * structured context); other callers must opt in. Disable globally
   * via NLM_HOOK_INJECT_FACTS=false. Omitted for explicit workstream scopes
   * until related-fact selection supports source-session membership. Spec G.2.
   */
  readonly withRelatedFacts?: boolean;
  /**
   * If true, RecallService attaches a `relatedExemplars` array of nearest
   * code exemplars from the CodeRankEmbed space. Allows the recall block
   * to include concrete code examples as a third dimension alongside
   * session pointers and facts. Off by default; the HTTP hook caller may
   * set this true to inject code examples into the pointer block.
   */
  readonly withRelatedExemplars?: boolean;
  /**
   * If true, RecallService attaches a `relatedConcepts` array of learner
   * concept statuses for enrollments bound to the top hits' workstreams.
   * Defaults to true for the HTTP hook caller; other callers opt in via
   * `?withConcepts=true`. Disable globally via NLM_HOOK_INJECT_CONCEPTS=false.
   * Spec 2026-10-06 (learner evidence).
   */
  readonly withRelatedConcepts?: boolean;
  /**
   * If true, superseded sessions are included in recall results, down-ranked
   * and carrying a `supersededBy` pointer to their successor. Replaced
   * sessions (mechanical re-ingest noise) are excluded regardless. Off by
   * default — the hot-path hooks rely on strict exclusion. Investigative
   * surfaces (CLI `nlm recall`, MCP `recall_sessions`) set this true so a user
   * chasing a decision sees the overturned session badged with its successor.
   * Task #303.
   */
  readonly includeSuperseded?: boolean;
  /**
   * Optional workstream id or label to filter recall results. When set, only
   * sessions bound to the resolved workstream (or any member of its merge
   * chain) are returned. Merge chains resolve to the live survivor. Omitted
   * means all accessible workstreams. An explicit selector without a wired
   * resolver returns no results.
   */
  readonly workstream?: string;
}

export interface RecallHit {
  /** Best matching embedded passage, retained for targeted evidence retrieval. */
  readonly chunkIndex?: number;
  readonly id: string;
  readonly startedAt: string;
  readonly label: string;
  readonly summary: string;
  readonly entities: ReadonlyArray<string>;
  readonly decisions: ReadonlyArray<string>;
  readonly open: ReadonlyArray<string>;
  readonly status: SessionStatus;
  readonly matchScore: number;
  readonly matchedIn: ReadonlyArray<MatchField>;
  readonly keywordScore?: number;
  readonly semanticScore?: number;
  /**
   * Successor session id when this hit's `status` is `superseded`; null when
   * the hit is active. Lets a consumer point at the corrected reasoning
   * without a second round-trip. Task #303.
   */
  readonly supersededBy: string | null;
}

/**
 * T3333: provider-neutral semantic-degrade label. `ollama_unreachable` is the
 * retired B5 label — still accepted when read (old persisted rows, old daemon
 * peers) but never written. Writers emit `semantic_unavailable`.
 */
export type ModeUnavailable = "semantic_unavailable" | "ollama_unreachable";

/** Map any stored/peer label to the label callers report. */
export function normalizeModeUnavailable(value: string | null | undefined): ModeUnavailable | undefined {
  if (value === "semantic_unavailable" || value === "ollama_unreachable") return "semantic_unavailable";
  return undefined;
}

export type MatchField = "label" | "decisions" | "open" | "summary" | "semantic";

export interface RecallResult {
  readonly query: string;
  readonly entity: string | null;
  readonly kind: RecallKindFilter | null;
  readonly mode: RecallMode;
  readonly limit: number;
  readonly total: number;
  readonly results: ReadonlyArray<RecallHit>;
  readonly modeUnavailable?: ModeUnavailable;
  /**
   * Spec G.2: optional set of current high-confidence facts about the
   * entities in the top hits. Present only when the caller requested
   * `withRelatedFacts`. The pointer-block formatter renders these as a
   * "Known facts" section beneath the session pointer list.
   */
  readonly relatedFacts?: ReadonlyArray<RelatedFact>;
  /**
   * Optional array of nearest code exemplars matched via CodeRankEmbed.
   * Present only when the caller requested `withRelatedExemplars`.
   * Provides concrete code examples as a third dimension of context
   * alongside session pointers and facts.
   */
  readonly relatedExemplars?: ReadonlyArray<RelatedExemplar>;
  /**
   * Optional learner-concept rows for enrollments bound to the top hits'
   * workstreams. Present only when the caller requested
   * `withRelatedConcepts`. The pointer-block formatter renders these as a
   * "Learning state" section. Spec 2026-10-06 (learner evidence).
   */
  readonly relatedConcepts?: ReadonlyArray<RelatedConcept>;
  /**
   * Per-stage wall time of this search in ms (T1770): keys are the stages
   * that actually ran (rewrite, embed, semantic, keyword, facts, exemplars,
   * concepts) plus `total`. Stages that did not run are absent. Written to
   * query_log as `timings_ms` and aggregated by /api/health/slo.
   */
  readonly timingsMs?: Readonly<Record<string, number>>;
}

/**
 * Fact — a single normalized claim derived from a session.
 *
 * The product treats sessions as the unit of operator recall. Facts are the
 * agent-facing projection: queryable by (subject, predicate), supersedence-
 * aware, with provenance back to the session they came from. See
 * docs/plans/factstore-design.md for the full design rationale.
 *
 * `kind` mirrors the marker taxonomy plus a third category for entity
 * attributes ("local-llm-host" + "endpoint" + "http://macpro:8080/v1").
 *
 * `subject` and `predicate` are normalized (lowercased, trimmed) at extraction
 * time so the deterministic supersedence path can do exact-match collision
 * detection without per-query normalization.
 *
 * `supersededBy` is a tombstone pointer — when a newer fact replaces this one
 * the old row stays and gets pointed at the new id. Never deleted.
 */
export type FactKind = "decision" | "open" | "attribute";

export type SourceAnchor =
  | { readonly status: "verified"; readonly start: number; readonly end: number; readonly bodyVersion: string }
  | { readonly status: "invalid" | "ambiguous"; readonly bodyVersion?: string }
  | { readonly status: "missing" }
  | { readonly status: "stale" };

export interface Fact {
  readonly property?: PropertyAttribution | undefined;
  readonly id: string;
  readonly kind: FactKind;
  readonly subject: string;
  readonly predicate: string;
  readonly value: string;
  readonly sourceSessionId: string;
  readonly sourceQuote: string | null;
  readonly sourceAnchor?: SourceAnchor;
  readonly createdAt: string;
  readonly supersededBy: string | null;
  readonly confidence: number;
  /**
   * When set, the fact was retired (hard-removed from active recall). Populated
   * by store reads; absent on bulk constructions. Recall's in-memory filter
   * excludes any fact carrying this so retired facts can never leak through the
   * semantic-neighbour path (where the SQL pre-filter does not apply).
   */
  readonly retiredAt?: string | null;
}

export type FactMatchField = "value" | "subject" | "predicate" | "semantic";

export interface FactRecallQuery {
  readonly property?: string;
  readonly workstream?: string;
  readonly query?: string;
  readonly subject?: string;
  readonly predicate?: string;
  readonly kind?: FactKind;
  readonly includeSuperseded?: boolean;
  readonly minConfidence?: number;
  readonly mode?: RecallMode;
  readonly limit?: number;
}

export interface FactHit extends Fact {
  readonly matchScore: number;
  readonly matchedIn: ReadonlyArray<FactMatchField>;
  readonly keywordScore?: number;
  readonly semanticScore?: number;
  /**
   * Number of distinct sessions across the full fact history that asserted
   * this exact (subject, predicate, value). >1 means corroborated; the
   * recall service applies a log-scale boost to matchScore based on this
   * count. Capped boost via NLM_FACT_CORROBORATION_BOOST_CAP.
   */
  readonly corroborationCount?: number;
}

export interface FactRecallResult {
  readonly query: string;
  readonly subject: string | null;
  readonly predicate: string | null;
  readonly kind: FactKind | null;
  readonly mode: RecallMode;
  readonly limit: number;
  readonly total: number;
  readonly results: ReadonlyArray<FactHit>;
  readonly modeUnavailable?: ModeUnavailable;
}

/**
 * A current high-confidence fact attached to a recall result — the hook
 * uses these to inject structured context ("beacon uses: duckdb")
 * alongside the session pointer list. Selected by `pickRelatedFacts`
 * server-side using the entities of the top recall hits, the fact-store
 * confidence filter, and the spec G.1 corroborationCount.
 */
export interface RelatedFact {
  readonly property?: string;
  readonly subject: string;
  readonly predicate: string;
  readonly value: string;
  readonly corroborationCount: number;
}

export interface RelatedConcept {
  readonly concept: string;
  readonly status: "exposed" | "practicing" | "demonstrated" | "retained";
  readonly attemptCount: number;
  /** Owning enrollment's latest next_step (shared across its concepts). */
  readonly nextStep: string | null;
}

export interface FactHistoryChain {
  readonly property?: string;
  readonly subject: string;
  readonly predicate: string;
  readonly history: ReadonlyArray<Fact>;
}

// ── Signals (agent self-improvement lane) ──────────────────────────────────
//
// A distinct store kind from facts: structured quality/eval telemetry emitted
// by harnesses (the Pi quality gate is the reference producer). Append-only,
// idempotent on a deterministic id, no supersedence, no embeddings. See
// docs/superpowers/specs/2026-06-09-agent-self-improvement-signals.md.

export type SignalKind = "gate" | "eval" | "review" | "test";
export type SignalOutcome = "pass" | "fail" | "fix" | "exhausted";

/** Canonical outcome vocabulary as a runtime array: the single source of truth
 *  for both ingest validation (`ingest-signal.ts`) and any boundary (e.g. the
 *  MCP `report_outcome` tool) that needs to enumerate/validate the set. */
export const SIGNAL_OUTCOMES = ["pass", "fail", "fix", "exhausted"] as const satisfies readonly SignalOutcome[];

/** Producer-side payload. `install_scope` and `id` are stamped server-side. */
export interface SignalInput {
  readonly v?: number;
  readonly kind: SignalKind;
  readonly producer: string;
  readonly outcome: SignalOutcome;
  readonly model: string;
  readonly repo: string;
  readonly step: string | null;
  readonly detail: Record<string, unknown> | null;
  readonly session: string | null;
  readonly ts: string;
}

/** Stored signal. `step` is denormalized from `detail.step` for indexing. */
export interface Signal {
  readonly id: string;
  readonly v: number;
  readonly installScope: string;
  readonly kind: SignalKind;
  readonly producer: string;
  readonly outcome: SignalOutcome;
  readonly model: string;
  readonly repo: string;
  readonly step: string | null;
  readonly detail: Record<string, unknown> | null;
  readonly sessionId: string | null;
  readonly scope: string | null;
  readonly ts: string;
  readonly createdAt: string;
}

// ── Code exemplars (code-recall lane) ──────────────────────────────────────
//
// Concrete code chunks with deterministic outcome labels (git-survival +
// test exit code). Sibling to signals; gated behind NLM_CODE_EXEMPLARS_ENABLED.

export type CodeExemplarOutcome = "pass" | "fail" | "fix" | "exhausted";

/** Producer-side payload for a single code chunk. */
export interface CodeExemplarInput {
  readonly installScope: string;
  readonly signalId: string | null;
  readonly sessionId: string | null;
  readonly repo: string;
  readonly model: string;
  readonly lang: string | null;
  readonly taskContext: string;
  readonly code: string;
  readonly codeHash: string;
  readonly outcome: CodeExemplarOutcome;
  readonly gitSha: string | null;
  readonly survived: 0 | 1 | null;
  readonly scope: string | null;
  readonly ts: string;
}

/** Stored exemplar. */
export interface CodeExemplar extends CodeExemplarInput {
  readonly id: string;
  readonly createdAt: string;
  readonly retiredAt: string | null;
  readonly labelSource: "llm" | "human";
}

/** One result row from recall_code. */
export interface CodeExemplarHit {
  readonly id: string;
  readonly code: string;
  readonly taskContext: string;
  readonly outcome: CodeExemplarOutcome;
  readonly repo: string;
  readonly model: string;
  readonly lang: string | null;
  readonly survived: 0 | 1 | null;
  readonly gitSha: string | null;
  readonly distance: number;
}

/**
 * Lean pointer to a related code exemplar, returned by `pickRelatedExemplars`.
 * Carries just the metadata needed for the recall block to reference the example
 * without embedding the full code (which is retrieved on demand via `recall_code`).
 */
export interface RelatedExemplar {
  readonly id: string;
  readonly outcome: CodeExemplarOutcome;
  readonly lang: string | null;
  readonly repo: string;
  readonly taskContext: string;
  readonly distance: number;
}
