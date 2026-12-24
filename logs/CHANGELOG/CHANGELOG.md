# nlm-memory CHANGELOG

## 2026-12-24 — `NLM_CLASSIFIER_RESPONSE_FORMAT` (`json_schema`) + `litellm-nlm` (Glimmer 1.5) cutover

**Changes:** Added `NLM_CLASSIFIER_RESPONSE_FORMAT` (`"json_object" | "json_schema" | "none"`) to `DeepSeekClient`, `ClassifierBox`, and `buildClassifier` (`55e8859c`), with unit tests in `deepseek-client.test.ts` and `classifier-box.test.ts`. When set to `json_schema`, `DeepSeekClient` sends `CLASSIFIER_JSON_SCHEMA` instead of omitting `response_format` for the `openai` provider.

**State:** Deployed `0.21.21-glimmer-json-schema.1` (DB snapshot `canonical.sqlite.bak-20261224-glimmer-json-schema`); `~/.nlm/.env` switched to `NLM_CLASSIFIER_MODEL=litellm-nlm` (`Muse-Glimmer-1.5-30B-INT4-Q4_K`, thinking off) and `NLM_CLASSIFIER_RESPONSE_FORMAT=json_schema`. 30-session gold A/B: 30/30 valid (up from 27/30 without `json_schema`), 4.8s vs 6.6s mean latency, 0.894 vs 0.868 decision precision, 0.342 vs 0.348 decision recall, 159 vs 116 valid entities.

## 2026-12-20 — Session-level re-derivation rate (Stage B) + reserved-slug wiki skip

**Changes:** `ReDerivationReport` drops pair-space `rate`/`eligible`; `sessionRate` is the only emitted rate across CLI (human + JSON), weekly trend rows (one-time `recalibrated` marker when the previous row is legacy shape), eval harness report/compare, and the WA System Metrics collector (legacy fallback during deploy window). Detector thresholds unchanged. Adds Stage A seed: `sampleReDerivationCandidates` + `nlm metrics re-derivation --sample N` emit deterministic below-floor pairs (Jaccard 0.10-0.49) for hand labeling. Wiki projection: reserved-slug subjects (`index`/`log`) are filtered and counted (`skippedReserved`) instead of throwing and aborting the whole run — live subject `log` had blocked every projection.

**State:** Deployed 0.21.21-session-rate.1 (DB snapshot `canonical.sqlite.bak-20261219-session-rate`); first projection 1,969 pages written, 1 skipped_reserved. Live 42d session rate 4.44% (315/7,098 decision-bearing) — detector output pending Stage A calibration. Typecheck clean; 33 metric tests + 32 wiki tests pass.

## 2026-11-24 - NLM review push: stalls and recall latency, breaker, fault tests, voice memory phase 1 (T1770, T1774, T1775, T2445, T2438, T1631)

**Changes:** Semantic reads always on the worker; scoped session KNN scores only eligible chunks (650 -> 160 ms); Hermes adapter stats once per DB change (894 -> 104 ms); HTTP routes named in stall attribution; hooks log `latencyMs`, `recallQuery` and per-stage `timings_ms`, surfaced as `/api/health/slo` `recallStages`. Keyword queries over 24 terms keep their 24 rarest (migration 052 `sessions_fts_vocab`): hook recalls 1.7-6.6 s -> 0.32-0.42 s. Recall-embed circuit breaker in `/api/health`. Fault-injection tests and the `eval:load-replay` client. Prompt hook recalls on a Paseo envelope's message and skips agent notifications. Voice memory phase 1: `writing_samples` store, rules reader (`~/Coding/nxtvoice-rules`), `POST /api/voice/sample`, `nlm voice-signal|backfill|retire`, `recall_voice`.

**Decisions:** Voice intake is its own endpoint, not a SignalKind (signals are 90-day telemetry). Sample ids include the tenant. Promotion pass retired: exact-triple corroboration is structurally sparse.

**State:** Deployed 0.21.21-t1770-kwcap.1 with `NLM_VOICE_ENABLED=1`; 1,957 voice samples (embedding sweep catching up).

