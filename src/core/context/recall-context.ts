import { requireProperty } from "@core/properties/model.js";
import type { PropertyStore } from "@ports/property-store.js";
import { hasCurrentSourceAssessment } from "@core/facts/source-anchor.js";
import type { FactStore, CurrentValueSummary } from "@ports/fact-store.js";
import type { SessionStore } from "@ports/session-store.js";
import type { WorkstreamStore } from "@ports/workstream-store.js";
import type { FactHit, FactRecallResult, RecallHit, RecallMode, RecallResult, Session } from "@shared/types.js";
import { normalizeModeUnavailable } from "@shared/types.js";
import { DEFAULT_FACT_MIN_CONFIDENCE, type FactRecallService } from "@core/recall-facts/fact-recall-service.js";
import type { RecallService } from "@core/recall/recall-service.js";
import type { RecallExecutionOptions } from "@core/recall/execution-options.js";
import { RequestBudget, embedForRecall } from "@core/recall/request-budget.js";
import { resolveRecallScope, type ResolvedRecallScope } from "@core/recall/resolve-scope.js";
import type { ContextLookup } from "./context-bundle.js";
import type { WorkTracker } from "@core/lifecycle/work-tracker.js";

export interface ContextRequest {
  readonly property?: string | undefined;
  readonly query: string;
  readonly workstream?: string | undefined;
  readonly subject?: string | undefined;
  readonly predicate?: string | undefined;
  readonly intent?: "auto" | "lookup" | "decision" | "state" | "history";
  readonly mode?: RecallMode | undefined;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
}
export interface ContextDeps {
  readonly workTracker?: WorkTracker;
  readonly properties?: Pick<PropertyStore, "list">;
  readonly recall: RecallService;
  readonly factRecall?: FactRecallService;
  readonly factStore?: FactStore;
  readonly store: SessionStore;
  readonly workstreams?: { readonly store: WorkstreamStore };
  readonly now?: () => number;
}
export interface ContextCoverage {
  readonly facts: "complete" | "partial" | "unavailable";
  readonly sessions: "complete" | "partial" | "unavailable";
  readonly reasons: readonly string[];
}
export interface ContextResult {
  readonly intent: string;
  readonly exact: boolean;
  readonly scope: ResolvedRecallScope;
  readonly lookup?: ContextLookup;
  readonly facts: readonly FactHit[];
  readonly sessions: readonly RecallHit[];
  readonly sources: readonly Session[];
  readonly coverage: ContextCoverage;
  readonly modeUnavailable?: string;
  readonly factsExecuted: boolean;
  readonly sessionsExecuted: boolean;
}

