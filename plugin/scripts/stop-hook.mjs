#!/usr/bin/env node

// src/core/hook/citation-detect.ts
var MIN_ID_LEN = 6;
function detectCitations(input) {
  const surfaced = [];
  const seen = /* @__PURE__ */ new Set();
  for (const id of input.surfacedIds) {
    if (id.length < MIN_ID_LEN) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    surfaced.push(id);
  }
  const cited = [];
  const claimedByToolUse = /* @__PURE__ */ new Set();
  for (const tu of input.toolUses) {
    if (!isNlmTool(tu.name)) continue;
    if (isCiteSessionTool(tu.name)) {
      continue;
    }
    const serialized = safeStringify(tu.input);
    if (!serialized) continue;
    for (const id of surfaced) {
      if (claimedByToolUse.has(id)) continue;
      if (serialized.includes(id)) {
        cited.push({ id, kind: "tool_use" });
        claimedByToolUse.add(id);
      }
    }
  }
  if (input.responseText) {
    for (const id of surfaced) {
      if (claimedByToolUse.has(id)) continue;
      if (input.responseText.includes(id)) {
        cited.push({ id, kind: "prose" });
      }
    }
  }
  return cited;
}
function isNlmTool(name) {
  return /^mcp__[^_]*nlm[^_]*__/.test(name);
}
function isCiteSessionTool(name) {
  return name.endsWith("__cite_session");
}
function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

// src/core/hook/miss-detect.ts
var MIN_ID_LEN2 = 6;
function detectMisses(input) {
  const surfaced = /* @__PURE__ */ new Set();
  for (const id of input.surfacedIds) {
    if (id.length >= MIN_ID_LEN2) surfaced.add(id);
  }
  const seenMissed = /* @__PURE__ */ new Set();
  const misses = [];
  for (const tu of input.toolUses) {
    if (!isNlmTool2(tu.name)) continue;
    const kind = explicitIdKind(tu.name);
    if (!kind) continue;
    const id = extractId(tu.input);
    if (!id || id.length < MIN_ID_LEN2) continue;
    if (surfaced.has(id)) continue;
    if (seenMissed.has(id)) continue;
    seenMissed.add(id);
    misses.push({ id, kind });
  }
  return misses;
}
function isNlmTool2(name) {
  return /^mcp__[^_]*nlm[^_]*__/.test(name);
}
function explicitIdKind(name) {
  if (name.endsWith("__get_session")) return "get_session";
  if (name.endsWith("__cite_session")) return "cite_session";
  return null;
}
function extractId(input) {
  if (input === null || typeof input !== "object") return null;
  const obj = input;
  const candidate = obj["id"];
  return typeof candidate === "string" ? candidate : null;
}

// src/core/hook/memo.ts
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { join as join2 } from "node:path";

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

// src/core/hook/memo.ts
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

// src/core/hook/cite-memo.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2, rmSync as rmSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join3 } from "node:path";
function stateDir2(tenantId) {
  if (tenantId === DEFAULT_TEAM_ID) {
    return process.env["NLM_HOOK_STATE_DIR"] ?? tenantStatePath(tenantId, "hook-state");
  }
  return tenantStatePath(tenantId, "hook-state");
}
function memoPath2(tenantId, conversationId) {
  const safe = conversationId.replace(/[^A-Za-z0-9_-]/g, "_") || "unknown";
  return join3(stateDir2(tenantId), `${safe}.cited.json`);
}
function loadCited(tenantId, conversationId) {
  try {
    const path = memoPath2(tenantId, conversationId);
    if (!existsSync2(path)) return /* @__PURE__ */ new Set();
    const parsed = JSON.parse(readFileSync2(path, "utf8"));
    if (!Array.isArray(parsed)) return /* @__PURE__ */ new Set();
    return new Set(parsed.filter((x) => typeof x === "string"));
  } catch {
    return /* @__PURE__ */ new Set();
  }
}
function recordCited(tenantId, conversationId, ids) {
  if (ids.length === 0) return;
  try {
    const merged = loadCited(tenantId, conversationId);
    for (const id of ids) merged.add(id);
    mkdirSync2(stateDir2(tenantId), { recursive: true });
    writeFileSync2(memoPath2(tenantId, conversationId), JSON.stringify([...merged]), "utf8");
  } catch {
  }
}

