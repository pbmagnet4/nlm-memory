# Recall rerank stage (T3531)

> **Outcome (12-10): no-go at Phase 0.** On 219 real cited recalls (`reports/recall-experiments/2026-12-10-rerank-ab-cited-idle.md`), `Qwen3-Reranker-4B-mxfp8` on summaries at K=10 raised R@1 10.5% → 13.7% and R@5 32.4% → 38.4% (52 wins, 31 losses) at 415 / 579 ms p50/p95 for the rerank call alone, host load 30. That misses the 300 ms rule; K=20 (R@1 16.0%) costs 1.2 s p95. Body text lost to summaries in every arm, so LongMemEval (body-only, no summaries) cannot test the winning arm and was not run. Edward chose to stop: no recall stage. The client and `scripts/eval/rerank-ab.ts` stay so the eval can be re-run on a faster reranker. NxtOS deletes its duplicate `_reordered`. Phases 1-3 below are not built.
>
> Caveat: the cited set's gold drifts as the corpus grows (logged rank-1 was 53%; today's baseline is 10.5%), so read the arm-to-arm deltas, not the absolute levels.

**Goal:** NLM owns the final ranking of recall for every consumer: agents over MCP, the NxtOS Memories view, and NLM's own evals. It does this through an optional stage that sends the top candidates to an external rerank endpoint. NLM ships no model and stays fully usable without NxtOS. NxtOS is one client of NLM's reranker settings, not a requirement.

**Why:**
- On LongMemEval-S (n=200, hybrid) R@5 is 96.5% but R@1 is 83.5% (`docs/benchmarks.md`). The right session is usually retrieved but often not first.
- Today the only reranking is NxtOS's `_reordered` (`nxtoskit/desktop/memory_api.py`). It runs only for desktop Memories searches, with a 6 s timeout, so agents never get it. oMLX has not loaded `Qwen3-Reranker-4B-mxfp8` since its 12-03 A/B (T2637).

**Decision gate:** Phase 0 decides whether the stage is wired in. On a no-go, nothing is wired, and NxtOS's `_reordered` is deleted, so nothing ranks twice.

## Standalone first

- **Not configured** (a fresh install, any host, with or without NxtOS): recall output is byte-identical to today, with no new network calls.
- **Any reranker:** any server that answers `POST <endpoint>/v1/rerank {model, query, documents}` with `results[{index, relevance_score}]` works. That covers oMLX and the common Cohere/Jina-style servers (vLLM, llama.cpp server, TEI and the like). NLM's code never mentions NxtOS or oMLX.
- **Configuration needs only NLM:** the `nlm reranker` CLI, the HTTP settings API, or env vars on a headless install.
- **Docs:** README gets a "Reranking (optional)" section covering standalone setup.

## Ownership

| Concern | Owner |
|---|---|
| Retrieval and final ranking | NLM |
| Running the model | oMLX, or any compatible rerank server |
| Choosing the model | The operator: the `nlm reranker` CLI standalone, or NxtOS Models settings, which calls NLM's API |

## Settings (mirrors the embedder settings)

The embedder already has `GET/PUT /api/embedder/settings` and `POST /api/embedder/test`, a settings store, an env lane and a live swap with no restart. The reranker copies that design, so there is no new config file:

- `GET/PUT /api/reranker/settings`
  - Fields: `endpoint`, `model`, `timeout_ms` (default 400), `candidates` (K, from Phase 0), `allow_remote` (default false).
  - `PUT {"enabled": false}` or clearing the settings returns recall to today's behavior.
- `POST /api/reranker/test` probes the endpoint with one small rerank, then reports latency and contract validity. It also warms the model.
- **Env lane:** `NLM_RERANK_ENDPOINT`, `_MODEL`, `_TIMEOUT_MS`, `_CANDIDATES` and `_ALLOW_REMOTE`, with the same precedence as the embedder's env lane. Read lazily (the T3500 guard).
- **CLI:** `nlm reranker show|set|clear|test`, over the API.
- **API key:** `NLM_RERANK_API_KEY` from the environment only, never stored. This follows the embedder rule.
- **Loopback by default:** a non-loopback endpoint is refused unless `allow_remote` is true. Memory text leaves the host only with explicit consent.

## Phase 0: shared client and offline eval (no recall wiring)

1. **`src/core/recall/rerank.ts`, `RerankClient.rerank(query, documents) → {order, ms} | null`.**
   - Returns null on a timeout, an HTTP error, malformed JSON, a duplicate or out-of-range index, or a non-finite score.
   - Unscored indexes follow in their original order, the same rule as `omlx_retrieval._rerank`.
   - The client also has a `documentText(hit, mode)` helper with two modes:
     - `summary`: label, summary and decisions, the text NxtOS sends now.
     - `body`: label plus the start of the body.
   - Both modes are capped at 2,000 characters.
   - Unit-tested. The eval and production share this module, so what is measured is what ships.