export async function recallContext(tenantId: string, input: ContextRequest, deps: ContextDeps): Promise<ContextResult> {
  const budget = new RequestBudget(input.timeoutMs ?? 1_500, { ...input, ...(deps.now ? { now: deps.now } : {}), ...(deps.workTracker ? { workTracker: deps.workTracker } : {}) });
  if (input.property !== undefined) {
    try { await budget.run(() => requireProperty(tenantId, input.property, deps.properties)); }
    catch (error) { budget.dispose(); throw error; }
  }
  const intent = input.intent && input.intent !== "auto" ? input.intent
    : /\b(why|rationale|reason|decide|decided|choose|chose)\b/i.test(input.query) ? "decision"
      : /\b(left off|still open|status|blocked|next step)\b/i.test(input.query) ? "state" : "lookup";
  const exact = !!input.subject && !!input.predicate && intent === "lookup";
  let scope: ResolvedRecallScope = input.workstream === undefined ? { status: "all" } : { status: "not_found", workstreamIds: [] };
  let lookup: ContextLookup | undefined = exact ? { subject: input.subject!, predicate: input.predicate!, complete: false,
    distinctValueCount: null, sourceSessionCount: null } : undefined;
  let facts: readonly FactHit[] = [];
  let sessions: readonly RecallHit[] = [];
  const sourceMap = new Map<string, Session>();
  let factCoverage: ContextCoverage["facts"] = "unavailable";
  let sessionCoverage: ContextCoverage["sessions"] = "unavailable";
  let factsExecuted = false;
  let sessionsExecuted = false;
  let modeUnavailable: string | undefined;
  const reasons: string[] = [];
  /**
   * Bodies this request has already read, stamped with the version of the body
   * it holds. `getByIds` deliberately omits the body column and hands back
   * `body: ""`, so hydration is tracked here rather than inferred from an empty
   * string — a legacy session whose body really is empty still counts as read,
   * a metadata placeholder never does. Hybrid recall publishes twice (lexical
   * progress, then the final merge) and both publishes routinely carry the same
   * quoted fact, so the same ~48KB body was being SELECTed once per publish.
   */
  const hydrated = new Map<string, { readonly body: string; readonly bodyVersion: string }>();
  const hydrate = async (lane: RequestBudget, factHits: readonly FactHit[], sessionHits: readonly RecallHit[]) => {
    const ids = [...new Set([...factHits.map((f) => f.sourceSessionId), ...sessionHits.map((s) => s.id)])];
    if (!ids.length) return [];
    return lane.run(async () => {
      const metadata = await deps.store.getByIds(tenantId, ids);
      lane.check();
      const currentVersions = new Map(metadata.map((s) => [s.id, s.bodyVersion]));
      const fullIds = new Set([...sessionHits.map((s) => s.id), ...factHits
        .filter((f) => f.sourceQuote && !hasCurrentSourceAssessment(f.sourceAnchor, currentVersions.get(f.sourceSessionId)))
        .map((f) => f.sourceSessionId)]);
      const reads = [...fullIds].filter((id) => {
        const cached = hydrated.get(id);
        const version = currentVersions.get(id);
        return !cached || version !== cached.bodyVersion;
      });
      const full = await Promise.all(reads.map((id) => deps.store.getById(tenantId, id)));
      lane.check();
      for (const s of full) {
        // Store what was actually read, not what the metadata row claimed a
        // moment earlier — a re-ingest between the two reads is exactly the
        // case the version check has to catch on the next publish.
        if (s && s.bodyVersion) hydrated.set(s.id, { body: s.body, bodyVersion: s.bodyVersion });
      }
      const successors = await deps.store.resolveSuccessors(tenantId, ids);
      const byId = new Map(full.filter((s) => s !== null).map((s) => [s.id, s]));
      return metadata.map((s) => {
        const prior = sourceMap.get(s.id);
        const cached = hydrated.get(s.id);
        // Reuse needs a version the fresh, tenant-scoped metadata row repeats.
        // A body that changed under us, a legacy row with no version, and a row
        // this tenant no longer owns (so it never reaches `metadata`, whose
        // version reads `undefined`) all fall through to a real read.
        const source = byId.get(s.id)
          ?? (cached && s.bodyVersion && cached.bodyVersion === s.bodyVersion ? { ...s, body: cached.body } : undefined)
          ?? (prior && prior.bodyVersion === s.bodyVersion ? { ...s, body: prior.body } : s);
        return { ...source, supersededBy: successors.get(s.id) ?? null };
      });
    });
  };
  /**
   * Retrieved evidence is assigned BEFORE hydration: when the budget expires
   * between a search resolving and its sources hydrating (the Dec-7 shape —
   * a stalled loop pushing the facts scan past the deadline), the hits stay
   * and the lane degrades to partial instead of discarding everything as
   * unavailable. Hydration only adds source bodies; it never takes hits away.
   */
  const publishFacts = async (lane: RequestBudget, result: Pick<FactRecallResult, "results">) => {
    facts = result.results;
    const sources = await hydrate(lane, result.results, []);
    lane.check();
    for (const source of sources) sourceMap.set(source.id, source);
    factCoverage = "partial";
  };
  const publishSessions = async (lane: RequestBudget, result: RecallResult) => {
    sessions = result.results;
    const sources = await hydrate(lane, [], result.results);
    lane.check();
    for (const source of sources) sourceMap.set(source.id, source);
    sessionCoverage = "partial";
  };
  try {
    budget.check();
    if (input.workstream !== undefined && deps.workstreams) {
      scope = await budget.run(() => resolveRecallScope(deps.workstreams!.store, tenantId, input.workstream));
    }
    let current: CurrentValueSummary | null = null;
    if (exact && deps.factStore) {
      try {
        current = await budget.run(() => deps.factStore!.summarizeCurrentValues(tenantId, {
          ...(input.property !== undefined ? { property: input.property } : {}),
          subject: input.subject!, predicate: input.predicate!, minConfidence: DEFAULT_FACT_MIN_CONFIDENCE,
          ...(scope.status === "all" ? {} : { workstreamIds: scope.workstreamIds }),
        }));
        lookup = { subject: input.subject!, predicate: input.predicate!, complete: true,
          distinctValueCount: current.distinctValueCount, sourceSessionCount: current.sourceSessionCount };
      } catch { reasons.push("lookup_incomplete"); }
    }
    const unique = lookup?.complete === true && lookup.distinctValueCount === 1;
    const client = deps.recall.embeddingClient;
    // Each lane runs under its own budget so a slow facts lane (stalled loop,
    // dead embedder) aborts only itself — but both lanes stay inside the
    // call's timeoutMs: each lane is capped at what the outer budget still has
    // left after the scope/lookup phase, and each lane listens to the outer
    // budget (which already merged the caller's signal and outer deadline).
    // ScopeElapsed + laneTimeout can therefore never reach ~2x timeoutMs.
    const laneBase = {
      ...(deps.workTracker ? { workTracker: deps.workTracker } : {}),
      ...(scope.status === "all" ? {} : { workstreamIds: scope.workstreamIds }),
    } as const;
    const laneTimeoutMs = Math.max(0, Math.min(input.timeoutMs ?? 1_500, budget.remaining()));
    const laneParent = {
      signal: budget.signal, deadlineAt: budget.deadlineAt, now: budget.now,
    } as const;
    const factBudget = new RequestBudget(laneTimeoutMs, { ...laneBase, ...laneParent });
    const sessionBudget = new RequestBudget(laneTimeoutMs, { ...laneBase, ...laneParent });
    // One query embedding per request, shared by both lanes (T1774 pattern).
    // Defined as a per-lane getter over one memo so nothing embeds until the
    // first lane that actually needs it asks, and a unique exact lookup still
    // embeds zero times. The attempt is derived from the requesting lane's
    // signal/deadline so an outer timer cannot abort an in-budget lane's
    // embed, and a failed attempt drops the memo so the sibling lane retries
    // with its own budget (cheap under the breaker) instead of inheriting a
    // cached rejection.
    const useSharedEmbedding = !exact && (input.mode === "hybrid" || input.mode === "semantic")
      && input.query === input.query.trim() && client !== undefined && client === deps.factRecall?.embeddingClient;
    let sharedEmbedding: ReturnType<typeof embedForRecall> | undefined;
    const sharedEmbeddingFor = (lane: RequestBudget): ReturnType<typeof embedForRecall> => {
      if (!sharedEmbedding) {
        const started = embedForRecall(client!,
          input.query, { signal: lane.signal, deadlineAt: lane.deadlineAt, now: lane.now,
            ...(deps.workTracker ? { workTracker: deps.workTracker } : {}) },
          Math.min(deps.recall.embeddingTimeoutMs, 2_000));
        const guarded = started.catch((error: unknown) => {
          if (sharedEmbedding === guarded) sharedEmbedding = undefined;
          throw error;
        });
        sharedEmbedding = guarded;
      }
      return sharedEmbedding;
    };
    // NOTE: the shared embedding stays a real getter (defineProperty, not a
    // spread): spreading would evaluate it once at construction, starting the
    // embed eagerly and freezing a rejected promise where the sibling lane
    // must be able to retry.
    const laneOptions = (lane: RequestBudget, partial: Partial<RecallExecutionOptions>): RecallExecutionOptions => {
      const opts: RecallExecutionOptions = {
        signal: lane.signal, deadlineAt: lane.deadlineAt, now: lane.now, ...laneBase, ...partial,
        ...(useSharedEmbedding ? {
          queryEmbeddingIdentity: { client: client!, text: input.query, kind: "query" as const },
        } : {}),
      };
      if (useSharedEmbedding) {
        Object.defineProperty(opts, "queryEmbedding", {
          enumerable: true,
          configurable: true,
          get: () => sharedEmbeddingFor(lane),
        });
      }
      return opts;
    };
    const factOptions = laneOptions(factBudget, { onPartialFacts: (r) => publishFacts(factBudget, r) });
    const sessionOptions = laneOptions(sessionBudget, { onPartialSessions: (r) => publishSessions(sessionBudget, r) });
    const factLane = async () => {
      if (!deps.factRecall) reasons.push("facts_unavailable");
      try {
        const result = await factBudget.run<Pick<FactRecallResult, "results" | "modeUnavailable">>(() => {
          if (!deps.factRecall) return Promise.resolve({ results: [] });
          factsExecuted = true;
          return deps.factRecall.search(tenantId, {
            ...(input.property !== undefined ? { property: input.property } : {}),
            query: exact ? "" : input.query, mode: exact ? "keyword" : input.mode ?? "hybrid", limit: 12,
            ...(input.subject ? { subject: input.subject } : {}),
            ...(input.predicate ? { predicate: input.predicate } : {}),
            ...(intent === "decision" ? { kind: "decision" as const } : {}),
          }, factOptions);
        });
        let hits = result.results;
        if (current && deps.factStore) {
          const missing = current.examples.filter((e) => !hits.some((f) => f.value === e.value));
          if (missing.length) {
            const sourceFacts = await factBudget.run(() => deps.factStore!.listBySessions(tenantId, [...new Set(missing.map((e) => e.sourceSessionId))]));
            hits = [...missing.flatMap((e) => {
              const fact = sourceFacts.find((f) => f.subject === input.subject && f.predicate === input.predicate
                && (input.property === undefined || f.property?.slug === input.property) && f.value === e.value && f.sourceSessionId === e.sourceSessionId && f.confidence >= DEFAULT_FACT_MIN_CONFIDENCE);
              return fact ? [{ ...fact, matchScore: 0, matchedIn: [] }] : [];
            }), ...hits];
          }
        }
        await publishFacts(factBudget, { ...result, results: hits });
        factCoverage = !deps.factRecall ? (hits.length ? "partial" : "unavailable") : result.modeUnavailable ? (input.mode === "semantic" ? "unavailable" : "partial") : "complete";
        if (result.modeUnavailable) { modeUnavailable = normalizeModeUnavailable(result.modeUnavailable) ?? result.modeUnavailable; reasons.push("facts_semantic_unavailable"); }
      } catch {
        reasons.push(factBudget.signal.aborted ? "facts_deadline_or_cancelled" : "facts_failed");
        // Publish-before-hydrate keeps retrieved hits even when hydration ran
        // over budget; a lane with evidence is partial, never unavailable.
        if (facts.length > 0 && factCoverage === "unavailable") factCoverage = "partial";
      }
    };
    const sessionLane = async () => {
      if (unique) { sessionCoverage = "complete"; return; }
      try {
        const result = await sessionBudget.run(() => {
          sessionsExecuted = true;
          return deps.recall.search(tenantId, { query: input.query, mode: input.mode ?? "keyword", limit: 4,
            ...(input.property !== undefined ? { property: input.property } : {}),
            rewrite: false, includeSuperseded: intent === "history" }, sessionOptions);
        });
        await publishSessions(sessionBudget, result);
        sessionCoverage = result.modeUnavailable ? (input.mode === "semantic" ? "unavailable" : "partial") : "complete";
        if (result.modeUnavailable) { modeUnavailable = normalizeModeUnavailable(result.modeUnavailable) ?? result.modeUnavailable; reasons.push("sessions_semantic_unavailable"); }
      } catch {
        reasons.push(sessionBudget.signal.aborted ? "sessions_deadline_or_cancelled" : "sessions_failed");
        if (sessions.length > 0 && sessionCoverage === "unavailable") sessionCoverage = "partial";
      }
    };
    try {
      await Promise.all([factLane(), sessionLane()]);
    } finally {
      factBudget.dispose();
      sessionBudget.dispose();
    }
  } catch { reasons.push(budget.signal.aborted ? "request_deadline_or_cancelled" : "scope_failed"); }
  finally { budget.dispose(); }
  return { intent, exact, scope, ...(lookup ? { lookup } : {}), facts: [...facts], sessions: [...sessions],
    sources: [...sourceMap.values()], coverage: { facts: factCoverage, sessions: sessionCoverage, reasons: [...reasons] },
    ...(modeUnavailable ? { modeUnavailable } : {}), factsExecuted, sessionsExecuted };
}
