#!/usr/bin/env node

// src/hook/session-start-hook.ts
import { execFileSync } from "node:child_process";

// src/core/hook/hook-log.ts
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

// src/core/tenancy/tenant-state-path.ts
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

// src/core/tenancy/default-team.ts
var DEFAULT_TEAM_ID = "team_local";

// src/core/tenancy/tenant-state-path.ts
var TENANTS_DIRNAME = "tenants";
var SAFE_TENANT_ID = /^[A-Za-z0-9_-]+$/;
function sanitizeTenantId(tenantId) {
  if (SAFE_TENANT_ID.test(tenantId)) return tenantId;
  const sanitized = tenantId.replace(/[^A-Za-z0-9_-]/g, "_") || "unknown";
  const hash = createHash("sha256").update(tenantId).digest("hex").slice(0, 8);
  return `${sanitized}_${hash}`;
}
function stateRoot() {
  return process.env["NLM_STATE_ROOT"] || join(homedir(), ".nlm");
}
function tenantStatePath(tenantId, ...segments) {
  const base = stateRoot();
  if (tenantId === DEFAULT_TEAM_ID) return join(base, ...segments);
  return join(base, TENANTS_DIRNAME, sanitizeTenantId(tenantId), ...segments);
}

// package.json
var package_default = {
  name: "nlm-memory",
  version: "0.21.21-rc.12",
  description: "Local-first memory for AI agents across tools, sessions and projects.",
  type: "module",
  license: "Apache-2.0",
  engines: {
    node: ">=22.0.0"
  },
  repository: {
    type: "git",
    url: "git+https://github.com/pbmagnet4/nlm-memory.git"
  },
  homepage: "https://github.com/pbmagnet4/nlm-memory#readme",
  bugs: {
    url: "https://github.com/pbmagnet4/nlm-memory/issues"
  },
  keywords: [
    "ai",
    "memory",
    "mcp",
    "claude-code",
    "codex",
    "hermes",
    "local-first",
    "recall",
    "session-memory"
  ],
  files: [
    "dist",
    "migrations",
    "fixtures",
    "templates",
    "plugin",
    "plugin-hermes-agent",
    "nlm",
    "assets",
    "LICENSE",
    "README.md"
  ],
  bin: {
    nlm: "dist/cli/nlm.js"
  },
  scripts: {
    dev: "tsx watch src/cli/nlm.ts start",
    start: "node dist/cli/nlm.js start",
    "build:server": "tsc -p tsconfig.json && tsc-alias -p tsconfig.json",
    "build:ui": "vite build --config src/ui/vite.config.ts",
    "build:codex-plugin": "node scripts/build-codex-plugin.mjs",
    "verify:codex-release": "node scripts/verify-codex-release.mjs",
    build: "npm run build:server && npm run build:ui && npm run build:codex-plugin",
    prepare: "[ -d src ] && npm run build || true",
    "ui:dev": "vite --config src/ui/vite.config.ts",
    test: "vitest run",
    "test:watch": "vitest",
    "test:unit": "vitest run tests/unit",
    "test:integration": "vitest run tests/integration",
    "test:pg": "vitest run .pg.test.ts --test-timeout=20000",
    typecheck: "tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json && tsc -p tsconfig.scripts.json",
    "gen:voice-rules-schema": "tsx scripts/gen-voice-rules-schema.ts",
    "bench:longmemeval": "tsx scripts/longmemeval/run-harness.ts",
    "bench:classifier": "tsx scripts/longmemeval/run-harness.ts --classifier",
    "bench:compare": "tsx scripts/longmemeval/compare-classifiers.ts",
    "eval:snapshot": "tsx scripts/eval/snapshot.ts",
    "eval:harness": "tsx scripts/eval/harness.ts",
    "eval:signals": "tsx scripts/eval/signals-eval.ts",
    "eval:classifier": "tsx scripts/eval/classifier-eval.ts",
    "eval:fact-recall": "tsx scripts/eval/fact-recall-eval.ts",
    "eval:dream": "tsx scripts/eval/dream-eval.ts",
    "eval:recall-impact-replay": "tsx scripts/eval/recall-impact-replay.ts",
    "eval:load-replay": "tsx scripts/eval/load-replay.ts",
    "eval:code-exemplar": "tsx scripts/eval/code-exemplar-eval.ts",
    "eval:reranker": "tsx scripts/eval/reranker-ablation.ts",
    "eval:floor": "tsx scripts/eval/floor-calibration.ts",
    "eval:matcher": "tsx scripts/eval/tune-matcher.ts",
    "eval:naming": "tsx scripts/eval/tune-naming.ts",
    "eval:rederiv-sample": "tsx scripts/eval/re-derivation-sample.ts",
    "eval:rederiv-label": "tsx scripts/eval/re-derivation-label.ts",
    "eval:rederiv-calibrate": "tsx scripts/eval/re-derivation-calibrate.ts",
    "eval:fact-judge-replay": "tsx scripts/eval/fact-judge-replay.ts",
    "eval:fact-judge-label": "tsx scripts/eval/fact-judge-label.ts",
    "eval:fact-class-replay": "tsx scripts/eval/fact-class-replay.ts",
    "eval:property-holdout-freeze": "tsx scripts/eval/property-holdout-freeze.ts",
    "eval:property-holdout-draw": "tsx scripts/eval/property-holdout-draw.ts",
    "eval:property-holdout-label": "tsx scripts/eval/property-holdout-label.ts",
    "eval:property-holdout-l2": "tsx scripts/eval/property-holdout-l2.ts",
    "eval:property-holdout-score": "tsx scripts/eval/property-holdout-score.ts",
    "demo:memory": "tsx scripts/demo/project-memory.ts",
    "check:bundles": "node scripts/build-codex-plugin.mjs --check"
  },
  dependencies: {
    "@clack/prompts": "^1.4.0",
    "@hono/node-server": "^2.0.3",
    "@huggingface/transformers": "4.2.0",
    "@modelcontextprotocol/sdk": "^1.29.0",
    "@toon-format/toon": "^2.3.0",
    "better-sqlite3": "^13.2.0",
    commander: "^15.0.0",
    hono: "^4.6.0",
    pg: "^8.21.0",
    pgvector: "^0.3.0",
    "sqlite-vec": "^0.1.6",
    yaml: "^2.9.0",
    zod: "^4.4.3"
  },
  devDependencies: {
    "@types/better-sqlite3": "^7.6.13",
    "@types/node": "^22.10.0",
    "@types/pg": "^8.20.0",
    "@types/react": "^19.2.17",
    "@types/react-dom": "^19.2.3",
    "@vitejs/plugin-react": "^6.0.2",
    esbuild: "^0.28.0",
    react: "^19.2.7",
    "react-dom": "^19.2.7",
    "react-router-dom": "^6.30.3",
    "tsc-alias": "^1.8.17",
    tsx: "^4.19.0",
    typescript: "^6.0.3",
    vite: "^8.0.16",
    vitest: "^4.1.8"
  }
};

