// src/llm/env-autoload.ts
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
var DEFAULT_SEARCH_PATHS = [
  "~/.nlm/.env",
  "./.env",
  "../.env",
  "../../.env"
];
function expandHome(p) {
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}
function autoloadEnv(extraPaths = []) {
  const loaded = [];
  const paths = [...DEFAULT_SEARCH_PATHS, ...extraPaths];
  for (const raw of paths) {
    const path = expandHome(raw);
    if (!existsSync(path)) continue;
    try {
      const content = readFileSync(path, "utf8");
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
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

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

// src/hook/hook-helpers.ts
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

// src/core/hook/gate.ts
var LEADING_FILLER = /^(please|can you|could you|would you|will you|i need you to|i'd like you to|i want you to|i would like you to|help me|let's|lets|hey|ok|okay)\b[\s,]*/i;
var GENERATIVE_OPENER = /^(write|draft|create|compose|generate|brainstorm|design|outline|sketch|invent|rename|come up with)\b/i;
var HARNESS_TAGS = [
  "ide_selection",
  "ide_opened_file",
  "ide_closed_file",
  "ide_diagnostics",
  "ide_recently_modified_file",
  "task-notification",
  "system-reminder",
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "local-command-stderr"
];
var HARNESS_BLOCK = new RegExp(
  `<(${HARNESS_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?(?:</\\1>|$)`,
  "gi"
);
var ACK_ONLY = /^(yes|yep|yeah|sure|ok|okay|k|thanks|thank you|ty|done|nice|cool|great|perfect|continue|next|go|go ahead|do it|yes please|sounds good|good|got it|right|correct)\W*$/i;
function contentWordCount(s) {
  const m = s.match(/[A-Za-z0-9]{2,}/g);
  return m ? m.length : 0;
}
var ENVELOPE_OPEN = /^<paseo-system(?=[\s>])([^>]*)>([\s\S]*)$/;
var ENVELOPE_KIND = /\bkind="([^"]*)"/;
var ENVELOPE_CLOSE = /\s*<\/paseo-system>\s*$/;
function unwrapAgentEnvelope(prompt) {
  const opened = ENVELOPE_OPEN.exec(prompt.trimStart());
  if (!opened) return { kind: null, text: prompt };
  const kind = ENVELOPE_KIND.exec(opened[1])?.[1] ?? null;
  return { kind, text: opened[2].replace(ENVELOPE_CLOSE, "").trim() };
}
function classifyPrompt(prompt) {
  let p = prompt.replace(HARNESS_BLOCK, " ").replace(/\s+/g, " ").trim();
  if (contentWordCount(p) === 0) return "skip";
  if (ACK_ONLY.test(p)) return "skip";
  for (let i = 0; i < 3 && LEADING_FILLER.test(p); i++) {
    p = p.replace(LEADING_FILLER, "");
  }
  p = p.trim();
  if (contentWordCount(p) === 0) return "skip";
  return GENERATIVE_OPENER.test(p) ? "generative" : "evaluate";
}

// src/hook/recent-context.ts
import { closeSync, existsSync as existsSync2, fstatSync, openSync, readSync } from "node:fs";
var DEFAULT_MAX_TURNS = 3;
var DEFAULT_MAX_BYTES = 64 * 1024;
var DEFAULT_PER_TURN_CHARS = 400;
var STOPWORDS2 = /* @__PURE__ */ new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "do",
  "does",
  "did",
  "doing",
  "you",
  "your",
  "i",
  "we",
  "our",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "what",
  "which",
  "how",
  "why",
  "when",
  "where",
  "who",
  "can",
  "could",
  "would",
  "should",
  "will",
  "shall",
  "may",
  "might",
  "must",
  "please",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "so",
  "now",
  "then",
  "here",
  "there",
  "just",
  "also",
  "as",
  "at",
  "by",
  "if",
  "my",
  "me",
  "us",
  "ok",
  "okay",
  "yes",
  "no",
  "not",
  "up",
  "out",
  "go",
  "get",
  "got",
  "make",
  "made",
  "give",
  "tell",
  "want",
  "need",
  "think",
  "know",
  "let",
  "lets",
  "about",
  "from",
  "into"
]);
function topicalWordCount(s) {
  const tokens = s.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  return tokens.filter((t) => !STOPWORDS2.has(t)).length;
}
function textOf(message) {
  if (typeof message !== "object" || message === null) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter(
      (b) => typeof b === "object" && b !== null && b.type === "text"
    ).map((b) => b.text).join(" ");
  }
  return "";
}
function tailRead(path, maxBytes) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = size > maxBytes ? size - maxBytes : 0;
    const len = size - start;
    if (len <= 0) return "";
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
function recentConversationContext(transcriptPath, opts = {}) {
  try {
    if (!transcriptPath || !existsSync2(transcriptPath)) return "";
    const maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    const perTurnChars = opts.perTurnChars ?? DEFAULT_PER_TURN_CHARS;
    const lines = tailRead(transcriptPath, opts.maxBytes ?? DEFAULT_MAX_BYTES).split("\n");
    const turns = [];
    for (let i = lines.length - 1; i >= 0 && turns.length < maxTurns; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      if (evt.type !== "user" && evt.type !== "assistant") continue;
      const text = textOf(evt.message).trim();
      if (!text) continue;
      turns.unshift(text.slice(0, perTurnChars));
    }
    return turns.join(" ").trim();
  } catch {
    return "";
  }
}