**Next:** T1770 closes after a 7-day SLO hold; T1785 needs Edward's labels; voice phase 2 on request.

## 2026-11-09 - Dreaming passes shipped, precision-gated triage-only (T1607–T1629)

**Changes:** Six offline scheduler passes landed behind `NLM_DREAM_*` flags (dry-run default): eval harness T1608, contradiction T1609, dedup T1610, promotion T1611, gated wiki spike T1612, settings UI+API T1613 (POST live). Judge fixes: direct-negation criterion + backstop tightening + evidence-side context filter (T1628). Contradiction→proposals bridge T1627 with 3 seed drafts staged uncommitted; `--labeled-by` since made required (T1632). Sandbox-cleanup fix on both dry-run scripts. Judge: gemma-4 12b QAT MTP oQ4e via MSM3 oMLX through LiteLLM proxy, UI-configurable. All waves TDD'd, Muse-reviewed, gate-green (load flakes rerun in isolation, never discounted on dream files).

**Decisions:** Human-labeled 500-sample precision 3/6 = 50% vs 90% gate → auto-apply stays OFF, pass is triage-only; residual FP classes parked. Dedup is not a populate lever (simulated full-corpus apply changes bindings 0; T1629 killed) — bottleneck is the 97% subject miss rate. Promotion→session-close deferred for absent/sparse signal (T1631 backlog). #392 explicit-pull flip untouched; passes off the write path.

**State:** Main holds d781a71 (judge fix), 8f1fde0 (backstop), 479eec1 (echo filter), c6703dc (ablation), 8bcd3f4 (ablation fixes), c2030186 + 82e3dec (bridge + gate fixes), e10dd48 (sandbox). Tasks T1607–T1614, T1627–T1629 done. Remaining: seed-draft adoption in the vault flow; NL-paraphrase wiki arm before any productization.

**Next:** T1631 (promotion nightly → re-measure → integrate); populate-miss-rate project as separate scope.

## 2026-11-03 — Honor active Codex home during current-session normalization (T1456)

Fixed pinned current-session lookup for isolated Codex client profiles: use the invoking CODEX_HOME sessions directory for this command while preserving registered daemon sources. Added real fixture discovery, exact-ID refusal, and registered-source fallback tests. The actual MetaZoo session normalizes with exact-session-id selection; no transcript classifier call is needed for verification.

## 2026-11-02 - Classifier gateway fallback: daemon retries Tailscale base, scanner verifies both forwards (T1360, deployed 0.21.21-t1360.1)