// src/shared/version.ts
var NLM_VERSION = package_default.version;

// src/core/hook/hook-log.ts
function logPath(tenantId) {
  if (tenantId === DEFAULT_TEAM_ID) {
    return process.env["NLM_HOOK_LOG"] ?? tenantStatePath(tenantId, "hook-log.jsonl");
  }
  return tenantStatePath(tenantId, "hook-log.jsonl");
}
function appendHookLog(tenantId, entry) {
  try {
    const path = logPath(tenantId);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ ...entry, v: NLM_VERSION })}
`, "utf8");
  } catch {
  }
}

// src/core/hook/memo.ts
import {
  existsSync,
  mkdirSync as mkdirSync2,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { join as join2 } from "node:path";
function stateDir(tenantId) {
  if (tenantId === DEFAULT_TEAM_ID) {
    return process.env["NLM_HOOK_STATE_DIR"] ?? tenantStatePath(tenantId, "hook-state");
  }
  return tenantStatePath(tenantId, "hook-state");
}
function memoPath(tenantId, conversationId) {
  const safe = conversationId.replace(/[^A-Za-z0-9_-]/g, "_") || "unknown";
  return join2(stateDir(tenantId), `${safe}.json`);
}
function loadSurfaced(tenantId, conversationId) {
  try {
    const path = memoPath(tenantId, conversationId);
    if (!existsSync(path)) return /* @__PURE__ */ new Set();
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed)) return /* @__PURE__ */ new Set();
    return new Set(parsed.filter((x) => typeof x === "string"));
  } catch {
    return /* @__PURE__ */ new Set();
  }
}
function recordSurfaced(tenantId, conversationId, ids) {
  try {
    const merged = loadSurfaced(tenantId, conversationId);
    for (const id of ids) merged.add(id);
    mkdirSync2(stateDir(tenantId), { recursive: true });
    writeFileSync(memoPath(tenantId, conversationId), JSON.stringify([...merged]), "utf8");
  } catch {
  }
}

// src/core/hook/pointer-block.ts
function truncateSummary(s, max = 200) {
  if (s.length <= max) return s;
  const window = s.slice(0, max);
  const last = window[window.length - 1];
  if ((last === "." || last === "!" || last === "?") && window.length - 1 >= 60) {
    return window;
  }
  for (let i = window.length - 2; i >= 60; i--) {
    const c = window[i];
    if ((c === "." || c === "!" || c === "?") && window[i + 1] === " ") {
      return s.slice(0, i + 1);
    }
  }
  for (let i = window.length - 1; i >= 60; i--) {
    if (window[i] === " ") {
      return s.slice(0, i) + " ...";
    }
  }
  return window + " ...";
}
function formatPointerBlock(hits, facts = [], exemplars = [], concepts = []) {
  if (hits.length === 0 && facts.length === 0 && exemplars.length === 0 && concepts.length === 0) return "";
  const out = [];
  if (hits.length > 0) {
    out.push("## Possibly-relevant prior sessions (nlm-memory)");
    for (const h of hits) {
      const datePart = h.startedAt.slice(0, 10);
      if (h.summary) {
        out.push(`- ${h.id} \xB7 ${h.label} (${datePart}) \u2014 ${truncateSummary(h.summary)}`);
      } else {
        out.push(`- ${h.id} \xB7 ${h.label} (${datePart})`);
      }
    }
  }
  if (facts.length > 0) {
    if (out.length > 0) out.push("");
    out.push("## Known facts about top entities");
    for (const f of facts) {
      const tag = f.corroborationCount > 1 ? ` [${f.corroborationCount} sessions]` : "";
      out.push(`- ${f.property ? `[${f.property}] ` : ""}${f.subject} ${f.predicate}: ${f.value}${tag}`);
    }
  }
  if (exemplars.length > 0) {
    if (out.length > 0) out.push("");
    out.push("## Related code exemplars (nlm-memory)");
    for (const e of exemplars) {
      const langPart = e.lang ? `${e.lang} \xB7 ` : "";
      out.push(`- [${e.outcome}] ${langPart}${e.repo} - ${truncateSummary(e.taskContext)}`);
    }
  }
  if (concepts.length > 0) {
    if (out.length > 0) out.push("");
    out.push("## Learning state (nlm-memory)");
    for (const c of concepts) {
      const n = c.attemptCount === 1 ? "1 attempt" : `${c.attemptCount} attempts`;
      out.push(`- [${c.status}] ${c.concept} (${n})`);
    }
    const nextSteps = [...new Set(concepts.map((c) => c.nextStep).filter((s) => !!s))].slice(0, 2);
    for (const next of nextSteps) {
      out.push(`Next: ${truncateSummary(next, 120)}`);
    }
  }
  const tools = exemplars.length > 0 ? "NLM tools: recall_context (compact facts and evidence), get_session (targeted source context), recall_sessions (session search), recall_facts (structured lookup), get_fact_history (how a decision evolved), recall_code (pull the full code for a related exemplar), learner_summary (concept mastery + next step)." : "NLM tools: recall_context (compact facts and evidence), get_session (targeted source context), recall_sessions (session search), recall_facts (structured lookup), get_fact_history (how a decision evolved), learner_summary (concept mastery + next step).";
  out.push(tools);
  return out.join("\n");
}

// src/core/hook/select.ts
function medianScore(hits) {
  if (hits.length === 0) return 0;
  const sorted = hits.map((h) => h.matchScore).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
function selectHits(params) {
  const { hits, surfaced, scoreThreshold: scoreThreshold2, perFireCap, perConversationCap, relativeFloor: relativeFloor2 = 0 } = params;
  const relCut = relativeFloor2 > 0 ? relativeFloor2 * medianScore(hits) : 0;
  const eligible = hits.filter(
    (h) => h.matchScore >= scoreThreshold2 && h.matchScore >= relCut && !surfaced.has(h.id)
  );
  const budget = Math.max(0, perConversationCap - surfaced.size);
  const limit = Math.min(perFireCap, budget);
  return eligible.slice(0, limit);
}

// src/llm/env-autoload.ts
import { readFileSync as readFileSync2, existsSync as existsSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { resolve } from "node:path";
var DEFAULT_SEARCH_PATHS = [
  "~/.nlm/.env",
  "./.env",
  "../.env",
  "../../.env"
];
function expandHome(p) {
  if (p.startsWith("~/")) return resolve(homedir2(), p.slice(2));
  return p;
}
function autoloadEnv(extraPaths = []) {
  const loaded = [];
  const paths = [...DEFAULT_SEARCH_PATHS, ...extraPaths];
  for (const raw of paths) {
    const path = expandHome(raw);
    if (!existsSync2(path)) continue;
    try {
      const content = readFileSync2(path, "utf8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
        const eq = trimmed.indexOf("=");
        const key = trimmed.slice(0, eq).trim();
        let value = trimmed.slice(eq + 1).trim();
        if (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'")) {
          value = value.slice(1, -1);
        }
        if (key && process.env[key] === void 0) {
          process.env[key] = value;
        }
      }
      loaded.push(path);
    } catch {
      continue;
    }
  }
  return loaded;
}

// src/hook/hook-auth.ts
function hookAuthHeaders(extra = {}) {
  const token = process.env["NLM_MCP_TOKEN"];
  if (!token) return { ...extra };
  return { ...extra, authorization: `Bearer ${token}` };
}

// src/hook/score-floor.ts
function parseScoreFloor(raw) {
  if (raw === void 0) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}
function parseRelativeFloor(raw, fallback) {
  if (raw === void 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

// src/core/hook/query-extract.ts
var STOPWORDS = /* @__PURE__ */ new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "could",
  "should",
  "may",
  "might",
  "shall",
  "can",
  "dare",
  "ought",
  "yes",
  "no",
  "not",
  "please",
  "thank",
  "thanks",
  "ok",
  "okay",
  "i",
  "me",
  "my",
  "we",
  "us",
  "our",
  "you",
  "your",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "and",
  "or",
  "but",
  "if",
  "so",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "for",
  "from",
  "with",
  "about",
  "into",
  "through",
  "during",
  "before",
  "after",
  "above",
  "below",
  "up",
  "down",
  "out",
  "off",
  "over",
  "under",
  "again",
  "further",
  "then",
  "once",
  "here",
  "there",
  "when",
  "where",
  "why",
  "how",
  "all",
  "both",
  "each",
  "few",
  "more",
  "most",
  "other",
  "some",
  "such",
  "than",
  "too",
  "very",
  "just",
  "now",
  "also",
  "get",
  "let",
  "what",
  "which",
  "who",
  "whom",
  "whose",
  "any",
  "much",
  "many",
  "sounds",
  "good",
  "great",
  "sure",
  "right",
  "well",
  "done",
  "nice",
  "cool",
  "perfect",
  "exactly",
  "proceed",
  "continue",
  "go",
  "ahead",
  "next",
  "help"
]);
var MIN_CONTENT_WORDS = 2;
var MIN_WORD_LEN = 3;
var SYSTEM_MESSAGE_PREFIX = /^<(task-notification|command-name|command-message|command-args|local-command-stdout|local-command-caveat|output-file|system-reminder)\b/;
function extractRecallQuery(prompt) {
  if (SYSTEM_MESSAGE_PREFIX.test(prompt.trim())) return null;
  const tokens = prompt.trim().split(/\s+/).map((t) => t.replace(/^[^\w-]+|[^\w-]+$/g, "")).filter((t) => t.length >= MIN_WORD_LEN);
  const contentWords = tokens.filter((t) => !STOPWORDS.has(t.toLowerCase()));
  if (contentWords.length < MIN_CONTENT_WORDS) return null;
  return contentWords.join(" ");
}

// src/hook/hook-helpers.ts
import { appendFileSync as appendFileSync2, mkdirSync as mkdirSync3, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  let resolved;
  try {
    resolved = realpathSync(argv1);
  } catch {
    return false;
  }
  return metaUrl === pathToFileURL(resolved).href;
}
function readStdin() {
  return new Promise((resolve2) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => data += chunk);
    process.stdin.on("end", () => resolve2(data));
    process.stdin.on("error", () => resolve2(data));
  });
}
async function fetchWithTimeout(url, init, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
function hookModeFromEnv() {
  return process.env["NLM_HOOK_MODE"] === "live" ? "live" : "shadow";
}

// src/shared/net.ts
var DEFAULT_NLM_PORT = "3940";

// src/hook/recall-over-http.ts
var RECALL_LIMIT = 5;
function parseRecallTimeout(raw) {
  if (raw === void 0) return 4e3;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 4e3;
}
function recallTimeoutMs() {
  return parseRecallTimeout(process.env["NLM_HOOK_RECALL_TIMEOUT_MS"]);
}
var emptyResult = (outcome) => ({
  hits: [],
  facts: [],
  exemplars: [],
  concepts: [],
  outcome
});
async function recallOverHttp(prompt, runtime, conversationId, mode = "keyword", source = "hook") {
  const query = extractRecallQuery(prompt);
  if (query === null) return emptyResult("skipped");
  const portValue = process.env["NLM_PORT"] ?? DEFAULT_NLM_PORT;
  const url = (
    // 127.0.0.1, not localhost: each hook is a fresh process with no connection
    // reuse, and Node resolves localhost to IPv6 ::1 first — a measured ~50-300ms
    // per-fire connect penalty vs ~3ms on the explicit IPv4 loopback.
    `http://127.0.0.1:${portValue}/api/recall?q=${encodeURIComponent(query)}&mode=${mode}&limit=${RECALL_LIMIT}&withFacts=true&withExemplars=true&withConcepts=true` + (conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : "")
  );
  try {
    const extra = { "x-recall-source": source };
    if (runtime) extra["x-recall-runtime"] = runtime;
    const res = await fetchWithTimeout(url, { headers: hookAuthHeaders(extra) }, recallTimeoutMs());
    if (!res.ok) return emptyResult("http-error");
    let body;
    try {
      body = await res.json();
    } catch {
      return emptyResult("http-error");
    }
    const hits = (body.results ?? []).map((r) => ({
      id: r.id,
      label: r.label,
      startedAt: r.startedAt,
      matchScore: r.matchScore,
      ...r.summary !== void 0 ? { summary: r.summary } : {}
    }));
    const facts = (body.relatedFacts ?? []).map((f) => ({
      ...f.property ? { property: f.property } : {},
      subject: f.subject,
      predicate: f.predicate,
      value: f.value,
      corroborationCount: f.corroborationCount
    }));
    const exemplars = (body.relatedExemplars ?? []).map((e) => ({
      outcome: e.outcome,
      lang: e.lang,
      repo: e.repo,
      taskContext: e.taskContext
    }));
    const concepts = (body.relatedConcepts ?? []).map((c) => ({
      concept: c.concept,
      status: c.status,
      attemptCount: c.attemptCount,
      nextStep: c.nextStep
    }));
    return { hits, facts, exemplars, concepts, outcome: "ok" };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return emptyResult(aborted ? "timeout" : "unreachable");
  }
}

