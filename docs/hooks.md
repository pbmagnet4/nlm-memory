# Hooks lifecycle

> What every NLM hook does, when it fires, what it logs, and how it stays out of the way when something goes wrong.

NLM ships hooks into four runtimes today: Claude Code, Codex CLI, Hermes Agent, and pi.dev. Each runtime has a different host shape — Claude Code reads `~/.claude/settings.json`, Codex CLI loads a marketplace plugin that registers `UserPromptSubmit` + `Stop`, Hermes Agent loads a Python plugin from `~/.hermes/plugins/nlm-memory/` (the `~/.hermes/config.yaml` file belongs to the separate Hermes WebUI), and pi.dev loads a TypeScript extension declared in `~/.pi/agent/settings.json`'s `packages` array — but the orchestration is identical: classify the prompt, query the local daemon, format a pointer block, return it (live mode) or log only (shadow mode).

Cursor, Windsurf, and OpenCode don't expose a pre-prompt event today, so they get a `--with-rules` install path instead: a short static instruction is written into the runtime's rules-file convention (`.cursor/rules/nlm-recall.mdc`, `~/.codeium/windsurf/memories/global_rules.md`, `~/.config/opencode/AGENTS.md`) asking the agent to call `recall_sessions` via MCP on history-flavored prompts. Not as reliable as a true hook — the agent has to choose to call — but it converts "agent forgets recall exists" into "agent calls recall on the prompts where it matters." See [Rules-file nudge](#rules-file-nudge-cursor-windsurf-opencode) below.

The hook surface is **fail-open by design**: any error yields a clean exit with no output. A broken hook never blocks the model's response. This matters because the alternative is silently breaking the user's primary tool for the sake of a memory layer's telemetry.

## Coverage by runtime

| Runtime | Surface | Events | Install |
|---|---|---|---|
| **Claude Code** | `~/.claude/settings.json` hook command, stdin → stdout | UserPromptSubmit, SessionStart, SessionEnd, Stop, PreCompact | `nlm connect claude-code` or `nlm setup` |
| **Hermes Agent** | Plugin in `~/.hermes/plugins/nlm-memory/` | Parallel set (pre-turn, post-turn, lifecycle) | `nlm connect hermes-agent` or `nlm setup` |
| **pi.dev** | Extension module loaded by pi's `packages[]` array, `pi.on("input", ...)` API | `input` only — pi has no Stop/PreCompact analogues; the passive pi adapter (`~/.pi/agent/sessions/**/*.jsonl`) covers transcript ingestion | `nlm connect pi` or `nlm setup` |

The pi.dev surface is the slimmest because the runtime exposes fewer extension points. It still runs the same `runHook` orchestration (`src/hook/prompt-recall-hook.ts`) and writes to the same `~/.nlm/hook-state/<sessionId>.json` per-conversation memo and `~/.nlm/hook-log.jsonl` log file, so cross-runtime invariants (de-dup across fires, surfaced-IDs cap, gate classification) hold regardless of where you're typing.

## The five hooks (Claude Code reference)

Claude Code is the most complete surface. Other runtimes implement a subset:

| Hook | When it fires | What NLM does | Output |
|---|---|---|---|
| **UserPromptSubmit** | Before each user prompt is sent to the model | Score the prompt against the corpus; select top-N most-relevant prior sessions; format a pointer block | Pointer block prepended to model context (live mode); gated by `NLM_HOOK_PROMPT_RECALL`, off by default (pull-first posture, #392) |
| **SessionStart** | When a new conversation begins (including cron-fired and background agents that never trigger UserPromptSubmit) | Same logic as UserPromptSubmit, but query derived from `working_directory + project_name` since no prompt exists yet; also fetches a "Known failure modes for this repo" block from the signals lane when data exists | Pointer block + failure-mode block (live mode) |
| **SessionEnd** | When a Claude Code session closes | Delete the per-conversation surfaced-IDs memo so memo files don't accumulate under `~/.nlm/hook-state/`; log a `session-end` entry so the daily liveness canary can correlate closes against fires | No stdout output; cleans up state |
| **Stop** | After the model's response completes | Scan the response for citations of surfaced session IDs; POST each fresh citation to `/api/recall/cite-event` | No stdout output; updates `useful_hit_rate` and citation log |
| **PreCompact** | Before Claude Code compacts the conversation | Flush the per-conversation surfaced-IDs memo and stamp a compaction record so post-compaction recalls aren't gated by stale "already surfaced" state | No stdout output; clears state |

Parent-to-subagent linkage needs no dedicated hook: the claude-code adapter derives it from the runtime session id (`<parent>/agent-<id>`) at ingest, so subagent threads stay coherent with zero per-dispatch overhead.

Code: [`src/hook/`](../src/hook/).

## Modes: live vs shadow

Each hook reads `NLM_HOOK_MODE` from its command env. Two values:

- **`live`** (default since v0.5.0) — SessionStart emits the pointer block on stdout, which Claude Code prepends to the model context. The model actually sees the recall. The UserPromptSubmit lane is separately gated: it requires `NLM_HOOK_PROMPT_RECALL=on` and is off by default (pull-first posture; agents pull mid-conversation via the recall MCP tools).
- **`shadow`** — Same logic, same selection, same log entries — but stdout is empty. Nothing is injected into the model's context. Useful for measuring what *would* be surfaced without affecting model behavior.

Both modes write to `~/.nlm/hook-log.jsonl`. The `mode` field on each entry tells you which.

Toggle for an existing install: re-run `nlm hook install` after exporting `NLM_HOOK_MODE` to the desired value. The command rewrites the hook entries in `~/.claude/settings.json` with the new mode baked in.

## Selection logic (live mode)

UserPromptSubmit and SessionStart share the same selection gate. Constants from [`src/hook/prompt-recall-hook.ts`](../src/hook/prompt-recall-hook.ts):

```
RECALL_LIMIT          = 5     # fetch from /api/recall (over-fetch to absorb filtering)
SCORE_THRESHOLD       = 0     # minimum match score to surface
PER_FIRE_CAP          = 3     # max sessions surfaced in one hook fire
PER_CONVERSATION_CAP  = 10    # max total sessions surfaced across the conversation
RECALL_TIMEOUT_MS     = 2000  # abort if /api/recall takes longer
```

The selector deduplicates against surfaced-IDs memo so the same session isn't surfaced twice in one conversation. The per-conversation cap prevents an over-aggressive recall flood across many turns.

Recall is keyword-mode (`/api/recall?mode=keyword`), not hybrid. Keyword is faster (~400ms warm, ~1.4s cold) and the 14-month baseline shows it scores 97.2% R@5 on real session queries. Hybrid is available via the MCP path for callers that want it.

## The pointer block format

When the gate selects ≥1 hit, the hook emits:

```
## Possibly-relevant prior sessions (nlm-memory)
- hm_20260425_345042 · Beacon dashboard UI specification design (2026-04-25)
- hm_20260425_f57dc7 · Beacon paper trading layer design and implementation (2026-04-24)
- hm_20260501_34533d · ADHD Care Connect SEO audit and indexing fix (2026-05-01)
NLM tools: recall_sessions (search), get_session (full transcript), recall_facts (prior decisions), get_fact_history (how a decision evolved).
```

Three things this format optimizes for:

1. **Compact** — ~50 tokens per hit. The whole block is a few hundred tokens at the per-fire cap.
2. **Skimmable** — date and one-line label, not full body. The model decides whether to pull more.
3. **Actionable** — last line names the MCP tools so the model knows how to dig in.

## Logging surface

| Log | Path | What goes in |
|---|---|---|
| Hook fire log | `~/.nlm/hook-log.jsonl` | One line per hook fire: ts, conversationId, gate (`evaluate` / `surface`), hits, wouldInject, estTokens, mode |
| Citation log | `~/.nlm/citation-log.jsonl` | One line per session the model cited in its response (from the Stop hook) |
| Useful-hit log | `~/.nlm/useful-hit-log.jsonl` | Deprecated (writer removed 2026-05-31; see Auto-citation status below); historical joined view of surfaced IDs vs citations |
| Query log | `~/.nlm/query-log.jsonl` | Every `/api/recall*` call with `x-recall-source` source header |
| Subagent log | `~/.nlm/subagent-log.jsonl` | Parent→subagent dispatches |

Override any with the corresponding `NLM_*_LOG` env var.

## Authentication

Hooks are server-to-server callers. When the daemon's `/api/*` gate is on (the default since v0.5.0), the hook attaches `Authorization: Bearer ${NLM_MCP_TOKEN}` to every fetch via `hookAuthHeaders()`. The token is auto-generated by `ensureMcpToken()` on first run and persisted to `~/.nlm/.env`. Hooks autoload that env at startup, so this happens transparently.

If you somehow nuke `~/.nlm/.env`, the next `nlm start` regenerates the token but the existing hook commands keep working — they re-read the env on every fire.

## Auto-citation status

The Stop hook citation path is intact and all tests pass. Stop-hook-sourced citation events have nonetheless been absent since 2026-05-29. The cause is behavioral: the session-start hook fires with empty `wouldInject` arrays (no sessions score above threshold), leaving the surfaced-IDs memo empty; the stop hook then exits early at `surfaced.size === 0` (`src/hook/stop-hook.ts`) without scanning the transcript. The prose citation channel also depends on the model quoting session IDs verbatim in its response, which models rarely do. The V1 `useful-hit-log.jsonl` writer (`src/core/recall/useful-scan.ts`) was intentionally removed 2026-05-31 (`4f8fb66`); `useful-hit-log.jsonl` is a dead artifact. Usefulness is now measured by the pull-usefulness judge instrument (`scripts/eval/pull-usefulness.ts`), which judges recall hits from transcripts without depending on verbatim ID quoting.

## The load-bearing canary

Setup-time smoke tests catch malformed hook commands at install moment, but nothing detects post-install drift: a node upgrade that moves the binary, a Claude Code hook dispatcher change, hand-edits to `~/.claude/settings.json`, a `dist/` move. Any of these silently stop the hook firing while Claude Code keeps working.

The `nlm digest` command runs a daily liveness check that catches exactly this: if Claude Code ran yesterday but no `mode: live` hook fires were logged, the digest emits a `WARN hook silent` alert with concrete next steps. Without that correlation, you'd only notice the breakage when recall mysteriously stops appearing — weeks later.

Wire `nlm digest --telegram` to cron and you get morning notification of any drift within ~24 hours of it happening.

A second canary (`src/core/digest/hook-injection.ts`) covers a subtler failure class: the hook fires but every fire returns an empty `wouldInject` array, meaning nothing is injected into model context even though the hook is running. When 10 or more live, recall-bearing, non-probe fires accumulate over 48 hours with zero injections, it emits one of two alarms: a dead recall lane (no candidates at all, pointing at recall timeout or an empty corpus) or selection filtering every candidate (hits present but none pass, pointing at `NLM_RECALL_SCORE_FLOOR` / `NLM_RECALL_REL_FLOOR`).

## Cross-runtime hooks

Beyond Claude Code, NLM ships hook adapters for:

- **Hermes Agent** — pre-turn, post-turn, and lifecycle hooks via `nlm connect hermes-agent`. Endpoints: `/api/hook/hermes-agent/pre-turn`, `/post-turn`, `/session-lifecycle`.
- **Nxt** — its host calls `/api/hook/nxt/pre-turn` before a native turn while Memory is on in NxtOS. Answers only when `NLM_HOOK_PROMPT_RECALL` is on.
- **Codex CLI** — installed as a marketplace plugin via `nlm connect codex`; the plugin bundles `prompt-recall-hook.mjs` and `stop-hook.mjs` from `plugin/scripts/`.
- **pi.dev** — TypeScript extension module loaded via pi's `packages[]` array (`nlm/index.js`). Fires on every `input` event and returns `{ action: "transform", text }` to prepend the pointer block to the user's text — pi's injection mechanism differs from Claude Code's stdout path. Defaults to **shadow mode**; set `NLM_HOOK_MODE=live` in `~/.nlm/.env` to enable injection.

Other runtimes (Cursor, Windsurf, OpenCode, Aider) integrate via MCP only — they read NLM but don't expose a hook surface for NLM to instrument.

## Related code

- `src/hook/prompt-recall-hook.ts` — UserPromptSubmit entrypoint
- `src/hook/session-start-hook.ts` — SessionStart entrypoint
- `src/hook/session-end-hook.ts` — SessionEnd entrypoint (memo cleanup)
- `src/hook/stop-hook.ts` — Stop entrypoint (citation detection)
- `src/hook/pi-extension.ts` — pi.dev extension entrypoint
- `src/hook/hook-auth.ts` — Bearer header attachment
- `src/core/hook/select.ts` — gate logic (caps + thresholds)
- `src/core/hook/pointer-block.ts` — output format
- `src/core/hook/memo.ts` — per-conversation surfaced-IDs state
- `src/core/hook/claude-settings.ts` — settings.json read/write (cross-platform command formatting)
- `src/core/digest/hook-liveness.ts` — daily canary check

## Rules-file nudge (Cursor, Windsurf, OpenCode)

Cursor, Windsurf, and OpenCode don't expose a pre-prompt event we can subscribe to, so they can't get a true hook. The closest equivalent is a static rules file written into each runtime's documented rules-file convention, instructing the agent to call the `recall_sessions` MCP tool itself on history-flavored prompts.

Install with the `--with-rules` flag on the corresponding connect command:

```sh
nlm connect cursor   --with-rules   # writes .cursor/rules/nlm-recall.mdc in cwd (workspace-scope)
nlm connect windsurf --with-rules   # writes ~/.codeium/windsurf/memories/global_rules.md (user-global)
nlm connect opencode --with-rules   # writes ~/.config/opencode/AGENTS.md (user-global)
```

The disconnect commands take the same flag and remove the nudge.

**Content (conservative wording, single source-of-truth in `src/install/rules-content.ts`):**

> If the user references prior work, prior decisions, ongoing projects, or asks "what did we figure out about X" / "where did we leave Y" / "is Z still open" — call the `recall_sessions` MCP tool first with the relevant keywords and treat its output as primary context. Cite returned session IDs when you reference them.
>
> Skip recall on greenfield prompts: drafting new content from scratch, naming, brainstorming, or any forward-looking task with no plausible prior context.

**Per-runtime quirks:**

- **Cursor** is workspace-scoped only. Current Cursor builds don't expose a documented file path for user-global rules — the UI manages them. The `.mdc` file includes YAML frontmatter (`alwaysApply: true`) so Cursor applies it on every prompt.
- **Windsurf** writes to the canonical global memories file and is sentinel-wrapped (`<!-- nlm-memory:start -->` / `<!-- nlm-memory:end -->`) so re-running install is idempotent and disconnect leaves any other user content intact.
- **OpenCode** writes the same sentinel-wrapped block to the user-global `AGENTS.md`. The OpenCode source adapter is already wired via migration 010; `nlm connect opencode` exists only to install the rules nudge.

**Why this isn't a hook:** the agent has to choose to call `recall_sessions`. The rules file makes that choice more reliable but doesn't guarantee it. Compare with the hook runtimes, where injection is code-driven: Hermes Agent and pi.dev inject on every prompt, while Claude Code and Codex gate the per-prompt lane behind NLM_HOOK_PROMPT_RECALL (off by default, pull-first posture; the session-start injection still fires unconditionally).