**Changes:** `src/llm/deepseek-client.ts` — `DeepSeekClient` accepts `fallbackBaseUrl` and retries classify once against it on network errors and HTTP 5xx (4xx/schema fail fast); `classifier-box.ts` passes it through; `build-classifier.ts` reads `NLM_CLASSIFIER_FALLBACK_URL` (mirrors the session-close scanner's LAN/Tailscale fallback). Session-close `scan.py` (user skill, `~/.agents/skills/session-close`) now accepts both Pro-local oMLX forwards (`:8012`/`:8010`) at route verification instead of `:8012`-only. New tests: `tests/unit/llm/deepseek-client.test.ts` fallback block (5 cases); scanner regression test for mixed deployments. Full unit suite 2197 passed, typecheck clean. Deployed `0.21.21-t1360.1` (DB snapshotted first), `~/.nlm/.env` gained the fallback URL, daemon restarted via `launchctl kickstart -k`. (Shipped on `fix/classifier-gateway-fallback`, landed `0f54f26`; T1360 done.)

**Decisions:** no cloud fallback (session text stays on the private gateway); per-call failover instead of sticky preference (the primary timeout bounds each attempt; the outer retry still applies). Env var, not a code default: stock checkouts keep single-base behavior.

**State:** daemon healthy on the new build; single-fixture live eval 100% schema-valid (~12s); failover smoke (dead primary → real gateway) returned a valid classification.

## 2026-10-28 - Code-lane embedder switchable with rebuild; parked minors fixed (T1179, T1194)

**Changes:** Settings > Embedder now edits the code lane's provider and model. A stale change needs `confirm_reembed`, then starts a supervised `nlm embed-backfill --exemplars` that drops and recreates the code vector table at the probed dim (SQLite vec0, pg `vector(n)` + index), records `embedding_config` right after the drop so an interrupted run resumes, and re-embeds every exemplar. The 24h exemplar sweep skips a stale lane instead of writing mixed-model vectors, and re-resolves the lane identity each tick. T1194: the chunk retry sweep's write is conditional on the pending row and chunk text (a re-ingest during the embed wins); `doctor --fix` prints applied I5b repairs and no longer claims "nothing to repair" after a guard refusal; aider/windsurf/cursor throw on unreadable sources so the next scan retries (ItemTable-less DBs skipped); pg gets the fact-embed retry sweep (pg migration 045) and pg I5a/I5b repair tests. #1142 evaluation design landed (docs/plans/2026-10-28-property-inference-evaluation-design.md).

**Results:** Landing gates passed for 63b1f5a (T1179) and 25d0e16 (T1194); Muse reviews found 1 + 2 real issues, all fixed with tests. Deployed as 0.21.21-t1194.1 (schema 48, deps unchanged); backup ~/.nlm/backups/T1194-2026-10-28T15-54-59Z (quick_check ok). Both lanes reconcile "match"; exemplar `--dry-run` reports no rebuild needed; capture continues after restart.

**State:** Live check of a real code-lane model switch (confirm dialog, job progress) not exercised. #1142 decisions recorded on the task (28-day window, full labelling, Muse re-score); build next.

**Update (T1208):** settings never persist an embedder key (non-null `api_key` → 400; legacy stored keys still resolve and can be cleared). Deployed 0.21.21-t1208.1. The shared LiteLLM key moved to Infisical `/mini/nlm/NLM_LITELLM_API_KEY`; `run.sh` reads it per launch via `vault-key.mjs` on the bundled node (the nxtcli client sits under ~/Documents, which TCC blocks for the launch agent: the first attempt started keyless and 401'd until rolled back), with Keychain item `io.whtnxt.nlm.litellm-key` as launch fallback. Carry `run.sh` + `vault-key.mjs` forward on every deploy. The literal is out of ~/.nlm/.env; older `.env.bak-*` copies still hold it.

**Next:** Infisical move for the embedder/classifier key; #1142 build after the open questions are answered.

## 2026-10-28 - Supersession regression fixed, Codex 0.151 text recovered, chunk embeds atomic (T1187)

**Changes:** NULL-slug facts supersede again (ingest collapse and write-judge); collapse is time-aware, so an older re-ingested fact lands already superseded, and re-ingest re-evaluates `superseded_by`. Doctor I5a groups by tenant + `property_slug`; `doctor --fix` gains I5a, I5b and I7b-1 repairs. Codex `extractTurn` reads the 0.151+ `item_completed` `UserMessage`/`AgentMessage` shapes. New `nlm reingest --adapter <name> [--dry-run] [--limit N]`. Vec + map chunk writes are atomic with a `chunk_embed_pending` queue (sqlite 048 / pg 044) and a 2-minute retry sweep. Also: scan-once stat guard (T1182), drift alert moved into the sequential alert runner (T1183), classifier dropdown fix (T1186), recall gate removed (#616), `usefulnessModel()` replaces the hardcoded qwen, bundles regenerated (#781).

**Results:** Deployed as 0.21.21-t1187.1 (schema 48). `doctor --fix` superseded 98 stale facts in 76 single-valued groups; doctor clean. Codex canary `--limit 20`: 20/20 ingested, +163 facts. Full Codex re-ingest (~993 sessions) running.

**State:** Parked: chunk guard can keep a stale sweep vector over a fresh one; `doctor --fix` doesn't print I5b repairs; PG repair paths untested and PG lacks a fact-embed sweep; aider/windsurf/cursor still record transient read errors as empty; embedder API key stored in plain text.

**Next:** Close #943 when the full re-ingest finishes clean; T1179 code-lane re-embed; #1142 property-inference evaluation.

## 2026-10-27 - Approved session-close captures and agent guide (T1172)

**Changes:** Added the short AGENTS.md router for development, property attribution, release channels and reviewed public ancestry (guide commit 1af338a; local landing 245aeec). Updated existing Backlog task T943 with verified Codex response_item.message coverage evidence rather than creating a duplicate. No normalization fix was made.

**Results:** Three approved wiki syntheses cover ownership evidence and transcript coverage, public Git ancestry, and npm channel/artifact verification. Metadata, dated track records and ingest log entries were verified in vault commit 2b2b420. Guide links and whitespace checks pass; these documentation captures do not change runtime behavior.

**State:** NLM guide landed locally. Vault landing is blocked by inherited overlapping edits: the normal guard refused without moving main or changing those files. Approved captures are committed in ~/.nxtos/worktrees/vault-T1172-close on docs/T1172-approved-close; T1172 remains blocked until safe vault integration. Private evidence: ~/.nxtos/state/session-close/01a17879-d2f8-7791-9b99-90fc8b37feb0/. No public push or release was made by this close.

**Next:** Integrate the retained vault commit after the existing edits are finalized; keep T943 as the separate capture-coverage bug.

## 2026-10-27 - Public next-channel prerelease 0.21.21-rc.1 (T1156)

**Changes:** Published the reviewed property-capable source as an opt-in npm prerelease. Fixed release-channel handling so prereleases publish to next and GitHub prerelease/non-latest, while stable versions retain latest behavior. Added 12 command-level/channel regressions; two safety checks failed against the old workflow. Updated public availability and upgrade/default documentation through PRs #61 and #62. Automatic property inference stays disabled; the managed daemon was not upgraded.

**Results:** Full local suite passed 3,367 tests (three skips), typecheck, build and packed-plugin checks. Independent Muse code/security review returned zero findings; preparation and final publication-doc PR CI passed. Trusted Release run 40573102445 succeeded with provenance. Registry next resolves to 0.21.21-rc.1; npm latest and GitHub latest remain 0.21.20. Downloaded SHA-512 matches registry metadata and gitHead matches tagged public source 3bd0a097cf0315d280bb2a94df8d8d6e58c2ab80. A clean isolated npm install on Node 22.23.1 passed CLI/native SQLite/vector, catalog, correction, property/tenant isolation and disabled-inference checks. One artifact-scan match was verified as a non-secret hostname/port URL in an unchanged public Keycloak fixture.

**State:** Public release: https://github.com/pbmagnet4/nlm-memory/releases/tag/v0.21.21-rc.1. Public documentation merge: 25a39459c4f616694830432c7400b5a5002d8082. Private verification receipt: ~/.nxtos/state/T1156-prerelease.json; artifact/metadata/smoke evidence: ~/.nxtos/state/releases/nlm-memory/0.21.21-rc.1/. Local operational history remains private and product content matches GitHub.

## 2026-10-27 - Public source and GitHub refresh (T1153)

**Changes:** Published a clean product-source snapshot on public ancestry via GitHub PR #60, keeping private deployment plans/changelogs and the corpus sampler out of the public branch. Rewrote the README around recovery, source evidence and corrections; split reference docs; clarified stable/source/experimental capabilities; corrected security/runtime-wiring claims; added an isolated assertion-checked fictional demo and its CI step. Updated repository description/topics and opened roadmap issues #57 ownership, #58 usefulness and #59 historical origins.

**Results:** Local checks passed 3,355 tests (three skips), typecheck, build, packed-plugin verification, the synthetic demo and relative-link checks. Independent Muse review returned zero findings; Gitleaks found zero secrets in the new public history. Final PR CI passed, including PostgreSQL and the demo. Public merge f7602e7c46fa7e97f6588a9a7b20a24abfa8b061; final public head a228115aeea8acee15e023e2a57c71750ce51fd3. GitHub main serves the new README. npm stable remains 0.21.20; the running daemon was not changed.

**State:** Local reconciliation retains the five deliberately private operational files; all published product/runtime content matches GitHub. No private ancestry was pushed. Private receipt: ~/.nxtos/state/T1153-publication.json; independent review: ~/.nxtos/logs/landing-reviews/T1153-public.json. Public roadmap issue #57 is linked to internal T1142.

_Older entries archived in CHANGELOG-2026.md._