// src/hook/session-start-hook.ts
var scoreThreshold = () => parseScoreFloor(process.env["NLM_RECALL_SCORE_FLOOR"]);
var relativeFloor = () => parseRelativeFloor(process.env["NLM_RECALL_REL_FLOOR"], 0.9);
var PER_FIRE_CAP = 3;
var PER_CONVERSATION_CAP = 10;
var RECALL_TIMEOUT_MS = 2e3;
async function runHook(input, deps) {
  let hits = [];
  let recallOutcome = "unreachable";
  const recallStart = performance.now();
  try {
    const fetched = await deps.recall(input.query, input.conversationId);
    hits = fetched.hits;
    recallOutcome = fetched.outcome;
  } catch {
    hits = [];
  }
  const latencyMs = Math.round(performance.now() - recallStart);
  const surfaced = loadSurfaced(DEFAULT_TEAM_ID, input.conversationId);
  const selected = selectHits({
    hits,
    surfaced,
    scoreThreshold: scoreThreshold(),
    relativeFloor: relativeFloor(),
    perFireCap: PER_FIRE_CAP,
    perConversationCap: PER_CONVERSATION_CAP
  });
  const block = formatPointerBlock(selected);
  const estTokens = Math.ceil(block.length / 4);
  appendHookLog(DEFAULT_TEAM_ID, {
    ts: (/* @__PURE__ */ new Date()).toISOString(),
    conversationId: input.conversationId,
    promptPreview: input.query,
    gate: "evaluate",
    hits: hits.map((h) => ({ id: h.id, score: h.matchScore })),
    wouldInject: selected.map((h) => h.id),
    estTokens,
    mode: deps.mode,
    recallOutcome,
    ...recallOutcome === "ok" ? { latencyMs } : {}
  });
  if (deps.mode === "live" && selected.length > 0) {
    recordSurfaced(DEFAULT_TEAM_ID, input.conversationId, selected.map((h) => h.id));
    return block;
  }
  return "";
}
function composeSessionStartOutput(failureModeBlock, recallBlock) {
  return [failureModeBlock, recallBlock].filter((s) => s.length > 0).join("\n\n");
}
async function fetchFailureModeBlock(repo) {
  if (!repo) return "";
  const portValue = process.env["NLM_PORT"] ?? DEFAULT_NLM_PORT;
  const url = `http://127.0.0.1:${portValue}/api/signals/failure-modes?repo=${encodeURIComponent(repo)}`;
  try {
    const res = await fetchWithTimeout(url, {
      headers: hookAuthHeaders({ "x-recall-source": "session-start-hook" })
    }, RECALL_TIMEOUT_MS);
    if (!res.ok) return "";
    const body = await res.json();
    return typeof body.block === "string" ? body.block : "";
  } catch {
    return "";
  }
}
var GIT_TIMEOUT_MS = 300;
var RECENT_COMMITS = 3;
function git(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return "";
  }
}
function readGitContext(workingDirectory) {
  if (!workingDirectory) return "";
  const branch = git(workingDirectory, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const subjects = git(workingDirectory, ["log", `-${RECENT_COMMITS}`, "--format=%s"]);
  const branchWords = branch === "HEAD" ? "" : branch.replace(/[/_-]+/g, " ");
  return [branchWords, subjects.replace(/\n/g, " ")].filter(Boolean).join(" ");
}
function buildQuery(workingDirectory, projectName, gitContext) {
  const dirTail = workingDirectory.split("/").filter(Boolean).at(-1) ?? "";
  const parts = [dirTail, projectName, gitContext].filter(Boolean);
  return parts.join(" ").trim() || "session start";
}
async function main() {
  try {
    autoloadEnv();
    const raw = await readStdin();
    const payload = JSON.parse(raw);
    const conversationId = typeof payload.session_id === "string" ? payload.session_id : "unknown";
    const workingDirectory = typeof payload.cwd === "string" ? payload.cwd : typeof payload.working_directory === "string" ? payload.working_directory : "";
    const projectName = typeof payload.project_name === "string" ? payload.project_name : "";
    const query = buildQuery(workingDirectory, projectName, readGitContext(workingDirectory));
    const mode = hookModeFromEnv();
    const [out, failureModes] = await Promise.all([
      runHook(
        { conversationId, query },
        {
          mode,
          recall: async (q, cid) => {
            const r = await recallOverHttp(
              q,
              "claude-code",
              cid === "unknown" ? void 0 : cid,
              "hybrid",
              "session-start-hook"
            );
            return { hits: r.hits, outcome: r.outcome };
          }
        }
      ),
      mode === "live" ? fetchFailureModeBlock(workingDirectory) : Promise.resolve("")
    ]);
    const combined = composeSessionStartOutput(failureModes, out);
    if (combined) process.stdout.write(combined);
  } catch {
  }
}
if (isMainModule(import.meta.url, process.argv[1])) {
  void main();
}
export {
  buildQuery,
  composeSessionStartOutput,
  readGitContext,
  runHook
};