// src/core/hook/hook-log.ts
import { appendFileSync as appendFileSync2, mkdirSync as mkdirSync2 } from "node:fs";
import { dirname } from "node:path";

// src/core/tenancy/tenant-state-path.ts
import { createHash } from "node:crypto";
import { homedir as homedir2 } from "node:os";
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
  return process.env["NLM_STATE_ROOT"] || join(homedir2(), ".nlm");
}
function tenantStatePath(tenantId, ...segments) {
  const base = stateRoot();
  if (tenantId === DEFAULT_TEAM_ID) return join(base, ...segments);
  return join(base, TENANTS_DIRNAME, sanitizeTenantId(tenantId), ...segments);
}

// src/core/hook/hook-log.ts
var RECALL_QUERY_LOG_CHARS = 500;
function logPath(tenantId) {
  if (tenantId === DEFAULT_TEAM_ID) {
    return process.env["NLM_HOOK_LOG"] ?? tenantStatePath(tenantId, "hook-log.jsonl");
  }
  return tenantStatePath(tenantId, "hook-log.jsonl");
}
function appendHookLog(tenantId, entry) {
  try {
    const path = logPath(tenantId);
    mkdirSync2(dirname(path), { recursive: true });
    appendFileSync2(path, `${JSON.stringify({ ...entry, v: NLM_VERSION })}
`, "utf8");
  } catch {
  }
}

// src/core/hook/memo.ts
import {
  existsSync as existsSync3,
  mkdirSync as mkdirSync3,
  readdirSync,
  readFileSync as readFileSync2,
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
    if (!existsSync3(path)) return /* @__PURE__ */ new Set();
    const parsed = JSON.parse(readFileSync2(path, "utf8"));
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
    mkdirSync3(stateDir(tenantId), { recursive: true });
    writeFileSync(memoPath(tenantId, conversationId), JSON.stringify([...merged]), "utf8");
  } catch {
  }
}

// src/core/recall/tokenize.ts
var TOKEN_PATTERN = /[A-Za-z0-9][A-Za-z0-9_.-]*/g;
function tokenize(text) {
  if (!text) return [];
  const matches = text.match(TOKEN_PATTERN);
  if (!matches) return [];
  return matches.map((t) => t.toLowerCase());
}

// src/core/hook/hubness.ts
var HUB_WINDOW_DAYS = 14;
var HUB_MIN_PROMPTS = 2;
var MIN_TERM_LEN = 3;
function contentTerms(text) {
  const out = /* @__PURE__ */ new Set();
  for (const t of tokenize(text)) {
    if (t.length >= MIN_TERM_LEN && !STOPWORDS.has(t)) out.add(t);
  }
  return out;
}
function hubPenalty(score, injections, alpha) {
  if (!(alpha > 0) || !(injections >= HUB_MIN_PROMPTS)) return score;
  return score / (1 + alpha * Math.log1p(injections));
}
function applyHubness(hits, params) {
  const penalize = params.alpha > 0;
  const guard = params.lexicalFloor > 0;
  if (!penalize && !guard) return hits;
  const promptTerms = guard ? contentTerms(params.prompt) : /* @__PURE__ */ new Set();
  const out = [];
  for (const h of hits) {
    if (guard && promptTerms.size > 0 && h.matchScore < params.lexicalFloor) {
      const hitTerms = contentTerms(`${h.label}
${h.summary ?? ""}`);
      let shared = 0;
      for (const t of hitTerms) {
        if (promptTerms.has(t)) {
          shared++;
          break;
        }
      }
      if (shared === 0) continue;
    }
    out.push(
      penalize ? { ...h, matchScore: hubPenalty(h.matchScore, params.injectionCounts.get(h.id) ?? 0, params.alpha) } : h
    );
  }
  out.sort((a, b) => b.matchScore - a.matchScore);
  return out;
}