2. **`scripts/eval/rerank-ab.ts`.** It reuses `scripts/longmemeval/run-harness.ts` and the personal gold set in `~/.nlm/eval-gold`.
   - Arms: the hybrid baseline, then rerank of the top K for K ∈ {10, 15, 20}, each with both document modes.
   - Quality: R@1, R@3 and R@5 on LongMemEval n=200 and personal gold n=40. Gold is scored as paired wins and losses per query, because n=40 is too small for point estimates.
   - Latency: rerank p50/p95 per K, measured twice:
     - on an idle oMLX;
     - during a simulated ingest burst, with two concurrent chat requests on the classifier model held for the whole run.
   - The reranker competes for oMLX's 4 lanes, so the burst number is the one that matters.
   - The run warms the model first, so the 4 GB load is not counted as rerank latency.
3. **Ship rule (all must hold):**
   - LongMemEval R@1 rises by at least 5 points, and R@5 does not drop.
   - On personal gold, rerank wins at least as many queries as it loses, and R@5 does not drop.
   - At the chosen K, rerank p95 is at most 300 ms idle and stays inside the 400 ms timeout under burst.
   - The smallest K and the better document mode that meet the rest win.
4. **Output:** `reports/recall-experiments/2026-12-<dd>-rerank-ab.md`, with go/no-go written on T3531.

## Phase 1: the recall stage (only after a go)

**Where it runs:** in `recall-service.ts`, after `finalize` (the step-5 comment). When the stage applies:
- retrieve `max(limit, K)` candidates;
- rerank them;
- return the first `limit`, tagged `rerankedBy: "rerank:<model>"`.

On any null result, NLM's own order stands and `rerankedBy` is absent. The stage runs after retrieval, so it is backend-neutral (SQLite and Postgres).

**Which callers rerank:**
- **MCP recall tools:** rerank whenever the reranker is configured.
- **`/api/recall`:** reranks only with `rerank=1`. The prompt and session-start hooks share this route and never send the flag, because they run on every prompt with a tight budget. The NxtOS Memories view adds `rerank` to its forwarded allowlist.
- Extending to the hooks is a later decision, made from Phase 2 latency.

**Protecting the lanes:**
- `NLM_RERANK_MAX_INFLIGHT` defaults to 1. When the slot is busy the stage is skipped, never queued.
- A breaker: three consecutive failures skip the stage for 60 s, shaped like the embedding outage breaker.

**Observability:**
- A `rerank` entry in the per-stage `timed()`.
- Counters in `slo-metrics`: reranked, plus fallbacks by reason (`timeout`, `error`, `malformed`, `busy`, `breaker`, `remote-refused`, `holdout`).
- `rerankedBy` is written to the citation log.

**Tests:**
- The client contract.
- Pipeline order and limit.
- Every fail-open path.
- Loopback refusal.
- Hooks never rerank.
- The breaker and the inflight skip.
- Settings precedence: store versus env.
- **Unconfigured output is byte-identical to today**, which is the standalone guarantee.

## Phase 2: live on this Mac

1. **Pin the reranker in oMLX** so the first request does not wait on a 4 GB load. Model memory is 18 of 174 GB in use. This is a live model setting; ask Edward first if it would need a restart.
2. **Configure:** run `nlm reranker set --endpoint http://127.0.0.1:8349 --model Qwen3-Reranker-4B-mxfp8 --candidates <K>`, then `nlm reranker test`, then deploy.
3. **Gather evidence from the logs:**
   - 50% of eligible recalls skip the stage. The arm is picked by a hash of the query and logged as the `holdout` reason.
   - `nlm rerank-report --since <ts>` compares the two halves on:
     - the `cite_session` useful-hit rate
     - recall p95
     - fallback reasons
     - the count of eligible recalls
   - Eligible recalls are MCP plus Memories only, so the report states whether n is big enough to decide.
4. **Act on the report:** remove the holdout on a win; clear the settings on a loss.

## Phase 3: NxtOS (a client, not a dependency)

- **Release work now:**
  - Detect an existing NLM install (T3377).
  - Delete `_reordered` once NLM reranks, or right away on a Phase 0 no-go.
- **Release work after a go:**
  - Models settings list the rerank models the lanes serve, then `PUT /api/reranker/settings`.
  - A remote endpoint needs the same consent as hosted providers.
  - The Memories view sends `rerank=1` and shows `rerankedBy`.

## Order

Phase 0 → go/no-go → Phase 1 → Phase 2 → the Phase 3 setting. T3377 and the `_reordered` decision do not wait on anything.

**Lanes:**
- Sol 6.2 medium implements, one step and one commit per prompt.
- Muse 1.3 xhigh reviews at land, and every finding is verified against the code.

## Review log (12-09, before implementation)

The first draft had these problems; this revision fixes each one.

- **Config mechanism:** the draft proposed a new `config.toml` block. NLM reads no runtime TOML; the embedder settings API and store are the existing pattern, and standalone users configure through NLM itself.
- **Hook gating:** hooks and the Memories view share `/api/recall`, so gating needs an explicit `rerank=1` flag, and NxtOS must forward it.
- **Two code paths:** the eval and production now share `RerankClient`.
- **Cold load:** the first call would load 4 GB, blow the 400 ms timeout and trip the breaker. Phase 0 warms the model and Phase 2 pins it.
- **Gold-set scoring:** n=40 point estimates are noise, so gold is now scored as paired wins and losses.
- **Burst latency:** "during a burst" was unschedulable, so it is now simulated.
- **Holdout volume:** eligible recalls are only a slice of all recalls, so the report states its sample size.
