## 2026-10-27 - Classifier and embedder become visible settings; ingest lag gets a metric, alert and banner (T1177)

**Changes:** Capture had fallen ~3.5 days behind: the gemma model behind `litellm-classifier` reasoned ~870 tokens per call and big transcripts hit the 120s classify timeout, while the only think-off control was a regex on `qwen3.5` model names. Classifier thinking (default off: `chat_template_kwargs.enable_thinking=false` for openai, `think:false` for ollama), timeout and max tokens are now persisted settings (sqlite 046 / pg 042) with setting > env > default precedence, live apply, `GET /api/classifier/info.tuning` and `PUT /api/classifier/settings`; `model-quirks.ts` deleted. New `/api/health/ingest` (pending/parked/unreadable per runtime, last success/progress, timeouts) with a debounced `nlm.health.ingest_lagging` alert and an app-wide UI banner. Empty transcripts now get a size-only `adapter_state` row; adapters throw on read/DB errors instead of returning null so transient failures retry. Per-lane embedder settings (sqlite 047 / pg 043) editable from a new Settings page: live apply for same-model edits, a test probe, confirmed prose re-embed run as a daemon job via a parameterized JobSupervisor, API key write-only and never forwarded to a changed host.

**Decisions:** per-caller think-off from NLM rather than a gateway-wide LiteLLM change (the alias is shared by nxthandoff, nxtevals, session-close, recall gate); code-lane model switching blocked until a rebuild path exists (T1179); stall = pending older than 3x scheduler interval with no progress for 3x interval.