// src/core/recall/hook-recall-log.ts
import { openSync as openSync2, readSync as readSync2, closeSync as closeSync2, fstatSync as fstatSync2 } from "node:fs";
function hookLogPath(tenantId) {
  if (tenantId === DEFAULT_TEAM_ID) {
    return process.env["NLM_HOOK_LOG"] ?? tenantStatePath(tenantId, "hook-log.jsonl");
  }
  return tenantStatePath(tenantId, "hook-log.jsonl");
}
function readTailText(logPath2, maxBytes) {
  let fd = null;
  try {
    fd = openSync2(logPath2, "r");
    const size = fstatSync2(fd).size;
    const cap = Math.min(size, maxBytes);
    const from = size - cap;
    const buf = Buffer.allocUnsafe(cap);
    const read = readSync2(fd, buf, 0, cap, from);
    const text = buf.toString("utf8", 0, read);
    if (from === 0) return text;
    const firstNl = text.indexOf("\n");
    return firstNl === -1 ? "" : text.slice(firstNl + 1);
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        closeSync2(fd);
      } catch {
      }
    }
  }
}
function countRecentInjectionPrompts(days, logPath2 = hookLogPath(DEFAULT_TEAM_ID), maxBytes = 4 * 1024 * 1024) {
  const previews = /* @__PURE__ */ new Map();
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1e3;
  for (const line of readTailText(logPath2, maxBytes).split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(obj["wouldInject"])) continue;
    if (typeof obj["ts"] !== "string" || Date.parse(obj["ts"]) < cutoff) continue;
    const preview = typeof obj["promptPreview"] === "string" ? obj["promptPreview"].slice(0, 80) : "";
    for (const id of obj["wouldInject"]) {
      if (typeof id !== "string") continue;
      let set = previews.get(id);
      if (!set) {
        set = /* @__PURE__ */ new Set();
        previews.set(id, set);
      }
      set.add(preview);
    }
  }
  const counts = /* @__PURE__ */ new Map();
  for (const [id, set] of previews) counts.set(id, set.size);
  return counts;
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

// src/core/hook/prompt-recall-enabled.ts
function promptRecallEnabled(env = process.env) {
  const raw = env["NLM_HOOK_PROMPT_RECALL"]?.trim();
  if (raw === void 0 || raw === "") return false;
  return raw.toLowerCase() !== "off";
}