// src/core/recall/miss-log.ts
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
function defaultLogPath(tenantId) {
  if (tenantId === DEFAULT_TEAM_ID) {
    return process.env["NLM_MISS_LOG"] ?? tenantStatePath(tenantId, "miss-log.jsonl");
  }
  return tenantStatePath(tenantId, "miss-log.jsonl");
}
function isEnabled() {
  const raw = process.env["NLM_MISS_LOG_ENABLED"];
  if (raw === void 0) return true;
  return raw !== "0" && raw.toLowerCase() !== "false";
}
async function appendMisses(tenantId, entries, logPath) {
  if (!isEnabled()) return;
  if (entries.length === 0) return;
  const path = logPath ?? defaultLogPath(tenantId);
  try {
    await mkdir(dirname(path), { recursive: true });
    const ts = (/* @__PURE__ */ new Date()).toISOString();
    const block = entries.map((e) => `${JSON.stringify({ ts, ...e })}
`).join("");
    await appendFile(path, block, "utf8");
  } catch {
  }
}

// src/core/hook/transcript.ts
import { closeSync, existsSync as existsSync3, fstatSync, openSync, readSync } from "node:fs";
function parseTurn(parsed) {
  if (parsed.type !== "assistant" || !parsed.message) return null;
  const content = parsed.message.content;
  if (typeof content === "string") {
    return content ? { text: content, toolUses: [] } : null;
  }
  if (!Array.isArray(content)) return null;
  const textParts = [];
  const toolUses = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      toolUses.push({ name: block.name, input: block.input });
    }
  }
  if (textParts.length === 0 && toolUses.length === 0) return null;
  return { text: textParts.join("\n"), toolUses };
}
var MAX_TRANSCRIPT_BYTES = 256 * 1024;
function readLines(transcriptPath) {
  if (!transcriptPath || !existsSync3(transcriptPath)) return null;
  try {
    const fd = openSync(transcriptPath, "r");
    try {
      const size = fstatSync(fd).size;
      const start = size > MAX_TRANSCRIPT_BYTES ? size - MAX_TRANSCRIPT_BYTES : 0;
      const len = size - start;
      if (len <= 0) return [];
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      return buf.toString("utf8").split("\n");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
function readAllAssistantTurns(transcriptPath) {
  const lines = readLines(transcriptPath);
  if (!lines) return [];
  const turns = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const turn = parseTurn(parsed);
    if (turn) turns.push(turn);
  }
  return turns;
}

// src/llm/env-autoload.ts
import { readFileSync as readFileSync3, existsSync as existsSync4 } from "node:fs";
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
    if (!existsSync4(path)) continue;
    try {
      const content = readFileSync3(path, "utf8");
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

// src/hook/hook-helpers.ts
import { appendFileSync, mkdirSync as mkdirSync3, realpathSync } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname2, join as join4 } from "node:path";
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
function appendHookEvent(data) {
  try {
    const path = process.env["NLM_HOOK_LOG"] ?? join4(homedir3(), ".nlm", "hook-log.jsonl");
    mkdirSync3(dirname2(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ ...data, v: NLM_VERSION })}
`, "utf8");
  } catch {
  }
}

// src/shared/net.ts
var DEFAULT_NLM_PORT = "3940";

// src/hook/stop-hook.ts
var RESPONSE_PREVIEW_CHARS = 200;
var POST_TIMEOUT_MS = 1500;
async function runStopHook(input, deps) {
  if (input.stopHookActive) {
    return {
      conversationId: input.conversationId,
      surfacedCount: 0,
      citations: [],
      responsePreview: "",
      skipped: true
    };
  }
  const surfaced = loadSurfaced(DEFAULT_TEAM_ID, input.conversationId);
  if (surfaced.size === 0) {
    return {
      conversationId: input.conversationId,
      surfacedCount: 0,
      citations: [],
      responsePreview: "",
      skipped: false
    };
  }
  const turns = readAllAssistantTurns(input.transcriptPath);
  if (turns.length === 0) {
    return {
      conversationId: input.conversationId,
      surfacedCount: surfaced.size,
      citations: [],
      responsePreview: "",
      skipped: false
    };
  }
  const allToolUses = [];
  const textParts = [];
  for (const turn of turns) {
    if (turn.text) textParts.push(turn.text);
    for (const tu of turn.toolUses) allToolUses.push(tu);
  }
  const unionText = textParts.join("\n");
  const detected = detectCitations({
    responseText: unionText,
    toolUses: allToolUses,
    surfacedIds: surfaced
  });
  const alreadyCited = loadCited(DEFAULT_TEAM_ID, input.conversationId);
  const fresh = detected.filter((c) => !alreadyCited.has(c.id));
  const misses = detectMisses({ toolUses: allToolUses, surfacedIds: surfaced });
  if (misses.length > 0) {
    void appendMisses(
      DEFAULT_TEAM_ID,
      misses.map((m) => ({
        conversationId: input.conversationId,
        missedId: m.id,
        kind: m.kind,
        surfacedCount: surfaced.size
      }))
    );
  }
  const lastText = turns[turns.length - 1]?.text ?? "";
  const preview = lastText.slice(0, RESPONSE_PREVIEW_CHARS);
  await Promise.allSettled(
    fresh.map((c) => deps.postCitation(input.conversationId, c.id, c.kind, preview))
  );
  if (fresh.length > 0) {
    recordCited(DEFAULT_TEAM_ID, input.conversationId, fresh.map((c) => c.id));
  }
  return {
    conversationId: input.conversationId,
    surfacedCount: surfaced.size,
    citations: fresh,
    responsePreview: preview,
    skipped: false
  };
}
function logStopResult(result) {
  appendHookEvent({
    ts: (/* @__PURE__ */ new Date()).toISOString(),
    kind: "stop",
    conversationId: result.conversationId,
    surfacedCount: result.surfacedCount,
    citedIds: result.citations.map((c) => c.id),
    citationKinds: result.citations.map((c) => c.kind),
    skipped: result.skipped,
    mode: hookModeFromEnv()
  });
}
async function postCitationOverHttp(conversationId, citedId, kind, responsePreview) {
  const port = process.env["NLM_PORT"] ?? DEFAULT_NLM_PORT;
  const url = `http://127.0.0.1:${port}/api/recall/cite-event`;
  await fetchWithTimeout(url, {
    method: "POST",
    headers: hookAuthHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({
      ...conversationId !== "unknown" ? { conversation_id: conversationId } : {},
      cited_id: citedId,
      kind,
      response_preview: responsePreview
    })
  }, POST_TIMEOUT_MS);
}
async function main() {
  try {
    autoloadEnv();
    const raw = await readStdin();
    const payload = JSON.parse(raw);
    const conversationId = typeof payload.session_id === "string" ? payload.session_id : "unknown";
    const transcriptPath = typeof payload.transcript_path === "string" ? payload.transcript_path : "";
    const stopHookActive = payload.stop_hook_active === true;
    const result = await runStopHook(
      { conversationId, transcriptPath, stopHookActive },
      { postCitation: postCitationOverHttp }
    );
    logStopResult(result);
  } catch {
  }
}
if (isMainModule(import.meta.url, process.argv[1])) {
  void main();
}
export {
  runStopHook
};
