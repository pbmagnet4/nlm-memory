# Recall rerank stage (T3531)

**Goal:** NLM owns the final ranking of recall for every consumer: agents over MCP, the NxtOS Memories view, and NLM's own evals. It does this with an optional stage that sends the top candidates to an external `/v1/rerank` endpoint. NxtOS chooses the model and writes NLM's config. NLM ships no model.

**Why:** on LongMemEval-S (n=200, hybrid), R@5 is 96.5% but R@1 is 83.5% (`docs/benchmarks.md`). The right session is usually retrieved but not ranked first. Today the only reranking happens in NxtOS (`nxtoskit/desktop/memory_api.py` `_reordered`) and only for searches in the desktop Memories view. Agents never get it, which is why oMLX has not loaded `Qwen3-Reranker-4B-mxfp8` since its 12-03 A/B (T2637).

**Decision gate:** Phase 0 decides whether anything ships. If the reranker does not clearly win, we stop: there is no stage in NLM, and NxtOS's `_reordered` is deleted, so nothing ranks twice.

## Ownership

| Concern | Owner |
|---|---|
| Retrieval and final ranking | NLM |
| Running the model | oMLX, or any server with a compatible `/v1/rerank` |
| Choosing the model | NxtOS Models settings (users pick their own models) |
| Writing NLM's reranker config | NxtOS, through an NLM CLI command, never by editing NLM's files |

## Phase 0: offline eval (no product code)

`scripts/eval/rerank-ab.ts` reuses `scripts/longmemeval/run-harness.ts` and the personal gold set in `~/.nlm/eval-gold`.

- **Arms:** hybrid baseline, then rerank over the top K for K ∈ {10, 15, 20}. Model `Qwen3-Reranker-4B-mxfp8` on `127.0.0.1:8349`.
- **Document text:** label, summary and decisions, the same text NxtOS `_document` sends, capped at 2,000 characters. Run a second arm with the label plus the first 2,000 characters of the body. LongMemEval sessions are mostly body (session-body hit is about 50%), so the text choice may matter more than K.
- **Request shape:** `{model, query, documents}`, answered as `results[{index, relevance_score}]`. This is the contract `omlx_retrieval.py` already parses.
- **Measures:**
  - R@1, R@3 and R@5 per arm, on LongMemEval n=200 and personal gold n=40.
  - Rerank latency p50/p95 per K, measured twice: on an idle oMLX, and during an ingest burst with classify holding its 2 slots. The reranker competes for oMLX's 4 lanes.
- **Ship rule (all must hold):**
  - LongMemEval R@1 rises by at least 5 points.
  - R@5 does not drop on either set.
  - Personal-gold R@1 does not fall.
  - Rerank p95 at the chosen K is at most 300 ms on an idle oMLX, and fits inside the 400 ms timeout during a burst.
  - The smallest K that meets the rest wins.
- **Output:** `reports/recall-experiments/2026-12-<dd>-rerank-ab.md`, the numbers, and a go/no-go written on T3531.

## Phase 1: the NLM stage (only after a go)

**`src/core/recall/rerank.ts`, `RerankClient`:**
- `rerank(query, documents) → order | null`.
- Returns null on a timeout (default 400 ms), an HTTP error, malformed JSON, a duplicate or out-of-range index, or a non-finite score. The validation copies `omlx_retrieval._rerank`.
- Reads config lazily, never at module load (T3500 guard).

**Config, a `[recall.rerank]` block in `~/.nlm/config.toml`:**
- `endpoint`, `model`, `timeout_ms`, and `candidates` (K from Phase 0).
- `allow_remote` (default false). A non-loopback endpoint is refused unless it is true, so memory text only leaves the machine with explicit consent.
- With no block, recall behaves exactly as today.
- `nlm config rerank set|clear|show` is the only writer. NxtOS calls it.

**Pipeline, in `recall-service.ts` after `finalize` (the step-5 comment):**
- When rerank applies, retrieve `max(limit, K)` candidates, rerank them, and return the first `limit`.
- The result carries `rerankedBy: "rerank:<model>"`. It is absent when NLM's own order stands.
- The stage runs after retrieval, so it is backend-neutral: SQLite and Postgres alike.

**Which callers get it:**
- `RecallInput.rerank` (default false). It is set true by the MCP recall tools and by the `/api` recall that the Memories view uses.
- The prompt and session-start hooks do not set it. Their budget is tight and they run on every prompt. Extending the stage to them is a later decision, based on Phase 2 latency.

**Protecting the oMLX lanes:**
- `NLM_RERANK_MAX_INFLIGHT` defaults to 1. When the slot is taken, recall skips the stage rather than queueing.
- A breaker: three consecutive failures skip the stage for 60 s, so a down lane does not cost every recall its timeout. Reuse the embedding outage breaker's shape.

**Observability:**
- A `rerank` entry in the existing per-stage `timed()`.
- Counters in `slo-metrics`: reranked, plus fallbacks by reason (`timeout`, `error`, `malformed`, `busy`, `breaker`, `remote-refused`).
- `rerankedBy` is written to the citation log.

**Tests:**
- The client contract: good answer, malformed answers and timeout.
- Pipeline order and limit.
- The fail-open paths.
- Loopback refusal.
- Hooks never rerank.
- The breaker and the inflight skip.
- With no config, output is byte-identical to today.

**Lanes:** Terra 6.1 implements, in one-commit steps. Muse 1.3 xhigh reviews at land, and every finding is verified against the code before it is fixed.

## Phase 2: live on this Mac

1. Run `nlm config rerank set --endpoint http://127.0.0.1:8349 --model Qwen3-Reranker-4B-mxfp8 --candidates <K>`, then deploy.
2. Gather evidence from the logs, not from an observation window.
   - For 50% of eligible recalls, picked by a hash of the query, the stage is skipped and the log records `rerankedBy: null (holdout)`.
   - `nlm rerank-report --since <ts>` compares the two halves:
     - the `cite_session` useful-hit rate per recall
     - recall p95
     - fallback reasons
3. Remove the holdout when the report shows a win. If it shows no win, clear the config.

## Phase 3: NxtOS

- **Release work now:**
  - Detect an existing NLM install (T3377).
  - Delete `_reordered` once NLM reranks, or right away on a Phase 0 no-go. Until then it stays, so the Memories view keeps its current behavior.
- **Release work after a Phase 0 go:**
  - A Models setting that lists the rerank models the oMLX lanes serve, then calls `nlm config rerank set` or `clear`.
  - A remote endpoint needs the same consent as hosted model providers.
  - The Memories view shows `rerankedBy` from NLM's answer.

## Order and dependencies

Phase 0 → go/no-go → Phase 1 (NLM) → Phase 2 (this Mac) → Phase 3 setting (NxtOS). T3377 and the `_reordered` decision do not wait on anything.

## Open questions

- Which document text wins: summary or body excerpt. Phase 0 settles it.
- Whether hooks ever rerank. Phase 2 latency decides.