// src/hook/prompt-recall-hook.ts
var scoreThreshold = () => parseScoreFloor(process.env["NLM_RECALL_SCORE_FLOOR"]);
var relativeFloor = () => parseRelativeFloor(process.env["NLM_RECALL_REL_FLOOR"], 0.9);
var DEFAULT_HUB_DAMP = true;
var DEFAULT_HUB_ALPHA = 0.5;
var DEFAULT_LEX_FLOOR = 0;
function parseHubDampEnabled(raw, fallback) {
  const s = raw?.trim().toLowerCase();
  if (s === void 0 || s === "") return fallback;
  return s !== "off" && s !== "0";
}
function parseHubNumber(raw, fallback) {
  if (raw === void 0 || raw.trim() === "") return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
var hubDampEnabled = () => parseHubDampEnabled(process.env["NLM_HOOK_HUB_DAMP"], DEFAULT_HUB_DAMP);
var hubAlpha = () => parseHubNumber(process.env["NLM_HOOK_HUB_ALPHA"], DEFAULT_HUB_ALPHA);
var hubLexicalFloor = () => parseHubNumber(process.env["NLM_HOOK_LEX_FLOOR"], DEFAULT_LEX_FLOOR);
var PER_FIRE_CAP = 3;
var PER_CONVERSATION_CAP = 10;
var PROMPT_PREVIEW_CHARS = 200;
function parseHookDeadline(raw, defaultMs = 4e3) {
  if (raw === void 0) return defaultMs;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : defaultMs;
}
function hookDeadlineMs() {
  return parseHookDeadline(process.env["NLM_HOOK_DEADLINE_MS"], 6e3);
}
async function withDeadline(p, ms, fallback) {
  if (ms <= 0) return fallback;
  let timer;
  const timeout = new Promise((resolve2) => {
    timer = setTimeout(() => resolve2(fallback), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
function hookRuntimeFromEnv(env = process.env) {
  const raw = env["NLM_HOOK_RUNTIME"]?.trim();
  return raw ? raw : "claude-code";
}
function buildRecallQuery(input, env = process.env) {
  if (env["NLM_HOOK_CONTEXT_RECALL"] !== "1") return input.prompt;
  if (!input.transcriptPath) return input.prompt;
  const minWords = Number.parseInt(env["NLM_HOOK_CONTEXT_MIN_WORDS"] ?? "3", 10);
  if (topicalWordCount(input.prompt) >= minWords) return input.prompt;
  const context = recentConversationContext(input.transcriptPath);
  return context ? `${context} ${input.prompt}` : input.prompt;
}
function normalizeRecall(raw) {
  if (Array.isArray(raw)) return { hits: raw, facts: [] };
  return raw;
}
async function runHook(input, deps) {
  const envelope = unwrapAgentEnvelope(input.prompt);
  const gate = envelope.kind === "agent-notification" ? "skip" : classifyPrompt(envelope.text);
  const preview = input.prompt.slice(0, PROMPT_PREVIEW_CHARS);
  if (gate === "generative" || gate === "skip") {
    appendHookLog(DEFAULT_TEAM_ID, {
      ts: (/* @__PURE__ */ new Date()).toISOString(),
      conversationId: input.conversationId,
      promptPreview: preview,
      gate,
      hits: [],
      wouldInject: [],
      estTokens: 0,
      mode: deps.mode
    });
    return "";
  }
  const deadline = Date.now() + (deps.deadlineMs ?? hookDeadlineMs());
  const recallQuery = buildRecallQuery({ ...input, prompt: envelope.text });
  let fetched = { hits: [], facts: [], outcome: "timeout" };
  const recallStart = performance.now();
  try {
    fetched = normalizeRecall(
      await withDeadline(
        deps.recall(recallQuery),
        deadline - Date.now(),
        { hits: [], facts: [], outcome: "timeout" }
      )
    );
  } catch {
    fetched = { hits: [], facts: [], outcome: "unreachable" };
  }
  const latencyMs = Math.round(performance.now() - recallStart);
  const hits = hubDampEnabled() ? applyHubness(fetched.hits, {
    prompt: envelope.text,
    injectionCounts: deps.injectionCounts ?? countRecentInjectionPrompts(HUB_WINDOW_DAYS),
    alpha: hubAlpha(),
    lexicalFloor: hubLexicalFloor()
  }) : fetched.hits;
  const surfaced = loadSurfaced(DEFAULT_TEAM_ID, input.conversationId);
  const selected = selectHits({
    hits,
    surfaced,
    scoreThreshold: scoreThreshold(),
    relativeFloor: relativeFloor(),
    perFireCap: PER_FIRE_CAP,
    perConversationCap: PER_CONVERSATION_CAP
  });
  const block = formatPointerBlock(selected, fetched.facts, fetched.exemplars, fetched.concepts ?? []);
  const estTokens = Math.ceil(block.length / 4);
  appendHookLog(DEFAULT_TEAM_ID, {
    ts: (/* @__PURE__ */ new Date()).toISOString(),
    conversationId: input.conversationId,
    promptPreview: preview,
    gate,
    hits: hits.map((h) => ({ id: h.id, score: h.matchScore })),
    wouldInject: selected.map((h) => h.id),
    estTokens,
    mode: deps.mode,
    recallQuery: recallQuery.slice(0, RECALL_QUERY_LOG_CHARS),
    ...recallQuery.length > RECALL_QUERY_LOG_CHARS ? { recallQueryTruncated: true } : {},
    ...fetched.outcome ? { recallOutcome: fetched.outcome } : {},
    ...fetched.outcome === "ok" ? { latencyMs } : {}
  });
  if (deps.mode === "live" && selected.length > 0) {
    recordSurfaced(DEFAULT_TEAM_ID, input.conversationId, selected.map((h) => h.id));
    return block;
  }
  return "";
}
async function main() {
  try {
    autoloadEnv();
    const raw = await readStdin();
    const payload = JSON.parse(raw);
    const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
    const conversationId = typeof payload.session_id === "string" ? payload.session_id : "unknown";
    const transcriptPath = typeof payload.transcript_path === "string" ? payload.transcript_path : void 0;
    if (!prompt) return;
    if (!promptRecallEnabled()) return;
    const mode = hookModeFromEnv();
    const runtime = hookRuntimeFromEnv();
    const out = await runHook(
      { prompt, conversationId, ...transcriptPath ? { transcriptPath } : {} },
      {
        mode,
        recall: (q) => recallOverHttp(q, runtime, conversationId === "unknown" ? void 0 : conversationId)
      }
    );
    if (out) process.stdout.write(out);
  } catch {
  }
}
if (isMainModule(import.meta.url, process.argv[1])) {
  void main();
}

// src/hook/pi-extension.ts
var envLoaded = false;
function nlmExtension(pi) {
  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };
    if (!event.text || !event.text.trim()) return { action: "continue" };
    if (!envLoaded) {
      autoloadEnv();
      envLoaded = true;
    }
    try {
      const mode = process.env["NLM_HOOK_MODE"] === "live" ? "live" : "shadow";
      const conversationId = ctx.sessionManager.getSessionId() || "unknown";
      const block = await runHook(
        { prompt: event.text, conversationId },
        { mode, recall: (q) => recallOverHttp(q, "pi") }
      );
      if (!block) return { action: "continue" };
      return { action: "transform", text: `${block}

${event.text}` };
    } catch {
      return { action: "continue" };
    }
  });
}
export {
  nlmExtension as default
};