**State:** landed and deployed as 0.21.21-t1177.1. Parked: scan-once `statSource` unguarded (busy hermes DB delays that adapter's tick); drift-check timer still writes alert-state separately.

## 2026-10-21 - Retrieval release published and active as 0.21.20 (T939)

**Changes:** Published the reviewed T803/T806 retrieval work and T937 compact recall through GitHub/npm, then installed the SHA-512-verified 0.21.20 artifact in the managed runtime and restarted the daemon. Fixed a clean-runner test assumption caught by CI (0.21.18 stopped before npm; 0.21.19 passed). A live transcript canary then reproduced a TOON encoder/decoder mismatch for bracketed chat markers; 0.21.20 validates decodability and falls back to JSON under the same response budget. Added full Unicode page-reconstruction coverage. Generated bundle diffs were version-only.

**Results:** Local build/typecheck/packed-plugin contract and 3,290 tests pass (three opt-in skips); final GitHub Release and PostgreSQL-backed CI both pass. Independent public-source reviews found no blocker; low CI-test leads were checked and rejected, formatter review informational only. All 37 live MCP assertions pass, and this conversation's existing connector returns compact hits/cursors. Schema is 43; corpus counts increased normally through activation. Full evidence and measurement limits: `docs/memory-retrieval-results.md`.

**State:** npm latest and the active daemon are 0.21.20. Consistent pre-migration SQLite/config backup verified; original 0.21.17 and compatible 0.21.19 installations preserved for rollback. Provider configuration unchanged. Scientific promotion remains inconclusive as recorded in T806; no optional ranking/model feature was enabled.

**Next:** Routine operation. Existing T810 hydration advisory and T527/T679 remain separate follow-ups.

## 2026-10-16 - Compact structured memory context and source expansion (T803)

**Changes:** Added `recall_context` with current fact triples, source provenance, decisions/open questions, exact original passages, a bounded response, and targeted expansion references. Exact structured lookups skip session search and embeddings; default lanes preserve hybrid facts and keyword sessions without query-time generative calls. `get_session` now defaults to compact context and offers explicit versioned transcript pages. Retained semantic chunk positions, fixed lexical fact retrieval beyond the newest 500 rows (SQLite FTS5 / PG GIN), added a covering corroboration index, minified JSON, and regenerated hook guidance/bundles. No stored facts were rewritten or retired.

**Results:** On the frozen corpus, 122 held-out synthetic fact-topic queries improved keyword R@1 from 0 to 36.9%; hybrid R@1 stayed 73.0% and R@5 stayed 100%. No fact R@1 regression across tested splits/modes. Across 26 held-out source sessions compact context used 96.4% fewer response characters, with no errors or budget overruns; this is not a token-count or answer-correctness measurement. Corroboration counts matched across 10 alternating 12-triple batches; median lookup 93.38 ms to 0.044 ms. Independent review's single low-severity phantom-session-query finding was accepted and fixed.

**State:** Implementation is local; the installed daemon is unchanged. Tests cover source offsets, Unicode and changed-source paging, semantic-only passages, short identifiers, tenant isolation, old facts, conflicts, budgets, and telemetry. API contract and measurement limits: `docs/context-retrieval.md`.

**Next:** Release/deploy through the normal NLM installer to activate the new MCP tool and migrations; independently labelled answer-quality evaluation remains separate from the existing synthetic/citation ranking checks.

## 2026-10-06 - Learner evidence shipped (M0–M6): Gnos-style concept tracking across recall, MCP, and UI

**Changes:** new learner-evidence subsystem (spec `docs/superpowers/specs/2026-10-06-learner-evidence-design.md`, SDD-lite with briefs/reports in `docs/superpowers/records/learner-evidence/`). Storage: sqlite `039` + pg `037` (`learners`, `enrollments`, `learning_events`, all STAMP; learner PK is composite `(tenant_id, id)`), `LearnerStore` port with sqlite/pg impls wired into `Storage`, 20-test backend contract both lanes. Core: Gnos evidence-validation + deterministic summary port (exposed/practicing/demonstrated/retained, demotion on failure, never "mastered"), service orchestration. MCP: `learner_enroll/record/summary/complete_course` on both transports. Recall: `relatedConcepts` through RecallService → `/api/recall` (`?withConcepts`, hook-automatic) → hook → `## Learning state` pointer section (fail-open, kill switch `NLM_HOOK_INJECT_CONCEPTS`). UI: `GET /api/learner/by-session/:id` + drawer section. Eval: summary conformance suite, isolation negatives both lanes, real-store end-to-end recall test; precision-gate entry deliberately declined (deterministic rule path, no scored retrieval to regress — see M6 report). All gates green: typecheck, 42 unit + 20/20 contract + hook/http suites, stdio tool smoke, `build:ui`.

**Decisions:** dedicated store over Fact overload (attempts don't fit triples); summaries computed never stored; enrollment binds a workstream id at enroll; no plan-blob table (ref+fingerprint only, mismatch blocks writes); explicit record only, no classifier extraction in v1; cold-start mitigation is read-time unrecorded-session listing (SessionEnd is fail-open/client-side, wrong surface); drawer text rows over chips (design system forbids new badge families); standalone Learning page deferred.

**State:** merged with origin/main through 0.21.10 (cross-runtime citations, Muse/OpenCode capture, reconcile-facts); learner migrations renumbered sqlite 039 + pg 037 — main's covering-index sqlite 037 and sources-muse sqlite 038 / pg 036 landed while the branch was in flight, and the migrator keys on version number so duplicates would silently skip. Daemon/UI-bundle deploy pending release cut.

## 2026-09-29 - Cross-agent capture: Muse and OpenCode adapters made shippable, 0.21.7 staged

**Changes:** Merged the Muse adapter (feat/muse-adapter, previously unmerged) and fixed a boot crash it would have caused: the `sources.kind` CHECK didn't allow `muse`, so `seedDefaults()` fails on any machine with a Muse sessions dir. Migration 038 (SQLite rebuild) + pg 036 (ALTER). OpenCode's adapter looked for `opencode.db` under Application Support on macOS; OpenCode uses the XDG data path there too, so it now prefers XDG and falls back. SessionStart recall now builds its query from the directory name plus branch and the last 3 commit subjects: a one-word directory name alone is rejected by `extractRecallQuery`, which skipped 117 of 268 SessionStart recalls in the week of 09-22. Version bumped to 0.21.7 and bundles regenerated. Sandbox boot against a copy of the live store then turned up two more: `nlm connect opencode` claimed the source was "already registered (see migration 010)" but 010 never inserted a row, so OpenCode was never scanned; it now registers the source, `nlm connect muse` does the same, and `/api/sources` accepts every adapter kind instead of six. And 1,710 of Muse's 1,868 session files are subagent runs, which were landing as standalone sessions; they now use the `<parent>/agent-<id>` shape and get linked to their parent. After installing 0.21.7 live, OpenCode still ingested nothing: `scanOnce` statSync'd every discovered source, and OpenCode's discover() returns session ids, so each one was silently skipped. The adapter had never ingested a row. Adapters can now supply `stat()` for non-file sources; OpenCode keys sources `<db>::<id>` end to end. Shipped as 0.21.8, installed and live 2026-09-29, OpenCode rows landing. hermes-agent and cursor have the same shape and still need `stat()`.

**Decisions:** Released from main rather than release/0.21.6: main already carries the 0.21.6 line (replayed 08-25), and `src/` differs from it by additions only, so merging the release branch in would only re-conflict on generated bundles and the version bump. Hermes adapter left alone: the Pro's real transcripts are per-profile `state.db` files the hermes-agent adapter already reads, so the gap is transport, not parsing.

**State:** Audit corrections: the Claude Code "stall" was not a stall (low Claude Code use 09-28, work moved to Muse); citation-log's last line is 09-29, not 09-10, and the cite attribution fix already shipped in 0.21.6. The daemon logs nowhere since the 09-27 reinstall because the nxtos-written plist sets no StandardOutPath. The Pro's own NLM service (crash-looping since 09-09) was stopped and disabled. Suite: typecheck clean, non-pg suite passing apart from environment-only failures (no built UI in a fresh worktree, no Postgres).

**Next:** Install 0.21.7, back up the store, restart, register Muse and OpenCode sources, ingest a 5-session sample, then backfill. Pro Hermes transport, daemon log path (nxtos), fact reconciliation job, Gemini adapter.

## 2026-09-17 - Exemplar embed-backfill wired into the daemon's maintenance loop; closes the #457 "dead recall_code" follow-up

**Changes:** Investigated NLM #457's carried-over "1,541 code_exemplars vs 2 vector chunks" figure — stale. Direct query against `code_exemplars` / `code_exemplars_vec` showed 1468/1542 already vectored; the real gap was 74 rows. Ran the existing operator CLI (`nlm embed-backfill --exemplars --verbose`): 74/74 succeeded, full 1542/1542 parity, `recall_code` verified end-to-end returning real matches. Wired the same repair into the daemon's existing in-process maintenance timer lineup in `src/cli/nlm.ts` (same `setInterval` pattern as the corpus monitor / wiki projection / signal prune) — SQLite-only, gated on `NLM_CODE_EXEMPLARS_ENABLED=1`, 24h cadence, 2-min startup delay — so a future dropped-embed race self-heals instead of silently degrading `recall_code` again.

**Decisions:** Cherry-picked the single new commit onto a fresh branch off `origin/main` rather than rebasing the stale `fix/recall-outcome-observability` branch forward — two of its three unpushed commits were already on `main` under different SHAs (one patch-identical, one genuinely diverged because `reports/re-derivation/decision-vectors.jsonl`, a large generated report, differs per-environment). Cherry-pick avoided replaying that divergence as a false conflict.

**State:** `origin/main` at `198e69f` (pushed via fast-forward, no PR gate). Typecheck clean; exemplar-backfill + scheduler-exemplars integration tests passing on top of current main. Left ~577 lines of pre-existing, unrelated plugin-bundle build drift (`nlm/index.js`, `plugin/scripts/*.mjs`) untouched — not this session's to fix, logged as a Backlog task instead.

**Next:** Rebuild + commit fresh plugin bundles (nlm-memory Tasks, P3). No other #457 follow-ups touched this session — FTS bm25 cold recall (~3.4s) and VACUUM/ANALYZE scheduling remain open.

## 2026-08-14b - Install unification: one NLM on the machine, and the symlink bug that was hiding behind it

**Changes:** (1) Merged `fix/hook-env-lazy-reads-and-http-mcp-default` (4 commits, unmerged since 08-05) into main — including `edc7cad`, the fix for the module-scope env reads that had passive recall dead 07-27 to 08-05. Those commits were live in production only because the five Claude Code hooks pointed into that working checkout's `dist/`, so a feature branch in a working directory was the de facto hook deployment. (2) Released 0.21.4; bumping `plugin/.codex-plugin/plugin.json` (which the release process has never touched — it sat at 0.21.0 through three releases) turned the suite fully green for the first time, 2567 passing. (3) **Found and fixed a silent hook-disabling bug**: all five hooks guarded `main()` with `import.meta.url === pathToFileURL(process.argv[1]).href`. Node realpath-resolves `import.meta.url` but leaves `argv[1]` literal, so through ANY symlinked path the two disagree, the guard goes false, `main()` never runs, and the hook exits 0 having done nothing — no output, no log, no error. Extracted to `isMainModule(metaUrl, argv1)`, which realpaths `argv[1]` first; covered by a test building a real symlinked dir. (4) Installed 0.21.4 into the NxtOS versioned tree, flipped `current`, repointed all five hooks at `current`, replaced the `npm link`ed `nlm` on PATH with a shim that always follows `current`. (5) Wired `embed-backfill --facts` into the 07:00 digest (Whtnxt Agent `5bc9e42`), plus an earlier fix (`f77e1e7`) pointing the integrity sweep at the deployed CLI.

**Decisions:** Hooks follow `current`, not a pinned version dir — reversing an earlier lean. Pinning is precisely what caused this: a fixed path that never follows releases, drifting silently. `current` makes hooks and daemon the same code by construction, and the counter-risk (a bad release breaks capture) is loud and observable in `hook-log.jsonl` rather than silent. Did NOT publish 0.21.4 to npm: the registry has been irrelevant to this machine for three releases (npm latest 0.21.0 while the daemon ran 0.21.3), `nlm upgrade` would therefore *downgrade*, and publishing means scrubbing 50 unpushed commits on a public repo — a separate deliverable. Kept the backfill out of the integrity sweep: that script's JSON contract spans 9 `emit_and_exit` call sites and is about violation detection, not repair.

**State:** main at `f920c06`+; worktree `.claude/worktrees/fact-embed-backfill`. NOT pushed (main now ~54 commits ahead of origin, public repo, unscrubbed). Verified end to end: daemon reports 0.21.4 healthy with warmup ready; all five hooks execute verbatim from `settings.json` and write to `hook-log.jsonl` (prompt-recall correctly silent — `NLM_HOOK_PROMPT_RECALL=off`, confirmed identical to the old hook and proven capable by forcing it on); `which nlm` → shim → 0.21.4 with `--facts`; sweep dry-run reports `I5a=31` matching `runChecksOnSqlite`; backfill proven on a seeded copy (3 deleted, 3 found, 3 repaired, 0 remaining). One near-miss worth recording: the first repoint broke session capture outright, caught within minutes by testing the positive property (does a marker actually land in `hook-log.jsonl`) rather than trusting exit 0 — reverted from backup, root-caused, fixed, re-applied.

**Next:** #446 fact-resurrection detector still open. The `nlm upgrade` command is a live footgun — it pulls npm latest (0.21.0) and would downgrade the daemon; make it NxtOS-aware or refuse when an NxtOS install is present. Publishing to npm remains a deliberate, separate decision.

## 2026-08-25 - The 0.21.5 "embedder regression" does not exist; source attribution, test isolation, warmup retry

**Corrections first, because three open diagnoses were wrong and the wrong ones cost the most time.**

**0.21.5 does NOT regress the prose embedder (board #450, three weeks P1).** Reproduced the reported signature with zero code changes. Ran the actual staged `versions/0.21.5` payload against a copy of the real 1GB corpus under the same bundled node: `ready=True` in 25s. Then the same payload, unmodified, with only the prose model name pointed at something LM Studio will not serve: `ready=False, textEmbedder=False, prose='unknown', code='ok'` — that row's reported signature exactly, code lane included. What happened on 08-14 was the prose model not being servable at boot; LM Studio loads on demand, so the code model can be resident while nomic-v1.5 is not, which is why the code lane looked like it exonerated the backend. The static-JSON-import hypothesis was independently weak: `src/http/app.ts` on healthy 0.21.6 already does that exact import in the daemon's early module graph.

**The real defect was the warmup latch, and it manufactured that false root cause.** `embedder.embed("warmup init").then(markWarm).catch(() => {})` — one attempt, silent catch, no retry. A transient backend absence latched the stage cold for the daemon's entire uptime, so restarting inside the same outage window reproduces it every time and reads as determinism, while a later rollback appears to fix it. Fixed: `retryUntilWarm` retries on capped exponential backoff, and failures now record reason and attempt count so health reports `LLM unreachable: openai-embedder, attempts 4` instead of a bare false. Verified end to end: booted with the embedder absent, brought it up underneath the same pid, recovered with no restart.

**~800 recall probes/day were self-inflicted (board #437).** Two emitters, split by `limit`. 12,961 rows at `limit=1` came from `nxtoskit/verify/orchestrate.py`, which ran a full recall query to test reachability once per verification run — not on a schedule, which is why volume swung 12/day to 2670/day and looked like a rogue prober. Now uses `/api/health`. The other 2,169 at `limit=20` were this suite: `vitest.config.ts` never set `NLM_STATE_ROOT`, so any test touching `/api/recall` appended to the operator's live `query_log.jsonl`. One run of `tests/integration/http.test.ts` wrote 5 rows. Now pinned to a mkdtemp root; full suite writes zero.

**Session-start recalls were logged as prompt-hook traffic since `b69db02`.** That dedup replaced the hook's own `recallOverHttp`, which sent `x-recall-source: session-start-hook`, with the shared helper that hardcodes `"hook"`. The query log dies on exactly that schedule: 670 rows in June, 31 in July, 0 in August, while the hook kept firing hundreds of times a month. Per-source precision cannot separate two paths sharing a label, and their ceilings are not comparable — prompt recall queries a real user prompt, session-start queries a derived project name. `source` now defaults to `"hook"`, so only the session-start call site opts into its own bucket.

**Also corrected, not fixed:** board #419's stated hypothesis is wrong. 7 of 8 temporal queries in the locked gold set carry a named entity, so the force-include gate already fires on them; all three hybrid misses are gate-fires and the single gate fall-through is a hit. The real mechanism is that `forceIncludeKeywordTop` rescues only `kwHits[0]`, and every miss has `kw_R@1 = 0`, so it inserts a non-gold session and can evict the gold one it exists to protect.

**State:** `origin/main` at `f9eff91`, 14 commits pushed. The 0.21.6 release line was replayed onto main with `f7e6ca3`'s corpus artifacts dropped, so main now matches what the install actually runs; one real conflict in `hook-log.ts` where both sides add a distinct optional field (`v?` and `recallOutcome?`), resolved by keeping both. Version bump commits deliberately skipped — main carries work 0.21.6 lacks, so numbering is an operator call. Suite 2837 passing, typecheck clean. `reports/re-derivation/` bulk artifacts (671 judge-cache files, decision-vectors, labels, sample, spot-check) were verified absent from published history and stay unpushed; the 4 curated Stage A files that `e35107b` deliberately published are untouched.

**Next:** #455, a Hermes `state.db` adapter. Hermes migrated from JSON files to per-profile SQLite around 2026-05-21, so the file adapter has captured nothing since: 25 profiles, 1,091 sessions, 113,351 messages the corpus has never seen. The plugin cannot cover it either — gate run before rolling it out, and none of its three hook routes writes a session row. Also #456: NxtCron records run history only for the Pro, so 55 jobs on the ssh-transport hosts are inventory-only and a job that stops firing raises nothing.

## 2026-08-14c - Hook version parity built and green, NOT deployed: 0.21.5 regresses the prose embedder

**Changes:** Built the parity check that closes the gap the liveness canary structurally can't cover. `hook-liveness` answers "did hooks fire?"; it cannot answer "did the RIGHT hooks fire?", which is why nine days of 0.21.0 hook code ran against a 0.21.3 daemon with every check green. Hooks now stamp their own version into each hook-log line at both writers (`appendHookLog`, `appendHookEvent` — the two choke points, so every hook is covered), and `checkHookVersionParity` compares the most recent LIVE fire against the installed version, alerting on skew or on a fire carrying no version at all (definitionally a pre-stamp build). Wired into `cli/digest.ts` beside the existing two canaries. 9 tests, full suite 2576 green, typecheck clean. Committed `5817885`, released as 0.21.5.

**Decisions:** Parity reads only the newest live fire rather than scanning a window. A window still holds pre-upgrade entries, so it would alert for a day after every legitimate upgrade — and a canary that cries wolf on routine upgrades gets muted, which is precisely how the original drift survived undetected. Newest-fire self-clears one hook run after an upgrade while a genuinely stale hook reports the old version forever. Bumped to 0.21.5 rather than restaging 0.21.4 with different content: a check about version integrity must not ship under a lying version.

**State — NOT DEPLOYED, and this is the important part:** 0.21.5 breaks the prose text embedder. Reproduced twice on clean restarts: `warmup.textEmbedder` stays false past 150s and `embedding.prose` reports `unknown` (the code lane stays `ok`), so the daemon never reaches ready. Rolling `current` back to 0.21.4 restored it in 10 seconds — causality is unambiguous. Ruled out by direct comparison: node_modules listings byte-identical (165 pkgs, `@huggingface/transformers` 4.2.0 in both), `assets/` identical, dist structure identical, `dist/shared/version.js` imports fine under the bundled node, nothing in `daemon-err.log`. The only delta is the 0.21.5 code itself. **Live right now: 0.21.4, healthy, textEmbedder true, ready true.** Hooks follow `current` so they're on 0.21.4 as well, which carries the `isMainModule` fix, so capture is intact. The parity canary is written and green but NOT protecting anything yet.

**Next:** NocoDB #450. Best untested hypothesis is the static `import ... with { type: "json" }` now sitting in two modules the daemon loads early, changing ESM evaluation order for the transformers warmup downstream (`cli/nlm.ts` does the same import, but as an entrypoint, not inside the daemon's early graph). Cheapest first move is to drop the static JSON import and read the version lazily at call time or bake it at build, keeping it out of the module graph. If that doesn't do it, bisect `5817885` — stamp-only vs parity-module-only isolates it in two builds.

_Older entries archived in CHANGELOG-2026.md_

## 2026-08-14 - Fact-embed rot recovery: `embed-backfill --facts` drains the 683-fact backlog to zero

**Changes:** Built the recovery half of #435 (the visibility half shipped 08-12 as 0.21.2). `src/core/facts/embed-backfill.ts` + `nlm embed-backfill --facts`: discovers active facts absent from `fact_embeddings`, embeds them with text byte-identical to `SqliteSessionStore.embedFacts` (`${subject} ${predicate} ${value}`.trim(), role `document`), and upserts through the store's tenant-checked `upsertEmbedding`. Mirrors `backfillExemplarEmbeddings` including its single retry on `LLMUnreachableError` — which is the point, since the measured failure is sporadic (~1 in 26 calls, a steady 3-10% per busy day since April), not a sustained outage, so most rows succeed on attempt two. Only recall-eligible facts are embedded; embedding superseded/retired rows would reintroduce exactly the ghost vectors `repair-fact-embeddings.mjs` deletes (#351). 6 integration tests, TDD, including a live-path text-shape parity assertion so the two compose functions can't silently diverge.

**Decisions:** Discovery is by absence from the vec table rather than a persisted worklist, so the command is idempotent by construction and a second run is a no-op — same choice the exemplar backfill made, for the same reason. Did not extend `reembedCorpus`'s existing fact re-embed instead: that path only fires on an embedder config change (a same-config rerun reembeds sessions only), so reaching it would have meant either faking a config change or restructuring a working command; a sibling command is smaller and independently testable. Left the pre-existing `codex-plugin.test.ts` failure alone (plugin.json pinned at 0.21.0 vs package.json 0.21.3) to keep this single-concern.

**State:** Committed `4c66cad` on `fix/fact-embed-backfill`, worktree `.claude/worktrees/fact-embed-backfill`, branched off `main` — NOT merged, NOT pushed. Typecheck clean; non-PG suite 2532 passed / 1 failed, that one being the pre-existing plugin-version drift present on `main` before this branch. Verified against a `.backup` copy of the live store first (683 -> 0, second run a no-op, zero ghosts), then run on the live store: **683 -> 0 unembedded active facts**, 678 in 13.7s, invariant checker byte-identical before vs after (`I5a:31 I5a-mv:8 I7b-1:58101`, all pre-existing). Pre-run backup at `~/.nlm/backups/canonical-20260814-094920.sqlite`. End-to-end confirmed through MCP: `fact_b289f039` (`.mcp.json owner Edward`), which had no vector an hour earlier, now returns as the #1 semantic hit at 0.8999 with `matchedIn: ["semantic"]`.

**Next:** Merge + release so the command is re-runnable from the installed CLI rather than only from this worktree — the backlog is drained but the bleed continues (656 on 08-12 -> 683 on 08-14, ~13/day) until a scheduled run exists. Then decide whether the sweep should call it nightly. Root cause is still unfixed and deliberately so: `embedFacts` swallowing per-fact failures is correct behavior for ingest (one bad embed must not abort a batch); this makes the consequence repairable instead of permanent.

## 2026-09-29 (session 2) - Remote Hermes capture, reconcile-facts, cross-runtime citations; 0.21.9-0.21.10 live

**Changes:** hermes-agent had OpenCode's defect (discover() returned bare ids, scanOnce's stat skipped every one), so it had never ingested. It now keys `<db>::<id>` and supplies `stat()` (last message time as mtime, message count as the change marker), and skips machine-driven sessions via `parse_config.excludeSources` (default `cron`). New `nlm reconcile-facts --authorities <file>`: dry run by default, retires (never replaces) live facts that contradict an operator authorities file or name a deleted file; `--apply` backs up first and logs to the supersedence log. Host comparison uses the URL parser only and never flags a value it can't parse. The conversation resolver behind `cite_session` and recall-pull attribution scanned only Claude Code transcripts; it now covers Codex, pi and Muse, which resolve to `<runtime>:<id>`.

**Decisions:** Remote Hermes reaches the store as per-profile SQLite snapshots (online backup API, read-only on the source) synced to the local machine every 15 minutes, one hermes-agent source per profile, rather than a second capture daemon. reconcile-facts retires rather than supersedes: the structured file is the current value, the fact store is history. First real authorities run is ports only; host/url prose is too ambiguous to judge deterministically.

**State:** 0.21.10 installed. 30 hermes-agent sources registered with `excludeSources` covering cron, agent-protocol, tool, one-shot and benchmark runs. reconcile-facts dry run against a snapshot found 6 stale facts; not applied. Suite 2648 passing, only the Postgres-only cycle-guard failures.

**Next:** Confirm hermes-agent rows land once the Muse backlog drains (adapters scan in source order). Review and apply the reconcile-facts findings. cursor still has the bare-id discover() shape.

## 2026-10-07 - 0.21.11 cut and live on the daemon; release-contract pack bug fixed, 0.21.12 staged

**Changes:** Merged feat/learner-evidence to main (10a88d2..8005e43 landing merge; tree identical to the ff tip) plus chore(release) 0.21.11 (same 6 version files as 0.21.10). Pushed main, tagged v0.21.11. Installed versions/0.21.11 from exact tag content (npm ci, full build, prod prune, copied node 22.23.1, run.sh), flipped current, kickstarted io.whtnxt.nxtos.nlm. /api/health reports 0.21.11 warmup ready; schema_migrations top is 39, so migration 039 applied at boot with no duplicate-skip. Tag CI Release failed at Verify Codex release contract: the script did JSON.parse on `npm pack --dry-run --json` stdout, but npm runs prepare before packing, so vite's build banner lands on the same stream ahead of the JSON (reproduced locally). Fixed with exported packedFiles() (ANSI-strip, parse from the first `[`) plus a 3-case vitest regression; the exact CI step passes locally. Bumped 0.21.12 for the fixed pipeline (commit/tag/push pending in the scratch worktree); a tag checkout is immutable, so v0.21.11 can never go green.

**Decisions:** 0.21.12 over moving the v0.21.11 tag (public repo, tags immutable). Parse-from-first-`[` over --ignore-scripts (npm 10 runs prepare on pack anyway, verified locally; parsing is version-proof). No daemon reinstall for .12: the delta from the live 0.21.11 install is release-script only.

**State:** Daemon live on 0.21.11. npm latest still 0.21.0 until the v0.21.12 tag CI publishes. fix/dataset-sqlite-variable-limit (Edward's staged classifier work) untouched throughout. Release tooling note: the nxtgit session from the 0.21.11 cut was ended, and an ended record still pins the harness session (peek ignores status), so checkout/commit/push all refuse with no new identity obtainable mid-conversation; the .12 line was assembled in a scratch worktree instead.

## 2026-10-09 - `nlm transcript current` in source (T525)

**Changes:** session-close's scanner normalizes the live transcript through `nlm transcript current`, but that command only ever existed in a private 0.21.5 tarball installed at `~/.local/share/nlm-session-close`; it was never committed. Any shell that missed that build fell back to the deployed `nlm` and died with `unknown command 'transcript'`. Ported it into source: `src/core/transcript/current-session.ts` (runtime aliases, session-ID env detection, exact-ID-else-newest-in-project resolution) plus the CLI subcommand, which builds adapters from the registered sources. Now covers Muse too. Same JSON envelope (`schemaVersion: 1`, adapter, selection, session). 10 new unit tests; live check resolved this Claude Code session by exact ID (296 turns), plus Muse and Codex newest-in-project.

**Decisions:** reads `CLAUDE_CODE_SESSION_ID` (what Claude Code actually exports) as well as `CLAUDE_SESSION_ID`; the old build only knew the latter, so `--runtime auto` never pinned Claude Code sessions. A session with no projectDir no longer matches an arbitrary cwd (refuse over guess, the scanner's own rule). No per-runtime default-adapter fallback: `seedDefaults` registers every runtime.

**State:** landed on main, not yet released. Once a release with it is installed, session-close's scan.py can drop the dedicated-build lookup and `~/.local/share/nlm-session-close` can go.

## 2026-10-09 - EmbeddingGemma-2 A/B: stay on nomic + CodeRank; corroboration boost flagged (T504)

**Changes:** Evals made embedder-agnostic so any model can be A/B'd in one command. LongMemEval harness embeds through `buildEmbedder` (the daemon's lane) with one cache file per embed model and records the embedder in the report. `fact-recall-eval` uses `buildEmbedder`, gains `--reembed-facts` (rebuilds the sandbox's fact vectors with the arm's model), `--gold=topic,paraphrase` and `--boost-caps=default,1` scored over one set of vectors; its paraphrase question writer now calls the classifier lane (LiteLLM) and fails loud instead of silently falling back to the topic string when raw Ollama was down. New `scripts/eval/code-embed-ab.ts`: code-lane retrieval over the production exemplar corpus (query = session label, relevant = that session's exemplars). The EmbeddingGemma prompt support used for the trial was reverted: nothing uses it.

**Results (embeddinggemma-2-mxfp8 on oMLX vs production lanes):** LongMemEval-S n=500 semantic R@1 87.8% vs nomic 81.0%, R@5 98.6% vs 95.4%; hybrid identical (96.6%) because session hybrid is keyword-primary. Fact recall, 300 live decision facts, both arms re-embedded on one snapshot, boost off: paraphrase semantic R@1 76.3% vs nomic 87.0%, hybrid 70.3% vs 81.3%; topic semantic 69.3% vs 87.7%. Code lane (1554 exemplars): production-format MRR 0.787 (0.797 with the generic search prompt) vs CodeRank 0.853; code-only tie (0.50 vs 0.49). Speed: gemma ~110 ms/chunk serial, 3x faster than CodeRank in bulk; full corpus re-embed ~3h.

**Decisions:** keep nomic (prose) + CodeRank (code). Gemma's session win is mostly in semantic mode (sessions default to keyword) while its fact loss hits hybrid (the fact default), and facts share the prose lane.

**State:** Corroboration boost (`NLM_FACT_CORROBORATION_BOOST_CAP`, default 2.0) costs fact recall heavily for both models: nomic hybrid paraphrase R@1 27% boosted vs 81% at cap 1. The eval targets one specific fact, so it may undervalue corroborated facts; validating against real recall citations is a follow-up task before retuning.

_Older entries archived in CHANGELOG-2026.md_

## 2026-10-10 - Clef decision-model evaluation tooling and findings (T533)

**Changes:** `scripts/eval/` gains a fail-open Clef client (`lib/clef-client.ts`), stats and panel helpers, `clef-triage.ts` (an importance gate scored against audited labels), `clef-yield.ts` (the gate's cost against stored decisions and facts) and `clef-shadow.ts` (logs what the gate would do on newly ingested sessions). `docs/clef-decision-panel-findings.md` records the results. No product code changed.

**Results:** An importance score under 1.5 skips 28.5% of sessions on 799 random historical sessions and keeps 99.5% of stored decisions and 97.6% of stored facts; on 63 audited held-out sessions it skipped none of the 43 worthwhile ones.

**State:** Landed on main. Nothing in the daemon calls Clef yet and the shadow logger is not scheduled.

**Next:** a flag-gated, fail-open ingest gate (T615). The judge and session-close experiments in the plan were not run.

_Older entries archived in CHANGELOG-2026.md_

## 2026-10-13 - Clef ingest gate and workstream-binding eval (T642, T640)

**Changes:** The daemon can consult Clef before the classifier: `NLM_INGEST_GATE=off|shadow|live` (default off), `NLM_INGEST_GATE_THRESHOLD` (default 1.5). In live mode a session scoring under the threshold is stored and embedded with its adapter label but no extraction, stamped `clef-gate` provenance, and not bound to a workstream. Clef errors fail open to the classifier. The Clef client and the calibrated triage panel moved from `scripts/eval/lib` to `src/llm/clef-client.ts` and `src/core/classifier/triage-panel.ts`. New `scripts/eval/clef-workstream.ts`.

**Results:** Workstream binding with Clef was not adopted: on the 50-row matcher gold it never beat the production namer (13 of 17 correct, 1 false bind) without adding false binds.

**State:** Gate code landed, off by default. Shadow mode is the next step on this install.

**Next:** a week of shadow data, then a live decision with Edward.

## 2026-10-13 - Clef ingest gate tuned on stored-output labels (T644)

**Changes:** The gate asks four more Clef questions in the same call (`gateQuestions()`) and combines the answers with session length in a fitted logistic model (`src/core/classifier/gate-model.ts`, generated `gate-model-params.ts`) that predicts whether the classifier would store anything. `NLM_INGEST_GATE_THRESHOLD` is gone: the threshold is fitted with the model. Shadow lines now log P(stored). New `scripts/eval/clef-gate-collect.ts`, `clef-gate-fit.ts` and `lib/logreg.ts`; `clef-shadow.ts` backfills with the production gate.

**Results:** On held-out sessions the fitted gate beats importance < 1.5 everywhere: historical AUC 0.919 vs 0.863 (facts lost 0.2% vs 1.4%), live 0.714 vs 0.683 (0.5% vs 2.2%), audited 0.966 vs 0.933 with no worthwhile session skipped. It skips fewer sessions (live 4.8%).

**State:** Released in 0.21.15, then rejected on cost the same day: the gate takes 2 to 10 s on every session and only skips short ones the classifier handles in 6 to 15 s; break-even needs about 40% skipped against 4.8% live. `NLM_INGEST_GATE=off` on this install. Verdict in `docs/clef-decision-panel-findings.md`.

**Next:** none for the ingest gate. Further Clef candidates are measured on cost against the call they replace before any tuning.


_Older entries archived in CHANGELOG-2026.md_

## 2026-10-13 - Daemon log faults: daemon stalls, false integrity alert, git noise, codex fork ids, orphaned classify requests (T674)

**Changes:** I7b-1 joins the vec0 shadow table on rowid; its chunk_id column is the storage block, so every vector past block one read as a ghost. Exemplar extraction runs `git show` with piped stderr and `--end-of-options`. The codex adapter takes the session id from the first `session_meta`; forked rollouts replay the parent's after their own and overwrote it. `withTimeout` aborts the work's signal at the deadline and `classify` stops retrying once aborted. `LLMUnreachableError` messages name their cause. Migration 040 adds covering indexes for the dataset session projection and the status integrity checks, and the dataset's stale-alert pass is linear.

**Results:** The embedder "unreachable" failures were the daemon, not the embedder: over 10 minutes every embed answered in under 0.3 s while the daemon's health endpoint stalled for up to 60+ s. Stack samples put the main thread in GET /api/dataset, which read every session body and filtered all sessions per stale entity: 37 to 125 s per UI page load. On a copy of the live database the build now takes 1.9 s plus 0.3 s to serialise 35MB, and the integrity sweep 1 s cold, 87 ms warm. I7b-1 on the live db: 105,352 reported, 4 real. A scheduler timeout used to leave the request running up to 180 s with two retries, matching the bursts of 48 to 157 timeouts.

**State:** Released as 0.21.16 (log faults) and 0.21.17 (dataset stall). `tests/integration/mcp-recall-logging.test.ts` is flaky under full-suite load (passes alone); the Postgres integration tests need a local Postgres. The 64 codex fork files were queued for re-ingest by clearing their adapter_state rows (backup in `~/.nlm/adapter_state-codex-forks-20261013.json`).

**Next:** the dataset build still holds the event loop about 2 s per UI load, enough to time out a concurrent session-start recall (2 s budget); moving it to a worker thread removes that. 4 real I7b-1 orphans have no `doctor --fix` branch.

## 2026-10-15 - Polite classifier client: in-flight cap, re-touch dedupe, per-chunk budget, outage backoff (T720)

**Changes:** Every daemon classifier request goes through one limiter (`NLM_CLASSIFY_MAX_INFLIGHT`, default 1), chunks of an oversized session included; chunks now dispatch through it and each gets its own timeout once it holds a slot, with surviving chunks kept as a partial result. The scheduler hashes the normalized session text per source and skips a resumed source whose text is unchanged. Infrastructure errors (unreachable, reset, DNS, 5xx, timeout) defer the session with 30 s doubling to 10 min backoff, stop the tick, and never count toward the 3-strike ceiling; non-JSON and schema failures still do. `TickReport` gains `deferred`.

**Results:** Tests cover cap 1 and 2 across 3 chunks, a 5-chunk slow client exceeding one chunk's budget, touch-only and noise-append skips, append reclassification, and a 500-then-success recovery.

**State:** The dedupe hash and backoff clocks live in daemon memory, so a restart costs at most one extra classification per grown source. Clearing `adapter_state` rows still forces re-ingest.

**Next:** none.

## 2026-10-16 - Source-grounded SDD retrieval improvement plan (T805)

**Changes:** Added the measurable retrieval specification, ten-task SDD implementation plan and editable architecture diagram. The plan prioritizes source-grounded evaluation, tenant/workstream eligibility, semantic candidate completeness, exact-value ambiguity, shared request budgets and source anchors; optional ranking, evidence deltas and decision-model reranking require measured promotion. Linked from `docs/context-retrieval.md`.

**Results:** Independent critical review's holdout-selection and model-usage/capability findings were accepted, corrected and cleared in scoped re-review. Verified local links, ten ordered tasks/sixty unchecked steps, diagram XML/render and whitespace. No runtime tests or new performance gains are claimed for this documentation-only change.

**State:** Planning only, based on local main `e391597`. Implementation and installed daemon unchanged. Numeric improvement gates are proposed acceptance targets; final holdout stays sealed until preregistered candidate selection is complete. Each implementation task includes spec/code review and the release includes final branch review.

**Next:** Execute Task 1 in its own task worktree/SDD ledger to establish independent evidence-sufficiency and actual-token baselines before optimizing.

## 2026-10-16 - Required retrieval integrity and measured optional no-go (T806)

**Changes:** Tenant/workstream fencing, eligible exact semantic top-k, complete current-value probes, shared request budgets/embedding promises, bounded SQLite read workers, trusted attribution, and nullable literal UTF-16 source anchors with old-writer guards. Optional ranking, deltas and decision-model reranking remain off. Added frozen one-shot diagnostic entry and durable results/rulings.

**Results:** Typecheck/build pass; full suite with real PostgreSQL: 3,278 pass / three pre-existing opt-in live embedder skips. Four stale PG schema expectations fixed after the first full run. Preregistered 55 heldout literal cases: 1→5 sufficient, grouped95% delta interval [0,+19.35] points; six no-answer cases fail both arms. Source audit has zero verified quote/passage contradictions. Exact tokens, primary answer quality and power unavailable: no scientific promotion. Legacy anchor CPU and broad latency gates did not pass; see `docs/memory-retrieval-results.md`.

**State:** Required task reviews and final whole-branch/spec/security review pass; Low A1 is tracked in T810. Local landing is recorded in T806/git. Installed 0.21.17-t730 unchanged; deployment, consistent backup, migration and live MCP canary pending. No provider change, public publish or live database write.

**Next:** Authorized deployment and live canaries after backup/binary preservation; T810 tracks duplicate legacy-body hydration. T527/T679 remain open with measured source evidence.

Session-level log per session protocol. Cap: 10 entries — archive older to `CHANGELOG-YYYY.md` when exceeded.

_Older entries archived in CHANGELOG-2026.md_

## 2026-10-21 - Compact, budgeted MCP session discovery (T937)

**Changes:** `recall_sessions` now returns five compact hits within 8,000 formatted characters by default. Query-selected decisions/open questions, explicit omission counts, source expansion selectors, and scoped continuation cursors replace verbose unbounded hits. The existing ten-candidate retrieval window remains the default; widening it is explicit because it can change ranking. Paging detects changed candidate order and telemetry records only displayed IDs. Reused existing compact `get_session` and lossless transcript paging; no storage, provider, ranking algorithm or fact-recall changes.

**Results:** Typecheck/build and full npm suite pass (3,289 pass, three opt-in tests skipped). JSON/TOON, whole-window traversal, long escaped text, supersedence, cursor binding/change detection, scope-preserving expansions, degradation and actual-returned-ID telemetry are covered. Ten keyword queries against a migrated disposable live-corpus snapshot kept the same top-five IDs; median JSON size fell from 9,253 to about 3,800 characters. Two old responses exceeded 25,000; all new responses fit 8,000. This checks size/order, not independent answer quality or actual tokens. Local code/security review found no remaining issue after correcting the initial wider-window ranking change. No `.agent-quality.yml` is configured; npm CI checks ran directly.

**State:** Source implementation only. The installed 0.21.17 daemon still has the older all-or-nothing guard and schema; it was not changed or migrated. After Edward approved sending the landed diff, independent Muse Spark 1.3 xhigh code/security review returned zero findings. Review evidence is recorded with T937. No public release was made and no live corpus was written.

**Next:** Include this with the existing T803/T806 retrieval release, consistent backup/migration and live canaries. API and measured limits: `docs/context-retrieval.md`.

## 2026-10-27 - Bounded property activation build (T1130)

**Changes:** Separated repository/explicit associations from experimental subject/quote/entity inference. Real source evaluation rejected subject-only ownership, name-bearing quotes about dependencies, and entity references copied from evaluation transcripts. The experimental inference flag defaults off and inference backfill refuses to run unless explicitly enabled. Tightened its quote matching to reject path and identifier fragments.

**State:** Live managed prerelease 0.21.21-property.1, schema 45. Imported 67 canonical properties, six reviewed fact corrections, five explicit session references and one captured-repository reference. Property-aware recall/isolation and repository-origin relevance are enabled; automatic fact ownership, entity-name associations and inference backfill stay disabled (T1142). All four independent review findings were fixed; 3,355 tests and 16 live transport checks pass. Provider configuration is unchanged, normal ingestion resumed, and the pre-attribution DB/config/binary rollback set is verified. Evidence and limits: `docs/plans/2026-10-27-property-activation.md`.

