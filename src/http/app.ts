import type { WorkTracker } from "@core/lifecycle/work-tracker.js";
import { requireProperty } from "@core/properties/model.js";
import type { PropertyStore } from "@ports/property-store.js";
import type { NxtosSessionStartStore } from "@ports/nxtos-session-start-store.js";
/**
 * Hono app factory. Routes mirror the Python daemon's API surface (GET
 * /api/recall, GET /api/recall/stats, GET /api/session/:id, GET /api/health)
 * so existing UI clients and the agent-recall observability panel can switch
 * to this server without contract changes.
 *
 * Layering: this module knows about RecallService and SessionStore (the
 * inner ring), but core/ knows nothing about Hono. Adapter direction stays
 * one-way.
 *
 * POST /mcp — Streamable-HTTP MCP endpoint for container agents (e.g. Hermes
 * WebUI). Requires Authorization: Bearer <NLM_MCP_TOKEN>. Stateless: each
 * request gets its own transport + server instance so there is no in-memory
 * session state to manage. The existing stdio MCP path is untouched.
 *
 * Structure: createApp is a thin composition root that wires the local-only
 * access middleware and then delegates each route group to a registerXxx
 * function defined below. Route handlers themselves are unchanged.
 */

import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { dirname, extname, join, normalize, sep } from "node:path";
import { Hono } from "hono";
import pkg from "../../package.json" with { type: "json" };
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer, mcpClassifyError } from "../mcp/server.js";
import {
  makeOwnerOnlyBackupScratchDir,
  onlineBackupSnapshot,
  snapshotScratchPath,
  stageRestore,
} from "@core/storage/db-restore.js";
import type { RecallService } from "@core/recall/recall-service.js";
import { logQuery, recallStats } from "@core/recall/query-log.js";
import { recentQueryLog } from "@core/recall/recent-log.js";
import { appendCitation, citationStats } from "@core/recall/citation-log.js";
import { appendSupersedence } from "@core/storage/supersedence-log.js";
import { getCachedUpdateStatus, getUpdateStatus, type UpdateCheckDeps } from "@core/update-check/check.js";
import {
  buildClearCookie,
  buildSessionCookie,
  deriveSessionValue,
  parseCookies,
  sanitizeNextPath,
  SESSION_COOKIE_NAME,
  verifySessionCookie,
} from "./ui-auth.js";
import { createNonceStore, type NonceStore } from "./auth-nonce.js";
import { clearSurfaced, loadSurfaced, recordSurfaced, resolveConversationForSession } from "@core/hook/memo.js";
import { clearCited } from "@core/hook/cite-memo.js";
import { classifyPrompt } from "@core/hook/gate.js";
import { selectHits, type RecallHitInput } from "@core/hook/select.js";
import { formatPointerBlock, type PointerExemplar } from "@core/hook/pointer-block.js";
import type { FactRecallService } from "@core/recall-facts/fact-recall-service.js";
import { factRecallStats, logFactQuery } from "@core/recall-facts/fact-query-log.js";
import type { FactStore } from "@ports/fact-store.js";
import type { LearnerStore } from "@ports/learner-store.js";
import type { RecallHit } from "@shared/types.js";
import { pickRelatedConcepts } from "@core/recall/related-concepts.js";
import { buildDataset } from "@core/dataset/build-dataset.js";
import type { ClassifierSettingsStore, ClassifierSettingsUpdate } from "@ports/classifier-settings-store.js";
import {
  MAX_TOKENS_RANGE,
  NO_STORED_SETTINGS,
  TIMEOUT_MS_RANGE,
  isIntInRange,
  isThinking,
  resolveClassifierTuning,
  type ClassifierTuning,
} from "@core/classifier/tuning.js";
import { ClassifierBox, type ClassifierProvider } from "../llm/classifier-box.js";
import { DreamSettingsError, dreamSettingsStoreAttached, getDreamSettings, lastDreamSettingsWrite, lastRuns, updateDreamSettings } from "@core/dream/settings.js";
import {
  SourceRegistry,
  PgSourceRegistry,
  type SourceInsert,
  type SourceKind,
  type SourceUpdate,
} from "@core/sources/source-registry.js";
import {
  ProviderRegistry,
  PgProviderRegistry,
  type ProviderInsert,
  type ProviderKind,
  type ProviderUpdate,
} from "@core/providers/provider-registry.js";
import { listModels } from "@core/providers/provider-models.js";
import { ingestSession, deriveSessionId, type IngestDeps } from "@core/ingest/ingest-session.js";
import {
  listActions,
  listActionsPg,
  type ActionInput,
  type UndoResult,
  undoAction,
  undoActionPg,
  writeAction,
  writeActionPg,
  writeActionsBatch,
  writeActionsBatchPg,
} from "@core/actions/actions-log.js";
import type { SessionStore } from "@ports/session-store.js";
import { SqliteSessionStore } from "@core/storage/sqlite-session-store.js";
import { PgSessionStore } from "@core/storage/pg-session-store.js";
import type { Pool } from "pg";
import type { McpDeps } from "../mcp/server.js";
import type {
  CodeExemplarOutcome,
  FactKind,
  FactRecallQuery,
  RecallKindFilter,
  RecallMode,
  RecallQuery,
} from "@shared/types.js";
import type { SignalStore } from "@ports/signal-store.js";
import type { CodeExemplarStore } from "@ports/code-exemplar-store.js";
import type { WritingSampleStore } from "@ports/writing-sample-store.js";
import { toWritingSampleInput } from "@core/voice/intake.js";
import { parseVoiceRetireBody } from "@core/voice/retire.js";
import type { CodeEmbedder } from "@ports/code-embedder.js";
import { normalizeSignal } from "@core/signals/ingest-signal.js";
import { scopeStampEnabled } from "@core/scope/stamp-flag.js";
import { stampSignalScope, type SessionScopeReader } from "@core/signals/stamp-scope.js";
import { normalizeExemplar } from "@core/exemplars/ingest-exemplar.js";
import { extractExemplar } from "@core/exemplars/extract-exemplar.js";
import { recallCode } from "@core/exemplars/recall-code.js";
import { composeEmbedText } from "@core/exemplars/embed-text.js";
import { buildFailureModeBlock } from "@core/signals/failure-mode-recall.js";
import { aggregateFailureModes } from "@core/signals/aggregate.js";
import { parseRelativeFloor } from "../hook/score-floor.js";
import { warmupSnapshot } from "@core/health/warmup-state.js";
import { buildSloResponse, SLO_TARGETS, type SloSink, type SloState } from "@core/health/slo-metrics.js";
import { promptRecallEnabled } from "@core/hook/prompt-recall-enabled.js";
import { laneHealthSnapshot } from "@core/health/embedding-lane-state.js";
import { inflightSnapshot } from "@core/health/embed-inflight.js";
import { recallEmbedBreaker } from "@core/health/embed-breaker.js";
import { factEmbedSnapshot } from "@core/health/fact-embed-state.js";
import type { IngestLagMonitor } from "@core/health/ingest-lag.js";
import type { DiskGuardStatus } from "@core/health/disk-guard.js";
import { corpusSnapshot } from "@core/health/corpus-state.js";
import { DEFAULT_NLM_PORT } from "../shared/net.js";
import { DEFAULT_TEAM_ID } from "@core/tenancy/default-team.js";
import { tenantStatePath } from "@core/tenancy/tenant-state-path.js";
import { isHostedMode } from "@core/tenancy/hosted-mode.js";
import { resolveTeamByToken } from "@core/tenancy/team-auth.js";
import type { TeamTokenStorePort } from "@core/tenancy/team-token-store.js";
import type { JobSupervisor, JobSnapshot } from "@core/jobs/job-supervisor.js";
import {
  getEmbedderSettings,
  parseLanePatch,
  saveEmbedderSettings,
  testEmbedder,
  type EmbedderSettingsDeps,
} from "@core/embedding/embedder-settings-service.js";
import { withActiveJob } from "@core/scheduler/loop-monitor.js";

const hermesRelativeFloor = () => parseRelativeFloor(process.env["NLM_RECALL_REL_FLOOR"], 0.9);

export interface HttpDeps {
  readonly nxtosSessionStarts?: NxtosSessionStartStore;
  readonly workTracker?: WorkTracker;
  readonly properties?: Pick<PropertyStore, "list">;
  readonly recall: RecallService;
  readonly store: SessionStore;
  /** Pass the concrete store when /live endpoints (recent-writes / recent-markers) should be served. */
  readonly liveStore?: SqliteSessionStore | PgSessionStore;
  /** Optional override for the query log path. Defaults to ~/.nlm/query_log.jsonl or $NLM_QUERY_LOG. */
  readonly queryLogPath?: string;
  /** Optional override for the citation log path. Defaults to ~/.nlm/citation-log.jsonl or $NLM_CITATION_LOG. */
  readonly citationLogPath?: string;
  /** Fact recall — wire to enable /api/recall/facts + /api/facts/history. */
  readonly factRecall?: FactRecallService;
  readonly factStore?: FactStore;
  /** Optional override for the fact query log path. Defaults to ~/.nlm/fact_query_log.jsonl. */
  readonly factQueryLogPath?: string;
  /** Path to canonical.sqlite for the /api/dataset endpoint. */
  readonly dbPath?: string;
  /** Mutable classifier — read by /api/classifier/info, swapped by POST /api/classifier. */
  readonly classifier?: ClassifierBox;
  /** Persisted classifier tuning — written by PUT /api/classifier/settings. */
  readonly classifierSettings?: ClassifierSettingsStore;
  /** Sources registry — exposes /api/sources CRUD for the desktop UI. */
  readonly sources?: SourceRegistry | PgSourceRegistry;
  /** Providers registry — exposes /api/providers CRUD for the desktop UI. */
  readonly providers?: ProviderRegistry | PgProviderRegistry;
  /** Wire to enable GET /api/learner/by-session/:id. When omitted, the route 404s. */
  readonly learnerRecall?: {
    readonly learners: LearnerStore;
    readonly sessions: Pick<SessionStore, "getWorkstreamIds">;
  };
  /** Wire to enable POST /api/ingest. When omitted, push ingest is disabled. */
  readonly ingest?: IngestDeps;
  /** Embedder settings, live boxes and rebuild job: enables /api/embedder/*. */
  readonly embedder?: EmbedderSettingsDeps;
  /** Directory containing the built UI (dist/ui). When set, /ui/* serves the SPA. */
  readonly uiDist?: string;
  /**
   * When provided, POST /mcp is mounted and token-gated via team_tokens
   * lookup (program spec §3 M3). Omitting this keeps the route absent — no
   * auth surface, no risk.
   */
  readonly mcpDeps?: McpDeps;
  /**
   * Bearer-token -> team resolution (M3). Wired whenever the daemon's
   * Storage exposes it (always, in practice — both SqliteStorage and
   * PgStorage construct one). Optional here only so unit tests that build a
   * bare-bones HttpDeps without a real Storage still compile; when absent,
   * the general gate falls back to pre-M3 local-mode behavior (DEFAULT_TEAM_ID
   * on loopback) and /mcp refuses to mount.
   */
  readonly teamTokens?: TeamTokenStorePort;
  /** Signal store - wire to enable POST /api/signal + GET /api/signals/*. */
  readonly signalStore?: SignalStore;
  /** Per-install scope stamped on every ingested signal. */
  readonly installScope?: string;
  /** Used to inherit scope from a session when the signal carries a session_id. */
  readonly sessionScopeReader?: SessionScopeReader;
  /** Code exemplar store — wire to enable POST /api/exemplar + GET /api/recall-code. */
  readonly exemplarStore?: CodeExemplarStore;
  /** Writing-sample store — wire to enable POST /api/voice/sample + /api/voice/retire (also needs NLM_VOICE_ENABLED=1). */
  readonly writingSampleStore?: WritingSampleStore;
  /** Optional code embedder for semantic recall-code queries. */
  readonly codeEmbedder?: CodeEmbedder;
  /** Test-only override for /api/health's update-check cache read (defaults to ~/.nlm/update-check.json via NLM_UPDATE_CHECK_CACHE). */
  readonly updateCheckDeps?: Pick<UpdateCheckDeps, "cachePath" | "now">;
  /**
   * Wire to enable POST/DELETE /api/jobs/reprocess + the `job` block on
   * GET /api/health. Narrowed to the three methods the routes need so unit
   * tests can pass a plain fake instead of a real JobSupervisor (which
   * would otherwise require real spawnChild/clock ports).
   */
  readonly jobSupervisor?: Pick<JobSupervisor, "start" | "stop" | "snapshot">;
  /** Wire to enable GET /api/health/ingest. */
  readonly ingestLag?: IngestLagMonitor;
  /** T1772: last disk-guard snapshot for the `diskGuard` block on
   *  GET /api/health (null until the first write-heavy tick has checked).
   *  Getter so the route always reads the live last-known value. */
  readonly diskGuard?: () => DiskGuardStatus | null;
  /**
   * Wire to enable GET /api/health/slo (T1771). The snapshot reader serves
   * the route; recordRecall (T3332) lets the recall routes record
   * directly-observed calls. Both capabilities are optional on the shared
   * SloSink so fixture fakes and single-deps tests keep compiling; the hook
   * lane keeps flowing through the hook-log tail either way.
   */
  readonly slo?: SloSink;
  /**
   * Wire to enable the GET/POST /api/dreaming control-plane pair. The
   * settings themselves are the process-global in-memory registry
   * (core/dream/settings.ts) the dream passes consult; the flag only gates
   * the surface — when omitted both routes 503, same pattern as the
   * classifier/embedder wiring gates above.
   */
  readonly dreaming?: boolean;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** Tables surfaced on the Settings → Data page, in display order. */
const DATA_STAT_TABLES = [
  "sessions",
  "entities",
  "markers",
  "facts",
  "session_embedding_chunks",
  "fact_embeddings",
  "actions",
  "session_edges",
  "sources",
  "providers",
] as const;

interface DataStats {
  dbPath: string;
  dbBytes: number;
  dbPresent: boolean;
  schemaVersion: number | null;
  migrations: Array<{ version: number; name: string; applied_at: string }>;
  tables: Array<{ name: string; rows: number }>;
  runtimes: Array<{ runtime: string; n: number }>;
}

/**
 * Tenancy (program spec §4.6 disposition LOCAL, M2 plan Wave B6): `GET
 * /api/data/stats` is a LOCAL-dispositioned route (spec §4.6) — hard-403'd
 * under `NLM_HOSTED=1` by Wave C's hosted-mode gate, same class as
 * `/api/dataset` and `/api/data/backup`. These are per-table row counts +
 * migration bookkeeping for the Settings → Data page, not corpus content;
 * left whole-DB deliberately rather than fake-filtered by tenant, which
 * would misrepresent what the counts mean (they're meant to show the whole
 * install's state, e.g. for a local operator sanity-checking their db).
 */
function sqliteDataStats(
  db: import("better-sqlite3").Database,
  dbPath: string,
): DataStats {
  const countOf = (table: string): number => {
    try {
      const row = db.prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get();
      return row?.n ?? 0;
    } catch {
      return 0;
    }
  };
  const tables = DATA_STAT_TABLES.map((name) => ({ name, rows: countOf(name) }));
  const migrations = db
    .prepare<[], { version: number; name: string; applied_at: string }>(
      "SELECT version, name, applied_at FROM schema_migrations ORDER BY version",
    )
    .all();
  const runtimes = db
    .prepare<[], { runtime: string; n: number }>(
      "SELECT runtime, COUNT(*) AS n FROM sessions GROUP BY runtime ORDER BY n DESC",
    )
    .all();

  let dbBytes = 0;
  let dbPresent = false;
  try {
    dbBytes = statSync(dbPath).size;
    dbPresent = true;
  } catch { /* file absent */ }
  for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    try { dbBytes += statSync(sidecar).size; } catch { /* no sidecar */ }
  }

  return {
    dbPath,
    dbBytes,
    dbPresent,
    schemaVersion: migrations.length > 0 ? migrations[migrations.length - 1]!.version : null,
    migrations,
    tables,
    runtimes,
  };
}

async function pgDataStats(pool: Pool): Promise<DataStats> {
  const countOf = async (table: string): Promise<number> => {
    try {
      const r = await pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${table}`);
      return Number(r.rows[0]?.n ?? 0);
    } catch {
      return 0;
    }
  };
  const tables = await Promise.all(
    DATA_STAT_TABLES.map(async (name) => ({ name, rows: await countOf(name) })),
  );
  const migrationsResult = await pool.query<{ version: number; name: string; applied_at: string }>(
    "SELECT version, name, applied_at FROM schema_migrations ORDER BY version",
  );
  const migrations = migrationsResult.rows.map((r) => ({
    version: r.version,
    name: r.name,
    applied_at: String(r.applied_at),
  }));
  const runtimesResult = await pool.query<{ runtime: string; n: string }>(
    "SELECT runtime, COUNT(*) AS n FROM sessions GROUP BY runtime ORDER BY n DESC",
  );
  const runtimes = runtimesResult.rows.map((r) => ({ runtime: r.runtime, n: Number(r.n) }));

  let dbBytes = 0;
  try {
    const sizeResult = await pool.query<{ bytes: string }>(
      "SELECT pg_database_size(current_database()) AS bytes",
    );
    dbBytes = Number(sizeResult.rows[0]?.bytes ?? 0);
  } catch { /* size unavailable */ }

  return {
    dbPath: "postgresql",
    dbBytes,
    dbPresent: true,
    schemaVersion: migrations.length > 0 ? migrations[migrations.length - 1]!.version : null,
    migrations,
    tables,
    runtimes,
  };
}

function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, n);
}

// Accept Host headers that point to loopback, with or without the bound port.
// Rejecting non-loopback Hosts closes the DNS-rebinding hole: a malicious
// site can resolve attacker.com to 127.0.0.1 in the browser but cannot
// forge a Host header browsers send automatically.
export function isLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const lower = host.toLowerCase();
  return (
    lower === "localhost" ||
    lower === `localhost:${port}` ||
    lower === "127.0.0.1" ||
    lower === `127.0.0.1:${port}` ||
    lower === "[::1]" ||
    lower === `[::1]:${port}`
  );
}

// Browser Origin headers are set automatically and cannot be spoofed by
// page-level JS. A request with a non-loopback Origin reaching loopback
// means the user is on attacker.com — the page is trying to read our data.
export function isLoopbackOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return false;
  const lower = origin.toLowerCase();
  return (
    lower === `http://localhost:${port}` ||
    lower === `http://127.0.0.1:${port}` ||
    lower === `http://[::1]:${port}`
  );
}

// Parses NLM_ALLOWED_ORIGINS (comma-separated origin URLs) into a set of
// trusted origins and the hosts derived from them. Called once at middleware
// install time so env is read once, not per request.
export function parseAllowedOrigins(raw: string): { origins: Set<string>; hosts: Set<string> } {
  const origins = new Set<string>();
  const hosts = new Set<string>();
  for (const entry of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    origins.add(entry);
    try {
      hosts.add(new URL(entry).host);
    } catch {
      // ignore malformed entries
    }
  }
  return { origins, hosts };
}

const VALID_MODES: ReadonlyArray<RecallMode> = ["keyword", "semantic", "hybrid"];
const VALID_KINDS: ReadonlyArray<RecallKindFilter> = ["decision", "open"];
const VALID_FACT_KINDS: ReadonlyArray<FactKind> = ["decision", "open", "attribute"];

/**
 * Hono context Variables (program spec §3 M3): `installLocalOnlyMiddleware`
 * resolves the request's tenant exactly once (host/origin checks, then
 * hosted/local/cookie/token auth) and stashes it via `c.set("tenantId", …)`;
 * every downstream route handler reads it back via `c.get("tenantId")`
 * instead of the composition-time `DEFAULT_TEAM_ID` constant M2 used as a
 * placeholder.
 */
export interface AppEnv {
  readonly Variables: {
    tenantId: string;
  };
}

function trackWork<T>(deps: HttpDeps, work: Promise<T>): Promise<T> {
  return deps.workTracker?.track(work) ?? work;
}

/** Record one HTTP recall-route call into the SLO store (T3332), labelled
 *  source "http". The hook lane (x-recall-source: hook) is skipped — it is
 *  already measured through the hook-log tail, and double counting would mix
 *  the pull path with the hook path the MCP SLO section must stay separate
 *  from. */
function recordHttpRecall(
  deps: HttpDeps,
  tool: string,
  source: string,
  startMs: number,
  outcome: "ok" | "timeout" | "error" | "degraded",
  reason?: string,
): void {
  if (source === "hook" || !deps.slo?.recordRecall) return;
  deps.slo.recordRecall(tool, outcome, Math.max(0, Date.now() - startMs),
    { source: "http", ...(reason === undefined ? {} : { reason }) });
}

export function createApp(deps: HttpDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // T1770: name the request in the active-job set, so a `[loop] stall` during a
  // recall or MCP call says which route instead of "no tracked job".
  app.use("*", (c, next) => withActiveJob(`http ${c.req.method} ${c.req.path}`, next));
  if (deps.workTracker) {
    const tracker = deps.workTracker;
    app.use("*", async (c, next) => {
      const done = tracker.beginRequest();
      if (!done) return c.json({ error: "server shutting down" }, 503);
      try { await next(); } finally { done(); }
    });
  }
  const boundPort = process.env["NLM_PORT"] ? Number.parseInt(process.env["NLM_PORT"], 10) : Number.parseInt(DEFAULT_NLM_PORT, 10);

  installLocalOnlyMiddleware(app, boundPort, deps);
  installHostedModeGate(app);
  registerHealthRoute(app, deps);
  registerNxtosSessionStartRoute(app, deps);
  registerMcpRoute(app, deps);
  registerRecallRoutes(app, deps);
  registerHookRoutes(app);
  registerHermesAgentHookRoutes(app, deps);
  registerFactRoutes(app, deps);
  registerLiveRoutes(app, deps);
  registerDatasetRoute(app, deps);
  registerDataManagementRoutes(app, deps);
  registerActionRoutes(app, deps);
  registerClassifierRoutes(app, deps);
  registerDreamingRoutes(app, deps);
  registerEmbedderRoutes(app, deps);
  registerSourceRoutes(app, deps);
  registerIngestRoute(app, deps);
  registerProviderRoutes(app, deps);
  registerSessionRoute(app, deps);
  registerSignalRoutes(app, deps);
  registerVoiceRoutes(app, deps);
  registerJobRoutes(app, deps);

  const nonceStore = createNonceStore();
  registerNonceRoute(app, nonceStore);

  if (deps.uiDist) {
    installUiGate(app);
    registerUiAuthRoutes(app, nonceStore);
    mountSpa(app, deps.uiDist);
  }

  return app;
}

function registerNonceRoute(app: Hono<AppEnv>, nonceStore: NonceStore): void {
  // Bearer-protected via the existing /api/* gate. The CLI calls this
  // with NLM_MCP_TOKEN already in its env (autoloaded), gets a nonce,
  // then opens /ui/auth?nonce=<short-lived-single-use> in the browser.
  app.post("/api/ui-bootstrap-nonce", (c) => {
    const minted = nonceStore.mint();
    return c.json(minted);
  });
}

// ── Local-only access middleware (defense in depth on top of 127.0.0.1 bind) ──
//
// Threat model: server binds to loopback so external network is blocked.
// What's left:
//   1. DNS rebinding from a malicious tab — Host check blocks it
//   2. Browser drive-by from a cross-origin tab — Origin check blocks it
//   3. Port forwarding (ssh -L, ngrok) reaching another machine — auth blocks it
//
// Auth is opt-in via NLM_UI_AUTH=cookie. Default is off because the median
// user is alone on their Mac and loopback bind is already the boundary —
// forcing them to bootstrap a cookie just to load /ui/pulse is hostile UX.
// Users who actually expose the port (Tailscale, ssh -L) flip the toggle
// via `nlm config ui-auth on`.
function uiAuthMode(): "cookie" | "none" {
  return process.env["NLM_UI_AUTH"] === "cookie" ? "cookie" : "none";
}

/**
 * Tenant resolution + auth for every /api/* request (program spec §3, M3).
 * Host/Origin checks are network-position defenses and stay skippable under
 * VITEST/NODE_ENV=test (in-process `app.request()` calls carry no real
 * socket). Tenant resolution does NOT skip under that flag — the contract's
 * token-swap case (spec §6 case 8) and any other test that wires a real
 * `teamTokens` store must exercise the actual resolveTeamByToken path, not a
 * bypass, so a garbage token really does 401 inside a `vitest` run.
 *
 * Resolution order:
 *   1. Hosted mode (NLM_HOSTED=1): a resolvable Bearer token is mandatory.
 *      No cookie fallback, no ungated fallback — absent/unresolvable token
 *      is 401 before any corpus read, always.
 *   2. Local mode, NLM_UI_AUTH unset ("none", the default): zero UX change
 *      from pre-M3 — requests resolve to DEFAULT_TEAM_ID. A resolvable
 *      Bearer token is still honored when presented (lets local multi-team
 *      dev and in-process tests exercise real resolution), but nothing is
 *      ever rejected in this mode — that's the point of leaving auth off.
 *   3. Local mode, NLM_UI_AUTH=cookie: the existing HMAC session cookie
 *      (still keyed off NLM_MCP_TOKEN directly — unchanged, local-only
 *      concern) resolves to DEFAULT_TEAM_ID. A Bearer token resolves via
 *      the same team_tokens lookup as every other transport instead of the
 *      old exact-string compare; unresolved token or no credential is 401.
 */
function installLocalOnlyMiddleware(app: Hono<AppEnv>, boundPort: number, deps: HttpDeps): void {
  const skipLocalGate = !!process.env["VITEST"] || process.env["NODE_ENV"] === "test";
  const extras = parseAllowedOrigins(process.env["NLM_ALLOWED_ORIGINS"] ?? "");
  app.use("/api/*", async (c, next) => {
    if (!skipLocalGate) {
      const host = c.req.header("host");
      if (!isLoopbackHost(host, boundPort) && !extras.hosts.has(host?.toLowerCase() ?? "")) {
        return c.json({ error: "host header not allowed" }, 403);
      }
    }
    if (c.req.path === "/api/health" || c.req.path === "/api/health/slo") {
      // T1771: the SLO endpoint carries the same credential-free local liveness
      // contract as /api/health (counts and gauges only, no corpus or transcript
      // content), so it shares the health-route skip; loopback Host is still
      // enforced above. /api/health/ingest deliberately stays fully gated.
      return next();
    }
    if (!skipLocalGate) {
      const origin = c.req.header("origin");
      if (origin !== undefined && !isLoopbackOrigin(origin, boundPort) && !extras.origins.has(origin.toLowerCase())) {
        return c.json({ error: "origin not allowed" }, 403);
      }
    }

    const auth = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(\S+)$/i.exec(auth);
    const presentedToken = match?.[1];

    if (isHostedMode()) {
      const resolved = deps.teamTokens ? await resolveTeamByToken(deps.teamTokens, presentedToken) : null;
      if (!resolved) return c.json({ error: "unauthorized" }, 401);
      c.set("tenantId", resolved.teamId);
      return next();
    }

    if (uiAuthMode() === "none") {
      // Auth disabled by user (or never configured). Loopback Host + Origin
      // checks already passed. A resolvable token still wins when present;
      // otherwise fall back to the single local operator team exactly as
      // before M3 — this mode never rejects a request.
      const resolved = presentedToken && deps.teamTokens
        ? await resolveTeamByToken(deps.teamTokens, presentedToken)
        : null;
      c.set("tenantId", resolved ? resolved.teamId : DEFAULT_TEAM_ID);
      return next();
    }

    const token = process.env["NLM_MCP_TOKEN"];
    if (!token) {
      // Misconfig: NLM_UI_AUTH=cookie but no token to key the HMAC. Fail
      // closed — silently dropping to no-auth would be a worse surprise.
      return c.json({ error: "NLM_UI_AUTH=cookie requires NLM_MCP_TOKEN to be set" }, 500);
    }
    // UI session cookie (HMAC of the token, set by /ui/auth bootstrap).
    // Carries the browser's API calls and survives token-stable restarts.
    // Local-only concern (program spec §3 M3): unchanged, always resolves
    // to the single local operator team.
    const cookies = parseCookies(c.req.header("cookie"));
    if (verifySessionCookie(cookies[SESSION_COOKIE_NAME], token)) {
      // Rolling expiry: every authenticated hit re-issues Set-Cookie so an
      // actively-used session never sees an expiry. Only 30 days of true
      // inactivity force a re-bootstrap.
      c.header("Set-Cookie", buildSessionCookie(deriveSessionValue(token)));
      c.set("tenantId", DEFAULT_TEAM_ID);
      return next();
    }
    // Bearer: programmatic clients (Hermes WebUI, agents, the MCP path).
    // Resolved via the same team_tokens lookup every other transport uses.
    const resolved = presentedToken && deps.teamTokens
      ? await resolveTeamByToken(deps.teamTokens, presentedToken)
      : null;
    if (resolved) {
      c.set("tenantId", resolved.teamId);
      return next();
    }
    return c.json({ error: "unauthorized" }, 401);
  });
}

// ── Hosted-mode gate (program spec §4.6, M2 plan Wave C3; M6 retired the
//    M6-FILTER class) ──────────────────────────────────────────────────
//
// Under NLM_HOSTED=1, one disposition class is hard-disabled before any
// handler logic runs:
//
//   LOCAL      — single-operator, whole-DB surfaces (dataset projection,
//                backup/restore, data stats, the process-global classifier
//                swap). Never tenant-reachable in hosted mode; there is no
//                per-tenant meaning to "the whole DB".
//
// The file-state surfaces (citation log, query/fact-query logs, hook-memo
// files) previously sat behind an M6-FILTER disposition here until their
// underlying JSONL state became tenant-attributed (core/tenancy/
// tenant-state-path.ts) — every handler below now passes the request's
// resolved `c.get("tenantId")` into those reads/writes, so they're reachable
// in hosted mode like any other tenant-scoped route.
//
// One exhaustive path+method list, one middleware, checked before every
// registerXxxRoutes call below so no handler for a gated path ever runs
// under NLM_HOSTED=1. Local mode (NLM_HOSTED unset) takes the `next()`
// fast-path unconditionally — zero behavior change.
type HostedDisposition = "LOCAL";

const HOSTED_GATED_ROUTES: ReadonlyArray<{ method: string; path: string; disposition: HostedDisposition }> = [
  { method: "GET", path: "/api/dataset", disposition: "LOCAL" },
  { method: "GET", path: "/api/data/backup", disposition: "LOCAL" },
  { method: "POST", path: "/api/data/restore", disposition: "LOCAL" },
  { method: "GET", path: "/api/data/stats", disposition: "LOCAL" },
  { method: "GET", path: "/api/health/ingest", disposition: "LOCAL" },
  // SLO counters aggregate the whole install (hook-lane outcomes, loop stalls,
  // ingest lag) — no per-tenant meaning, same LOCAL class as the ingest lag.
  { method: "GET", path: "/api/health/slo", disposition: "LOCAL" },
  { method: "POST", path: "/api/classifier", disposition: "LOCAL" },
  { method: "PUT", path: "/api/classifier/settings", disposition: "LOCAL" },
  // Process-global dreaming lane (the scheduler's background passes) — a
  // single-operator knob with no per-tenant meaning, same LOCAL class as
  // the classifier settings entries above.
  { method: "GET", path: "/api/dreaming", disposition: "LOCAL" },
  { method: "POST", path: "/api/dreaming", disposition: "LOCAL" },
  { method: "GET", path: "/api/embedder/settings", disposition: "LOCAL" },
  { method: "PUT", path: "/api/embedder/settings", disposition: "LOCAL" },
  { method: "POST", path: "/api/embedder/test", disposition: "LOCAL" },
  // Single-operator process supervision — starting/stopping the daemon's
  // own reprocess child has no per-tenant meaning, same LOCAL class as the
  // classifier swap above.
  { method: "POST", path: "/api/jobs/reprocess", disposition: "LOCAL" },
  { method: "DELETE", path: "/api/jobs/reprocess", disposition: "LOCAL" },
];

function installHostedModeGate(app: Hono<AppEnv>): void {
  const gated = new Map<string, HostedDisposition>();
  for (const r of HOSTED_GATED_ROUTES) gated.set(`${r.method} ${r.path}`, r.disposition);

  app.use("/api/*", async (c, next) => {
    if (!isHostedMode()) return next();
    const disposition = gated.get(`${c.req.method} ${c.req.path}`);
    if (disposition) {
      return c.json(
        { error: `route disabled in hosted mode (disposition: ${disposition})`, disposition },
        403,
      );
    }
    return next();
  });
}

// ── UI session-cookie gate ───────────────────────────────────────────
//
// Closes the port-forward bypass: any client reaching localhost:3940
// could previously set Host + Origin headers and bypass the Bearer check
// to fetch /api/*. Putting the static UI behind cookie auth too means
// an attacker can no longer fetch /ui/* to discover anything useful,
// AND the SPA's /api/* fetches now carry a cookie that requires the
// shared secret to mint (see ui-auth.ts for the HMAC contract).
//
// `nlm ui` is the bootstrap path — it opens /ui/auth?t=<token>, which
// validates and sets the cookie. After that the cookie carries every
// subsequent /ui/* and /api/* call.
function installUiGate(app: Hono<AppEnv>): void {
  const skipGate = !!process.env["VITEST"] || process.env["NODE_ENV"] === "test";
  app.use("/ui/*", async (c, next) => {
    if (skipGate) return next();
    if (uiAuthMode() === "none") return next();
    const token = process.env["NLM_MCP_TOKEN"];
    if (!token) return next();
    // Auth bootstrap and logout must be reachable without a valid cookie —
    // otherwise users with a stale/forged cookie couldn't sign in or out.
    if (c.req.path === "/ui/auth" || c.req.path === "/ui/logout") return next();
    const cookies = parseCookies(c.req.header("cookie"));
    if (verifySessionCookie(cookies[SESSION_COOKIE_NAME], token)) {
      // Rolling expiry: any /ui/* page load extends the session another 30
      // days from today. Means a user who hits the UI weekly never sees a
      // login page.
      c.header("Set-Cookie", buildSessionCookie(deriveSessionValue(token)));
      return next();
    }
    const here = c.req.path;
    return c.redirect(`/ui/auth?next=${encodeURIComponent(here)}`);
  });
}

function registerUiAuthRoutes(app: Hono<AppEnv>, nonceStore: NonceStore): void {
  app.get("/ui/auth", (c) => {
    const token = process.env["NLM_MCP_TOKEN"];
    const next = sanitizeNextPath(c.req.query("next"));
    if (!token) {
      // No token configured → nothing to authenticate against. Send the
      // user straight in; the /api/* gate is also pass-through in this mode.
      return c.redirect(next);
    }
    const nonce = c.req.query("nonce");
    if (nonce && nonceStore.redeem(nonce)) {
      c.header("Set-Cookie", buildSessionCookie(deriveSessionValue(token)));
      return c.redirect(next);
    }
    // Missing/expired/forged nonce → render the same instructions page.
    // No discrimination in the response: an attacker can't tell whether
    // their nonce was wrong, expired, already redeemed, or never existed.
    return c.html(renderAuthPage());
  });

  app.post("/ui/logout", (c) => {
    c.header("Set-Cookie", buildClearCookie());
    return c.redirect("/ui/auth");
  });
}

function renderAuthPage(): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>nlm-memory</title>
<style>
  body{background:#111;color:#ddd;font:14px/1.5 -apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
  main{background:#1a1a1a;border:1px solid #333;border-radius:8px;padding:24px;max-width:420px}
  h1{font-size:16px;margin:0 0 8px}
  p{color:#aaa;margin:0 0 10px;font-size:13px}
  p:last-child{margin-bottom:0}
  code{background:#0a0a0a;color:#eee;padding:2px 6px;border-radius:3px;font-family:ui-monospace,monospace}
  .hint{color:#666;font-size:12px}
</style></head>
<body><main>
  <h1>nlm-memory</h1>
  <p>Run <code>nlm ui</code> from a terminal on this machine to sign in.</p>
  <p class="hint">Sessions roll forward on every visit, so this page only appears after ~30 days of inactivity. To turn auth off entirely, run <code>nlm config ui-auth off</code>.</p>
</main></body></html>`;
}

function registerHealthRoute(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/health", async (c) => {
    if (deps.nxtosSessionStarts) c.header("X-NLM-NxtOS-Session-Start", "1");
    const snap = corpusSnapshot();
    const corpus = snap
      ? { state: snap.state, dbBytes: snap.dbBytes, sessions: snap.sessions, entities: snap.entities, lastComputedAt: snap.lastComputedAt }
      : null;
    // Cache-only read (see check.ts) — never fetches the registry, so this
    // stays fast and never fails the health check when npm is unreachable.
    const cachedUpdate = await getCachedUpdateStatus({
      currentVersion: pkg.version,
      ...deps.updateCheckDeps,
    });
    const update = {
      current: cachedUpdate.current,
      latest: cachedUpdate.disabled ? null : cachedUpdate.latest,
      behind: cachedUpdate.disabled ? false : cachedUpdate.behind,
    };
    // "idle" (never started, or this daemon process's initial state — see
    // job-supervisor.ts) reports as `job: null` rather than an idle block:
    // an operator polling /api/health wants to know whether a run exists,
    // not to distinguish "never run" from a five-field block of zeros.
    const jobSnap: JobSnapshot | null = deps.jobSupervisor ? deps.jobSupervisor.snapshot() : null;
    const job = jobSnap && jobSnap.state !== "idle" ? jobSnap : null;
    const embedJobSnap: JobSnapshot | null = deps.embedder ? deps.embedder.jobs.snapshot() : null;
    const embedJob = embedJobSnap && embedJobSnap.state !== "idle" ? embedJobSnap : null;
    return c.json({ status: "ok", service: "nlm-memory", version: pkg.version, warmup: warmupSnapshot(), embedding: laneHealthSnapshot(), embedInflight: inflightSnapshot(), embedBreaker: recallEmbedBreaker.snapshot(), factEmbeddings: factEmbedSnapshot(), corpus, update, job, embedJob, diskGuard: deps.diskGuard ? deps.diskGuard() : null });
  });

  app.get("/api/health/ingest", async (c) => {
    if (!deps.ingestLag) return c.json({ error: "ingest lag monitor not wired" }, 503);
    return c.json(await deps.ingestLag.get());
  });

  // SLO rollup (T1771): rolling-window actuals for the four daemon targets,
  // with the breached target names. Fixtures exercise the math in
  // tests/unit/core/health/slo-metrics.test.ts; this route is thin.
  // The env read lives here, at the entry point (T3360 review): the pure
  // computation takes the basis via SloComputeOptions and never reads env.
  app.get("/api/health/slo", (c) => {
    const snapshot = deps.slo?.snapshot;
    if (!snapshot) return c.json({ error: "slo metrics not wired" }, 503);
    const raw = c.req.query("window") ?? "24h";
    if (raw !== "24h" && raw !== "7d") {
      return c.json({ error: `unknown window "${raw}" (expected "24h" or "7d")` }, 400);
    }
    return c.json(buildSloResponse(snapshot(), raw, Date.now(), SLO_TARGETS, {
      hookPromptRecallOff: !promptRecallEnabled(),
    }));
  });

  // Passive update poll for the UI. Same daily-cached check the CLI
  // startup banner uses — see src/core/update-check/check.ts for the
  // no-telemetry contract this honors.
  app.get("/api/update-status", async (c) => {
    const status = await getUpdateStatus({ currentVersion: pkg.version });
    return c.json(status);
  });
}

function registerNxtosSessionStartRoute(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.post("/api/nxtos/session-start", async (c) => {
    if (!deps.nxtosSessionStarts) return c.json({ error: "session-start unavailable" }, 503);
    if (new URL(c.req.url).search) return c.json({ error: "invalid request" }, 400);
    const reader = c.req.raw.body?.getReader();
    if (!reader) return c.json({ error: "invalid request" }, 400);
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 1024) {
        await reader.cancel();
        return c.json({ error: "request too large" }, 413);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return c.json({ error: "invalid request" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        typeof (body as Record<string, unknown>)["sessionId"] !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test((body as { sessionId: string }).sessionId)) {
      return c.json({ error: "invalid request" }, 400);
    }
    await deps.nxtosSessionStarts.record(c.get("tenantId"), (body as { sessionId: string }).sessionId);
    return c.body(null, 204);
  });
}

// ── MCP over HTTP (for container agents — e.g. Hermes WebUI) ─────────
// Stateless: one transport + McpServer instance per request, no in-memory
// session state. Bearer token from NLM_MCP_TOKEN is mandatory.
// The existing stdio MCP path (nlm mcp / .mcp.json) is untouched.
function registerMcpRoute(app: Hono<AppEnv>, deps: HttpDeps): void {
  if (!deps.mcpDeps) return;
  if (!deps.teamTokens) {
    throw new Error(
      "teamTokens must be wired when mcpDeps is provided — " +
      "refusing to mount an unauthenticated /mcp endpoint",
    );
  }
  const capturedMcpDeps = {
    ...deps.mcpDeps,
    ...(deps.workTracker ? { workTracker: deps.workTracker } : {}),
  };
  const teamTokens = deps.teamTokens;
  app.all("/mcp", async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(\S+)$/i.exec(auth);
    const resolved = await resolveTeamByToken(teamTokens, match?.[1]);
    if (!resolved) {
      return c.json({ error: "unauthorized" }, 401);
    }
    // No sessionIdGenerator = stateless mode: no session ID in responses,
    // no session validation. Correct for per-request agent calls.
    const transport = new WebStandardStreamableHTTPServerTransport({});
    const server = createMcpServer(capturedMcpDeps, resolved.teamId);
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
}

function registerRecallRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/recall", async (c) => {
    // Composition point for this request (program spec §3 M3): the tenant
    // the general gate resolved from the Bearer token / cookie / local-mode
    // default, stashed on the Hono context by installLocalOnlyMiddleware.
    const tenantId = c.get("tenantId");
    const q = c.req.query("q") ?? "";
    const entity = c.req.query("entity");
    const kind = c.req.query("kind");
    const mode = (c.req.query("mode") ?? "keyword") as string;
    const limitStr = c.req.query("limit");
    const conversationIdParam = c.req.query("conversation_id");

    if (kind !== undefined && !VALID_KINDS.includes(kind as RecallKindFilter)) {
      return c.json({ error: "kind must be 'decision', 'open', or omitted" }, 400);
    }
    if (!VALID_MODES.includes(mode as RecallMode)) {
      return c.json({ error: "mode must be 'keyword', 'semantic', or 'hybrid'" }, 400);
    }
    const limit = limitStr === undefined ? 20 : Number.parseInt(limitStr, 10);
    if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
      return c.json({ error: "limit must be 1..100" }, 400);
    }

    // Rewrite resolution: the hot-path hook caller always sets
    // `x-recall-source: hook`, and that header force-disables the LLM
    // rewrite step regardless of the `?rewrite=...` query string. This
    // protects the ~400ms hook latency budget even if a misconfigured
    // hook caller passes rewrite=true. MCP and direct HTTP callers honor
    // the query param; default is false at the HTTP layer.
    const source = c.req.header("x-recall-source") ?? "http";
    const runtime = c.req.header("x-recall-runtime") ?? null;
    const rewriteParam = c.req.query("rewrite");
    let rewrite: boolean | undefined;
    if (source === "hook") {
      rewrite = false;
    } else if (rewriteParam !== undefined) {
      rewrite = rewriteParam === "true" || rewriteParam === "1";
    }

    // Spec G.2: `?withFacts=true` (or hook source = automatic) attaches
    // a relatedFacts array. Hooks get facts by default; other callers
    // opt in via the query param.
    const factsParam = c.req.query("withFacts");
    let withRelatedFacts: boolean | undefined;
    if (factsParam !== undefined) {
      withRelatedFacts = factsParam === "true" || factsParam === "1";
    } else if (source === "hook") {
      withRelatedFacts = true;
    }

    // Learner evidence (spec 2026-10-06): `?withConcepts=true` (or hook
    // source = automatic) attaches a relatedConcepts array. Same posture
    // as facts; empty when no enrollments match, so non-learner callers
    // see zero behavior change.
    const conceptsParam = c.req.query("withConcepts");
    let withRelatedConcepts: boolean | undefined;
    if (conceptsParam !== undefined) {
      withRelatedConcepts = conceptsParam === "true" || conceptsParam === "1";
    } else if (source === "hook") {
      withRelatedConcepts = true;
    }

    // Spec §E: `?withExemplars=true` attaches relatedExemplars (passive code exemplar recall).
    const withExemplars = c.req.query("withExemplars") === "true";

    // Task #303: superseded sessions are opt-in over HTTP and DEFAULT OFF.
    // The prompt + session-start hooks call this endpoint and pass no
    // `include_superseded`, so their strict exclusion (d9ee06b) is preserved.
    const supersededParam = c.req.query("include_superseded");
    const includeSuperseded =
      supersededParam === "true" || supersededParam === "1" ? true : undefined;

    const property = c.req.query("property");
    try { await requireProperty(tenantId, property, deps.properties); } catch (e) { return c.json({ error: String(e) }, 400); }
    const query: RecallQuery = {
      ...(property !== undefined ? { property } : {}),
      query: q,
      mode: mode as RecallMode,
      limit,
      ...(entity !== undefined ? { entity } : {}),
      ...(kind !== undefined ? { kind: kind as RecallKindFilter } : {}),
      ...(rewrite !== undefined ? { rewrite } : {}),
      ...(withRelatedFacts !== undefined ? { withRelatedFacts } : {}),
      ...(withRelatedConcepts !== undefined ? { withRelatedConcepts } : {}),
      ...(withExemplars ? { withRelatedExemplars: true } : {}),
      ...(includeSuperseded !== undefined ? { includeSuperseded } : {}),
    };
    const recallStartMs = Date.now();
    let result: Awaited<ReturnType<typeof deps.recall.search>>;
    try {
      result = await deps.recall.search(tenantId, query, ...(deps.workTracker ? [{ workTracker: deps.workTracker }] as const : []));
    } catch (e) {
      recordHttpRecall(deps, "recall_sessions", source, recallStartMs, mcpClassifyError(e));
      throw e;
    }
    recordHttpRecall(deps, "recall_sessions", source, recallStartMs,
      result.modeUnavailable ? "degraded" : "ok", result.modeUnavailable);

    // Fire-and-forget telemetry — never blocks the response.
    void trackWork(deps, logQuery(
      tenantId,
      {
        source,
        runtime,
        query: q || null,
        entity: entity ?? null,
        kind: (kind as RecallKindFilter | undefined) ?? null,
        mode: mode as RecallMode,
        limit,
        nResults: result.total,
        returnedIds: result.results.map((r) => r.id),
        ...((result.relatedExemplars ?? []).length > 0
          ? { returnedExemplarIds: (result.relatedExemplars ?? []).map((e) => e.id) }
          : {}),
        ...(result.timingsMs !== undefined ? { timingsMs: result.timingsMs } : {}),
        ...(conversationIdParam !== undefined ? { conversationId: conversationIdParam } : {}),
      },
      ...(deps.queryLogPath !== undefined ? [deps.queryLogPath] : []),
    ));

    return c.json(result);
  });

  app.get("/api/recall/stats", async (c) => {
    const tenantId = c.get("tenantId");
    const daysStr = c.req.query("days") ?? "7";
    const days = Number.parseInt(daysStr, 10);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      return c.json({ error: "days must be 1..365" }, 400);
    }
    const stats = await recallStats(
      tenantId,
      days,
      ...(deps.queryLogPath !== undefined ? [deps.queryLogPath] : []),
    );
    return c.json(stats);
  });

  app.get("/api/recall/recent", (c) => {
    const tenantId = c.get("tenantId");
    // Cap raised from 200: consumers strip probe traffic client-side, so the
    // window has to hold a full day of RAW entries. A host emitting ~800
    // probes/day filled all 200 rows with probes inside 7h, and the digest
    // reported "0 queries yesterday" on a day with 27 real ones (2026-08-13).
    const limit = parseLimit(c.req.query("limit"), 50, 5000);
    const entries = recentQueryLog(
      tenantId,
      limit,
      ...(deps.queryLogPath !== undefined ? [deps.queryLogPath] : []),
    );
    return c.json({ entries });
  });

  // Citation events from the Stop hook. One POST per surfaced ID the
  // assistant cited in its response. Feeds the recall precision metric.
  app.post("/api/recall/cite-event", async (c) => {
    const tenantId = c.get("tenantId");
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const conversationId = body["conversation_id"];
    const citedId = body["cited_id"];
    if (typeof conversationId !== "string" || !conversationId) {
      return c.json({ error: "conversation_id required" }, 400);
    }
    if (typeof citedId !== "string" || !citedId) {
      return c.json({ error: "cited_id required" }, 400);
    }
    const responsePreview = body["response_preview"];
    const kind = body["kind"];
    await appendCitation(
      tenantId,
      {
        conversationId,
        citedId,
        ...(kind === "tool_use" || kind === "prose" ? { kind } : {}),
        ...(typeof responsePreview === "string"
          ? { responsePreview }
          : {}),
      },
      ...(deps.citationLogPath !== undefined ? [deps.citationLogPath] : []),
    );
    return c.json({ ok: true });
  });

  app.get("/api/recall/cite-stats", async (c) => {
    const tenantId = c.get("tenantId");
    const daysStr = c.req.query("days") ?? "7";
    const days = Number.parseInt(daysStr, 10);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      return c.json({ error: "days must be 1..365" }, 400);
    }
    const stats = await citationStats(
      tenantId,
      days,
      ...(deps.citationLogPath !== undefined ? [deps.citationLogPath] : []),
    );
    return c.json(stats);
  });

  // Explicit citation from the cite_session MCP tool. One POST per session
  // the agent explicitly declares it referenced. Source is always "mcp_tool"
  // so the training extractor can distinguish deterministic tool citations
  // from stop-hook detected prose citations.
  app.post("/api/citation/explicit", async (c) => {
    const tenantId = c.get("tenantId");
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const id = body["id"];
    if (typeof id !== "string" || !id) {
      return c.json({ error: "id required" }, 400);
    }
    await appendCitation(
      tenantId,
      {
        conversationId:
          typeof body["conversation_id"] === "string"
            ? body["conversation_id"]
            : (resolveConversationForSession(tenantId, id) ?? "mcp_tool"),
        citedId: id,
        kind: "tool_use",
        ...(typeof body["reason"] === "string" ? { responsePreview: body["reason"] } : {}),
      },
      ...(deps.citationLogPath !== undefined ? [deps.citationLogPath] : []),
    );
    return c.json({ logged: true, id, source: "mcp_tool" });
  });
}

// ── Hook endpoints (Phase 1d) ─────────────────────────────────────────────
function registerHookRoutes(app: Hono<AppEnv>): void {
  // PreCompact hook: flush surfaced-ID memo for the compacting conversation
  // and stamp a compaction record so post-compaction recalls don't get
  // suppressed by stale "already surfaced" gates.
  // Payload: { conversation_id, transcript_path?, surfaced_set?, ts? }
  app.post("/api/hook/pre-compact", async (c) => {
    const tenantId = c.get("tenantId");
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const conversationId = body["conversation_id"];
    if (typeof conversationId !== "string" || !conversationId) {
      return c.json({ error: "conversation_id required" }, 400);
    }
    const flushed = loadSurfaced(tenantId, conversationId).size;
    clearSurfaced(tenantId, conversationId);
    const compactedAt = new Date().toISOString();
    // Mirrors hook-log.ts's own path derivation (core/tenancy/tenant-state-path.ts):
    // the default team's log honors NLM_HOOK_LOG; every other tenant is isolated
    // under ~/.nlm/tenants/<tenantId>/hook-log.jsonl. This route writes a
    // differently-shaped record (`kind: "pre-compact"`) than appendHookLog's
    // HookLogEntry, so it can't reuse that function directly, but must still
    // land in the same tenant-scoped file.
    const logPath =
      tenantId === DEFAULT_TEAM_ID
        ? (process.env["NLM_HOOK_LOG"] ?? tenantStatePath(tenantId, "hook-log.jsonl"))
        : tenantStatePath(tenantId, "hook-log.jsonl");
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(
        logPath,
        `${JSON.stringify({ ts: compactedAt, kind: "pre-compact", conversationId, flushed })}\n`,
        "utf8",
      );
    } catch {
      // Log failure must not fail the endpoint.
    }
    return c.json({ ok: true, flushed, compacted_at: compactedAt });
  });
}

// ── NousResearch Hermes Agent lifecycle hooks ─────────────────────────────
//
// Python plugin (~/.hermes/plugins/nlm-memory/__init__.py) calls these
// endpoints for the 6 events it registers with ctx.register_hook().
//
// pre_llm_call  → POST /api/hook/hermes-agent/pre-turn  (recall + inject)
// post_llm_call → POST /api/hook/hermes-agent/post-turn (citation detect)
// on_session_{start,end,finalize,reset} → POST /api/hook/hermes-agent/session-lifecycle
function registerHermesAgentHookRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  registerPreTurnRoute(app, deps, "/api/hook/hermes-agent/pre-turn", () => true);
  // Nxt's host calls this before a native turn. The operator's one switch for
  // ambient recall (NLM_HOOK_PROMPT_RECALL, off by default) decides whether it
  // answers; Nxt still has the recall tools either way.
  registerPreTurnRoute(app, deps, "/api/hook/nxt/pre-turn", promptRecallEnabled);

  // post-turn: scan assistant_response for session IDs that were surfaced in
  // this conversation and log prose citation events.
  app.post("/api/hook/hermes-agent/post-turn", async (c) => {
    const tenantId = c.get("tenantId");
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const sessionId = body["session_id"];
    const assistantResponse = body["assistant_response"];
    if (typeof sessionId !== "string" || !sessionId) {
      return c.json({ error: "session_id required" }, 400);
    }
    if (typeof assistantResponse !== "string" || !assistantResponse) {
      return c.json({ ok: true, cited: 0 });
    }
    const surfacedIds = [...loadSurfaced(tenantId, sessionId)];
    const cited: string[] = [];
    for (const id of surfacedIds) {
      if (assistantResponse.includes(id)) cited.push(id);
    }
    const preview = assistantResponse.slice(0, 200);
    for (const citedId of cited) {
      await appendCitation(
        tenantId,
        { conversationId: sessionId, citedId, kind: "prose", responsePreview: preview },
        ...(deps.citationLogPath !== undefined ? [deps.citationLogPath] : []),
      );
    }
    return c.json({ ok: true, cited: cited.length });
  });

  // session-lifecycle: memo housekeeping for on_session_{start,end,finalize,reset}.
  // start is a no-op (memo is created lazily). end/finalize/reset clear the memo.
  app.post("/api/hook/hermes-agent/session-lifecycle", async (c) => {
    const tenantId = c.get("tenantId");
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const event = body["event"];
    if (typeof event !== "string" || !["start", "end", "finalize", "reset"].includes(event)) {
      return c.json({ error: "event must be one of: start, end, finalize, reset" }, 400);
    }
    if (event !== "start") {
      const sessionId = body["session_id"];
      if (typeof sessionId === "string" && sessionId) {
        clearSurfaced(tenantId, sessionId);
        clearCited(tenantId, sessionId);
      }
    }
    return c.json({ ok: true, event });
  });
}

function registerPreTurnRoute(app: Hono<AppEnv>, deps: HttpDeps, path: string, enabled: () => boolean): void {
  // pre-turn: run keyword recall against user_message, update the per-session
  // memo to avoid re-surfacing the same sessions within one conversation, and
  // return the formatted pointer block as {"context": "..."}.
  // Returns {"context": null} when there is nothing worth surfacing.
  app.post(path, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const sessionId = body["session_id"];
    const userMessage = body["user_message"];
    if (typeof sessionId !== "string" || !sessionId) {
      return c.json({ error: "session_id required" }, 400);
    }
    if (typeof userMessage !== "string" || !userMessage.trim()) {
      return c.json({ context: null });
    }
    if (!enabled() || classifyPrompt(userMessage) === "generative") {
      return c.json({ context: null });
    }
    try {
      const tenantId = c.get("tenantId");
      const result = await deps.recall.search(tenantId, {
        query: userMessage,
        mode: "keyword",
        limit: 5,
        withRelatedFacts: true,
        withRelatedExemplars: true,
      }, ...(deps.workTracker ? [{ workTracker: deps.workTracker }] as const : []));
      const hits: ReadonlyArray<RecallHitInput> = result.results.map((r) => ({
        id: r.id,
        label: r.label,
        startedAt: r.startedAt,
        matchScore: r.matchScore,
      }));
      const surfaced = loadSurfaced(tenantId, sessionId);
      const selected = selectHits({ hits, surfaced, scoreThreshold: 0, relativeFloor: hermesRelativeFloor(), perFireCap: 3, perConversationCap: 10 });
      if (
        selected.length === 0 &&
        (result.relatedFacts ?? []).length === 0 &&
        (result.relatedExemplars ?? []).length === 0
      ) {
        return c.json({ context: null });
      }
      if (selected.length > 0) {
        recordSurfaced(tenantId, sessionId, selected.map((h) => h.id));
      }
      return c.json({
        context: formatPointerBlock(
          selected,
          result.relatedFacts ?? [],
          (result.relatedExemplars ?? []).map((e): PointerExemplar => ({
            outcome: e.outcome, lang: e.lang, repo: e.repo, taskContext: e.taskContext,
          })),
        ),
      });
    } catch {
      return c.json({ context: null });
    }
  });
}

// ── Fact recall (Phase B.3 surface, exposed over HTTP for the MCP proxy) ──
function registerFactRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/recall/facts", async (c) => {
    if (!deps.factRecall) {
      return c.json({ error: "fact recall not wired in this deployment" }, 503);
    }
    const tenantId = c.get("tenantId");
    const q = c.req.query("q") ?? "";
    const subject = c.req.query("subject");
    const predicate = c.req.query("predicate");
    const kind = c.req.query("kind");
    const mode = (c.req.query("mode") ?? "keyword") as string;
    const includeSuperseded = c.req.query("includeSuperseded") === "true";
    const minConfidenceStr = c.req.query("minConfidence");
    const limitStr = c.req.query("limit");

    if (kind !== undefined && !VALID_FACT_KINDS.includes(kind as FactKind)) {
      return c.json({ error: "kind must be 'decision', 'open', 'attribute', or omitted" }, 400);
    }
    if (!VALID_MODES.includes(mode as RecallMode)) {
      return c.json({ error: "mode must be 'keyword', 'semantic', or 'hybrid'" }, 400);
    }
    const limit = limitStr === undefined ? 10 : Number.parseInt(limitStr, 10);
    if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
      return c.json({ error: "limit must be 1..100" }, 400);
    }
    let minConfidence: number | undefined;
    if (minConfidenceStr !== undefined) {
      minConfidence = Number.parseFloat(minConfidenceStr);
      if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
        return c.json({ error: "minConfidence must be 0..1" }, 400);
      }
    }

    const property = c.req.query("property");
    try { await requireProperty(tenantId, property, deps.properties); } catch (e) { return c.json({ error: String(e) }, 400); }
    const query: FactRecallQuery = {
      ...(property !== undefined ? { property } : {}),
      query: q,
      mode: mode as RecallMode,
      limit,
      includeSuperseded,
      ...(subject !== undefined ? { subject } : {}),
      ...(predicate !== undefined ? { predicate } : {}),
      ...(kind !== undefined ? { kind: kind as FactKind } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
    };
    const recallStartMs = Date.now();
    let result: Awaited<ReturnType<typeof deps.factRecall.search>>;
    try {
      result = await deps.factRecall.search(tenantId, query, ...(deps.workTracker ? [{ workTracker: deps.workTracker }] as const : []));
    } catch (e) {
      recordHttpRecall(deps, "recall_facts", c.req.header("x-recall-source") ?? "http", recallStartMs, mcpClassifyError(e));
      throw e;
    }

    const source = c.req.header("x-recall-source") ?? "http";
    const runtime = c.req.header("x-recall-runtime") ?? null;
    recordHttpRecall(deps, "recall_facts", source, recallStartMs,
      result.modeUnavailable ? "degraded" : "ok", result.modeUnavailable);
    void trackWork(deps, logFactQuery(
      tenantId,
      {
        source,
        runtime,
        query: q || null,
        subject: subject ?? null,
        predicate: predicate ?? null,
        kind: (kind as FactKind | undefined) ?? null,
        mode: mode as RecallMode,
        limit,
        nResults: result.total,
        returnedIds: result.results.map((r) => r.id),
      },
      ...(deps.factQueryLogPath !== undefined ? [deps.factQueryLogPath] : []),
    ));

    const responseBody: typeof result & { hint?: string } = result;
    if (result.total === 0) {
      responseBody.hint = "fact store empty - run nlm backfill-facts to populate";
    }
    return c.json(responseBody);
  });

  app.get("/api/facts/history", async (c) => {
    if (!deps.factStore) {
      return c.json({ error: "fact store not wired in this deployment" }, 503);
    }
    const subject = c.req.query("subject");
    if (!subject) {
      return c.json({ error: "subject is required" }, 400);
    }
    const predicate = c.req.query("predicate");
    const tenantId = c.get("tenantId");
    const property = c.req.query("property");
    try { await requireProperty(tenantId, property, deps.properties); } catch (e) { return c.json({ error: String(e) }, 400); }
    const chains = await deps.factStore.getHistory(tenantId, subject, predicate, property);
    return c.json({ subject, predicate: predicate ?? null, chains });
  });

  app.get("/api/recall/facts/stats", async (c) => {
    const tenantId = c.get("tenantId");
    const daysStr = c.req.query("days") ?? "7";
    const days = Number.parseInt(daysStr, 10);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      return c.json({ error: "days must be 1..365" }, 400);
    }
    const stats = await factRecallStats(
      tenantId,
      days,
      ...(deps.factQueryLogPath !== undefined ? [deps.factQueryLogPath] : []),
    );
    return c.json(stats);
  });
}

function registerLiveRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  // Pre-existing bug fixed in passing (C2): PgSessionStore's recentWrites/
  // recentMarkers are async (return a Promise), but SqliteSessionStore's are
  // synchronous — these handlers must be async + await the call so pg
  // callers get the resolved array, not an unresolved Promise serialized as
  // JSON.
  app.get("/api/live/recent-writes", async (c) => {
    if (!deps.liveStore) return c.json({ writes: [] });
    const tenantId = c.get("tenantId");
    const limit = parseLimit(c.req.query("limit"), 50, 200);
    return c.json({ writes: await deps.liveStore.recentWrites(tenantId, limit) });
  });

  app.get("/api/live/recent-markers", async (c) => {
    if (!deps.liveStore) return c.json({ markers: [] });
    const tenantId = c.get("tenantId");
    const limit = parseLimit(c.req.query("limit"), 50, 200);
    return c.json({ markers: await deps.liveStore.recentMarkers(tenantId, limit) });
  });
}

function registerDatasetRoute(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/dataset", (c) => {
    if (!deps.dbPath) return c.json({ error: "dataset endpoint requires dbPath" }, 503);
    const includePaths = c.req.query("include_paths") === "true";
    return c.json(buildDataset(deps.dbPath, DEFAULT_TEAM_ID, { includePaths }));
  });
}

// ── Data management ─────────────────────────────────────────────
// Storage stats, live-safe backup snapshot, and staged restore.
function registerDataManagementRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/data/stats", async (c) => {
    if (!deps.liveStore || !deps.dbPath) {
      return c.json({ error: "data stats require liveStore + dbPath" }, 503);
    }
    const stats = deps.liveStore instanceof PgSessionStore
      ? await pgDataStats(deps.liveStore.pool)
      : sqliteDataStats(
          (deps.liveStore as import("@core/storage/sqlite-session-store.js").SqliteSessionStore).rawDb(),
          deps.dbPath,
        );
    return c.json(stats);
  });

  app.get("/api/data/backup", async (c) => {
    const adminToken = process.env["NLM_MCP_TOKEN"];
    if (adminToken) {
      const auth = c.req.header("authorization") ?? "";
      const m = /^Bearer\s+(\S+)$/i.exec(auth);
      const given = Buffer.from(m?.[1] ?? "", "utf8");
      const want = Buffer.from(adminToken, "utf8");
      if (!m || given.length !== want.length || !timingSafeEqual(given, want)) {
        return c.json({ error: "unauthorized" }, 401);
      }
    }
    if (!deps.liveStore || !deps.dbPath) {
      return c.json({ error: "backup requires liveStore + dbPath" }, 503);
    }
    // Online backup is a SQLite-only mechanism. PostgreSQL backups are
    // delegated to the database layer (pg_dump / managed-PG snapshots /
    // WAL archiving), not produced in-process by the daemon.
    if (deps.liveStore instanceof PgSessionStore) {
      return c.json({
        error: "daemon backup is SQLite-only; for PostgreSQL use pg_dump or your managed-PG snapshot facility",
      }, 501);
    }
    // Per-request scratch: a unique owner-only (0700) directory holding the
    // backup file. The directory — not a post-hoc chmod — is what closes
    // the pre-chmod umask window, since nobody but the owner can traverse
    // it at any point. The online backup API copies page-by-page while
    // yielding to the event loop, so unlike the previous synchronous
    // VACUUM INTO the heartbeat stays responsive even on multi-GB stores —
    // and the file is streamed with a bounded highWaterMark instead of
    // being buffered whole into memory.
    let scratchDir = "";
    let scratch = "";
    let size = 0;
    try {
      scratchDir = makeOwnerOnlyBackupScratchDir(deps.dbPath);
      scratch = join(scratchDir, "backup.sqlite");
      size = await onlineBackupSnapshot(
        (deps.liveStore as import("@core/storage/sqlite-session-store.js").SqliteSessionStore).rawDb(),
        scratch,
      );
    } catch (e) {
      if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
    if (c.req.raw.signal.aborted) {
      // The client went away during the copy: drop the completed snapshot
      // now instead of handing a stream nobody reads to framework cleanup.
      // Same JSON 500 shape as other setup failures — no new public status.
      rmSync(scratchDir, { recursive: true, force: true });
      return c.json({ error: "client disconnected during backup snapshot" }, 500);
    }
    // Remove the whole scratch directory only after the body has fully
    // drained, the client cancelled, or the stream errored — never before,
    // so a slow reader still gets a complete, live-consistent download.
    const fileStream = createReadStream(scratch);
    let cleaned = false;
    const cleanupScratch = () => {
      if (cleaned) return;
      cleaned = true;
      rmSync(scratchDir, { recursive: true, force: true });
    };
    fileStream.once("close", cleanupScratch);
    fileStream.once("error", cleanupScratch);
    // Belt-and-braces: if the socket dies, tear the file stream down even
    // if the framework hasn't propagated cancellation to the body yet.
    c.req.raw.signal.addEventListener("abort", () => fileStream.destroy(), { once: true });
    const stamp = new Date().toISOString().slice(0, 10);
    c.header("Content-Type", "application/x-sqlite3");
    c.header("Content-Disposition", `attachment; filename="nlm-memory-backup-${stamp}.sqlite"`);
    c.header("Content-Length", String(size));
    return c.body(Readable.toWeb(fileStream) as ReadableStream);
  });

  app.post("/api/data/restore", async (c) => {
    const adminToken = process.env["NLM_MCP_TOKEN"];
    if (adminToken) {
      const auth = c.req.header("authorization") ?? "";
      const m = /^Bearer\s+(\S+)$/i.exec(auth);
      const given = Buffer.from(m?.[1] ?? "", "utf8");
      const want = Buffer.from(adminToken, "utf8");
      if (!m || given.length !== want.length || !timingSafeEqual(given, want)) {
        return c.json({ error: "unauthorized" }, 401);
      }
    }
    if (!deps.dbPath) return c.json({ error: "restore requires dbPath" }, 503);
    // Staged restore swaps the SQLite file on restart — SQLite-only. PG restores
    // go through pg_restore / managed-PG point-in-time recovery.
    if (deps.liveStore instanceof PgSessionStore) {
      return c.json({
        error: "daemon restore is SQLite-only; for PostgreSQL use pg_restore or your managed-PG recovery facility",
      }, 501);
    }
    const form = await c.req.parseBody().catch(() => null);
    const file = form?.["file"];
    if (!(file instanceof File)) {
      return c.json({ error: "multipart body must include a `file` field" }, 400);
    }
    const scratch = snapshotScratchPath(deps.dbPath);
    try {
      writeFileSync(scratch, Buffer.from(await file.arrayBuffer()));
      const result = stageRestore(deps.dbPath, scratch);
      if (!result.ok) {
        return c.json({ error: `rejected: ${result.error}` }, 400);
      }
      return c.json({
        staged: true,
        restartRequired: true,
        sessions: result.sessions,
        schemaVersion: result.schemaVersion,
      });
    } catch (e) {
      rmSync(scratch, { force: true });
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });
}

// ── Actions API ────────────────────────────────────────────────
// Append-only event log: dismiss/snooze/retire/label/merge all land here.
// Mutations are projected into the dataset at read time, never applied to
// the underlying sessions/entities/markers tables.
//
// T3401 follow-up: these are user-facing writes on the main connection, so
// with insertSession on the writer worker they route through it (one writer,
// no SQLITE_BUSY), falling back to the inline write when no worker is wired.
async function writeActionRouted(store: SqliteSessionStore, tenantId: string, input: ActionInput): Promise<string> {
  const worker = store.writeWorker;
  if (worker) return worker.call<string>("actions", "writeAction", [tenantId, input]);
  return writeAction(store.rawDb(), tenantId, input);
}

async function writeActionsBatchRouted(
  store: SqliteSessionStore,
  tenantId: string,
  inputs: ReadonlyArray<ActionInput>,
): Promise<string[]> {
  const worker = store.writeWorker;
  if (worker) return worker.call<string[]>("actions", "writeActionsBatch", [tenantId, inputs]);
  return writeActionsBatch(store.rawDb(), tenantId, inputs);
}

async function undoActionRouted(
  store: SqliteSessionStore,
  tenantId: string,
  actionId: string,
): Promise<UndoResult | null> {
  const worker = store.writeWorker;
  if (worker) return worker.call<UndoResult | null>("actions", "undoAction", [tenantId, actionId]);
  return undoAction(store.rawDb(), tenantId, actionId);
}

function registerActionRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.post("/api/action", async (c) => {
    if (!deps.liveStore) return c.json({ error: "actions require liveStore" }, 503);
    const body = await c.req.json().catch(() => null);
    const parsed = parseActionInput(body);
    if (!parsed) return c.json({ error: "invalid action payload" }, 400);
    const store = deps.liveStore;
    const tenantId = c.get("tenantId");
    const id = store instanceof PgSessionStore
      ? await writeActionPg(store.pool, tenantId, parsed)
      : await writeActionRouted(store, tenantId, parsed);
    store.invalidateOverlayCache();
    return c.json({ id, timestamp: new Date().toISOString() });
  });

  app.post("/api/action/batch", async (c) => {
    if (!deps.liveStore) return c.json({ error: "actions require liveStore" }, 503);
    const body = (await c.req.json().catch(() => null)) as { actions?: unknown[] } | null;
    if (!body || !Array.isArray(body.actions)) return c.json({ error: "missing actions array" }, 400);
    const inputs = body.actions
      .map(parseActionInput)
      .filter((x): x is NonNullable<ReturnType<typeof parseActionInput>> => x !== null);
    if (inputs.length === 0) return c.json({ accepted: 0, ids: [] });
    const store = deps.liveStore;
    const tenantId = c.get("tenantId");
    const ids = store instanceof PgSessionStore
      ? await writeActionsBatchPg(store.pool, tenantId, inputs)
      : await writeActionsBatchRouted(store, tenantId, inputs);
    store.invalidateOverlayCache();
    return c.json({ accepted: ids.length, ids });
  });

  app.post("/api/action/:id/undo", async (c) => {
    if (!deps.liveStore) return c.json({ error: "actions require liveStore" }, 503);
    const store = deps.liveStore;
    const tenantId = c.get("tenantId");
    const result = store instanceof PgSessionStore
      ? await undoActionPg(store.pool, tenantId, c.req.param("id"))
      : await undoActionRouted(store, tenantId, c.req.param("id"));
    if (!result) return c.json({ error: "action not found or already undone" }, 404);
    store.invalidateOverlayCache();
    return c.json({ id: result.undoId, timestamp: new Date().toISOString() });
  });

  app.get("/api/actions", async (c) => {
    if (!deps.liveStore) return c.json({ actions: [] });
    const limitRaw = c.req.query("limit");
    const subjectId = c.req.query("subject_id");
    const kind = c.req.query("kind");
    const limit = limitRaw ? Math.max(1, Math.min(500, Number.parseInt(limitRaw, 10))) : 100;
    const opts = {
      limit,
      ...(subjectId ? { subjectId } : {}),
      ...(kind ? { kind } : {}),
    };
    const store = deps.liveStore;
    const tenantId = c.get("tenantId");
    const rows = store instanceof PgSessionStore
      ? await listActionsPg(store.pool, tenantId, opts)
      : listActions(store.rawDb(), tenantId, opts);
    return c.json({ actions: rows });
  });
}

function tuningJson(t: ClassifierTuning) {
  return { thinking: t.thinking, timeout_ms: t.timeoutMs, max_tokens: t.maxTokens };
}

/** Validates a PUT /api/classifier/settings body; returns the update or an error message. */
function parseSettingsBody(body: unknown): ClassifierSettingsUpdate | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "body must be a JSON object";
  const b = body as Record<string, unknown>;
  const update: { thinking?: "off" | "on" | null; timeoutMs?: number | null; maxTokens?: number | null } = {};
  if (b["thinking"] !== undefined) {
    if (b["thinking"] !== null && !isThinking(b["thinking"])) return "thinking must be \"off\", \"on\" or null";
    update.thinking = b["thinking"];
  }
  if (b["timeout_ms"] !== undefined) {
    if (b["timeout_ms"] !== null && !isIntInRange(b["timeout_ms"], TIMEOUT_MS_RANGE)) {
      return `timeout_ms must be an integer ${TIMEOUT_MS_RANGE.min}..${TIMEOUT_MS_RANGE.max} or null`;
    }
    update.timeoutMs = b["timeout_ms"];
  }
  if (b["max_tokens"] !== undefined) {
    if (b["max_tokens"] !== null && !isIntInRange(b["max_tokens"], MAX_TOKENS_RANGE)) {
      return `max_tokens must be an integer ${MAX_TOKENS_RANGE.min}..${MAX_TOKENS_RANGE.max} or null`;
    }
    update.maxTokens = b["max_tokens"];
  }
  return update;
}

function registerEmbedderRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  const embedder = deps.embedder;
  app.get("/api/embedder/settings", async (c) => {
    if (!embedder) return c.json({ error: "embedder settings not wired in this deployment" }, 503);
    return c.json(await getEmbedderSettings(embedder));
  });

  app.post("/api/embedder/test", async (c) => {
    if (!embedder) return c.json({ error: "embedder settings not wired in this deployment" }, 503);
    const patch = parseLanePatch(await c.req.json().catch(() => null));
    if (typeof patch === "string") return c.json({ error: patch }, 400);
    return c.json(await testEmbedder(embedder, patch));
  });

  app.put("/api/embedder/settings", async (c) => {
    if (!embedder) return c.json({ error: "embedder settings not wired in this deployment" }, 503);
    const patch = parseLanePatch(await c.req.json().catch(() => null));
    if (typeof patch === "string") return c.json({ error: patch }, 400);
    try {
      const result = await saveEmbedderSettings(embedder, patch);
      return c.json(result.body, result.status);
    } catch (e) {
      // Settings are persisted and applied before the rebuild job starts, so
      // the only throw left is the job's own spawn failure.
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });
}

// ── Dreaming lane control plane ───────────────────────────────────────────
// GET returns the current settings snapshot (plus `persistence`, whether a
// settings store is attached, so the page can say whether an edit survives a
// restart) and the last-run registry the pass registrations write into; POST
// patches the runtime settings through updateDreamSettings (validated all-or-
// nothing there — an unknown pass, unknown field or bad shape is a 400 and
// changes nothing) and writes the new document through to the store (T1729).
// Process-global by design (the dream passes are one scheduler lane), hence
// the LOCAL hosted disposition next to the classifier entries.
function registerDreamingRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/dreaming", (c) => {
    if (!deps.dreaming) return c.json({ error: "dreaming settings not wired in this deployment" }, 503);
    return c.json({ settings: getDreamSettings(), lastRuns: lastRuns(), persistence: dreamSettingsStoreAttached() });
  });

  app.post("/api/dreaming", async (c) => {
    if (!deps.dreaming) return c.json({ error: "dreaming settings not wired in this deployment" }, 503);
    const body = await c.req.json().catch(() => null);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "body must be a JSON object" }, 400);
    }
    let settings: ReturnType<typeof getDreamSettings>;
    let write: Promise<void>;
    try {
      settings = updateDreamSettings(body);
      // Captured synchronously: this is *this* request's write, so a second
      // concurrent POST queueing behind it cannot swap the outcome we report.
      write = lastDreamSettingsWrite();
    } catch (e) {
      if (e instanceof DreamSettingsError) return c.json({ error: e.message }, 400);
      throw e;
    }
    try {
      // The in-memory edit is already live for the next pass run; a store that
      // refused *this* request's write is reported instead of lost silently.
      await write;
    } catch (e) {
      return c.json(
        {
          error: `settings applied in memory but the store write failed: ${e instanceof Error ? e.message : String(e)}`,
          settings,
        },
        500,
      );
    }
    return c.json({ ok: true, settings, lastRuns: lastRuns() });
  });
}

function registerClassifierRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/classifier/info", (c) => {
    const provider = deps.classifier?.provider ?? "ollama";
    const model = deps.classifier?.model ?? "qwen3.5:4b";
    const openAiSwapAvailable = deps.classifier?.openAiSwapAvailable ?? false;
    return c.json({
      provider,
      model,
      available_providers: openAiSwapAvailable || provider === "openai"
        ? (["deepseek", "ollama", "openai"] as const)
        : (["deepseek", "ollama"] as const),
      openai_swap_available: openAiSwapAvailable,
      env_present: {
        deepseek: Boolean(process.env["DEEPSEEK_API_KEY"]),
        ollama: true,
        openai: openAiSwapAvailable,
      },
      default_models: {
        deepseek: ["deepseek-v4-flash", "deepseek-v4-pro", "deepseek-chat"],
        ollama: ["qwen3.5:4b", "qwen3:4b-instruct-2507-q4_K_M", "qwen2.5:3b-instruct", "llama3.2:3b", "mistral:7b"],
      },
      tuning: tuningJson(deps.classifier?.tuning ?? resolveClassifierTuning(NO_STORED_SETTINGS, process.env)),
    });
  });

  app.put("/api/classifier/settings", async (c) => {
    if (!deps.classifier || !deps.classifierSettings) {
      return c.json({ error: "classifier settings require classifier box and settings store" }, 503);
    }
    const update = parseSettingsBody(await c.req.json().catch(() => null));
    if (typeof update === "string") return c.json({ error: update }, 400);
    const stored = await deps.classifierSettings.update(update);
    deps.classifier.retune(resolveClassifierTuning(stored, process.env));
    return c.json({ tuning: tuningJson(deps.classifier.tuning) });
  });

  app.post("/api/classifier", async (c) => {
    if (!deps.classifier) return c.json({ error: "classifier swap requires classifier box" }, 503);
    const body = (await c.req.json().catch(() => null)) as { provider?: string; model?: string } | null;
    const provider = body?.provider;
    const model = body?.model;
    // "openai-compatible" (the Providers-registry kind for local/self-hosted
    // endpoints like LM Studio) and "openai" (the registry's real-OpenAI kind)
    // both ride ClassifierBox's single "openai" ClassifierProvider — both are
    // just DeepSeekClient against a baseUrl. That baseUrl is fixed at daemon
    // startup (NLM_CLASSIFIER_BASE_URL), so this swap is model selection
    // only, never endpoint selection.
    const isOpenAiKind = provider === "openai" || provider === "openai-compatible";
    if (provider !== "deepseek" && provider !== "ollama" && !isOpenAiKind) {
      return c.json(
        { error: "runtime swap supports 'deepseek', 'ollama', 'openai', or 'openai-compatible'" },
        400,
      );
    }
    if (!model || typeof model !== "string" || model.length === 0) {
      return c.json({ error: "model is required" }, 400);
    }
    if (provider === "deepseek" && !process.env["DEEPSEEK_API_KEY"]) {
      return c.json({ error: "DEEPSEEK_API_KEY not set — cannot swap to deepseek" }, 400);
    }
    // The endpoint must exist, which is either "a baseUrl was configured for a
    // later swap" or "the daemon is already running on it" (T1708). The second
    // case is what a daemon started with NLM_CLASSIFIER=openai on a baseUrl it
    // resolved itself looks like, and GET /api/classifier/info already lists
    // 'openai' for it — accepting only the first made POST refuse the provider
    // the same deployment advertises, which is the bug.
    const openAiEndpointExists = deps.classifier.openAiSwapAvailable || deps.classifier.provider === "openai";
    if (isOpenAiKind && !openAiEndpointExists) {
      return c.json(
        {
          error:
            "provider 'openai' has no baseUrl configured — set NLM_CLASSIFIER=openai and " +
            "NLM_CLASSIFIER_BASE_URL, then restart the daemon before swapping models on it",
        },
        400,
      );
    }
    const classifierProvider: ClassifierProvider = isOpenAiKind ? "openai" : provider;
    deps.classifier.swap(classifierProvider, model);
    return c.json({ provider: deps.classifier.provider, model: deps.classifier.model });
  });
}

// ── Sources registry ────────────────────────────────────────────
// Each row = one transcript origin the daemon scans. UI uses these
// endpoints to surface existing sources + let users add custom ones.
function registerSourceRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/sources", async (c) => {
    if (!deps.sources) return c.json({ sources: [] });
    const tenantId = c.get("tenantId");
    return c.json({ sources: await deps.sources.list(tenantId) });
  });

  app.post("/api/sources", async (c) => {
    if (!deps.sources) return c.json({ error: "sources registry unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as Partial<SourceInsert> | null;
    const parsed = parseSourceInsert(body);
    if (!parsed) return c.json({ error: "invalid source payload" }, 400);
    const tenantId = c.get("tenantId");
    if (await deps.sources.getByName(tenantId, parsed.name)) {
      return c.json({ error: `source named '${parsed.name}' already exists` }, 409);
    }
    return c.json(await deps.sources.insert(tenantId, parsed), 201);
  });

  app.patch("/api/sources/:id", async (c) => {
    if (!deps.sources) return c.json({ error: "sources registry unavailable" }, 503);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
    const body = (await c.req.json().catch(() => null)) as Partial<SourceUpdate> | null;
    const patch = parseSourceUpdate(body);
    if (!patch) return c.json({ error: "invalid patch payload" }, 400);
    const tenantId = c.get("tenantId");
    const updated = await deps.sources.update(tenantId, id, patch);
    if (!updated) return c.json({ error: `source ${id} not found` }, 404);
    return c.json(updated);
  });

  app.delete("/api/sources/:id", async (c) => {
    if (!deps.sources) return c.json({ error: "sources registry unavailable" }, 503);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
    const tenantId = c.get("tenantId");
    const ok = await deps.sources.delete(tenantId, id);
    if (!ok) return c.json({ error: `source ${id} not found` }, 404);
    return c.json({ deleted: id });
  });

  app.post("/api/sources/:id/regenerate-token", async (c) => {
    if (!deps.sources) return c.json({ error: "sources registry unavailable" }, 503);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
    const tenantId = c.get("tenantId");
    const token = await deps.sources.regenerateToken(tenantId, id);
    if (!token) return c.json({ error: "regenerate-token only applies to webhook sources" }, 400);
    return c.json({ token });
  });
}

// Ingest (webhook push). Auth: Bearer token tied to a webhook source.
// Classification runs async so callers get a fast 202.
function registerIngestRoute(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.post("/api/ingest", async (c) => {
    if (!deps.ingest || !deps.sources) {
      return c.json({ error: "ingest pipeline not wired" }, 503);
    }
    const auth = c.req.header("authorization") ?? "";
    const match = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!match || !match[1]) return c.json({ error: "missing or malformed bearer token" }, 401);
    const source = await deps.sources.findByToken(match[1]);
    if (!source || source.kind !== "webhook") return c.json({ error: "invalid token" }, 401);
    if (!source.enabled) return c.json({ error: "source is disabled" }, 403);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body["text"] !== "string" || (body["text"] as string).length === 0) {
      return c.json({ error: "body must include `text` string" }, 400);
    }
    const text = body["text"] as string;
    const startedAt = typeof body["startedAt"] === "string" ? (body["startedAt"] as string) : new Date().toISOString();
    const suppliedId = typeof body["id"] === "string" ? (body["id"] as string) : null;
    const id = suppliedId ?? deriveSessionId(source.runtimeLabel, startedAt, text);

    const input = {
      id,
      runtime: source.runtimeLabel,
      runtimeSessionId: typeof body["runtimeSessionId"] === "string" ? (body["runtimeSessionId"] as string) : null,
      text,
      startedAt,
      endedAt: typeof body["endedAt"] === "string" ? (body["endedAt"] as string) : null,
      transcriptPath: typeof body["transcriptPath"] === "string" ? (body["transcriptPath"] as string) : null,
      sourceId: source.id,
    };

    const ingest = deps.ingest;
    // M4 (spec §3/§8): the ingested session is stamped with the resolved
    // source row's own tenant_id, not the caller's general-gate tenantId —
    // ingest auth is a distinct credential (the source's webhook token)
    // from the team_tokens Bearer auth the rest of /api/* uses.
    void trackWork(deps, ingestSession(input, ingest, source.tenantId).catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[ingest] background failure for ${id}: ${msg}`);
    }));

    return c.json({ id, status: "accepted", source: source.name }, 202);
  });
}

// ── Providers registry ──────────────────────────────────────────
// Each row = one LLM endpoint. Keys are redacted on every response
// (rows carry hasApiKey:boolean instead).
function registerProviderRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/providers", async (c) => {
    if (!deps.providers) return c.json({ providers: [] });
    const tenantId = c.get("tenantId");
    return c.json({ providers: await deps.providers.list(tenantId) });
  });

  app.post("/api/providers", async (c) => {
    if (!deps.providers) return c.json({ error: "providers registry unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as Partial<ProviderInsert> | null;
    const parsed = parseProviderInsert(body);
    if (!parsed) return c.json({ error: "invalid provider payload" }, 400);
    const tenantId = c.get("tenantId");
    if (await deps.providers.getByName(tenantId, parsed.name)) {
      return c.json({ error: `provider named '${parsed.name}' already exists` }, 409);
    }
    return c.json(await deps.providers.insert(tenantId, parsed), 201);
  });

  app.patch("/api/providers/:id", async (c) => {
    if (!deps.providers) return c.json({ error: "providers registry unavailable" }, 503);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
    const body = (await c.req.json().catch(() => null)) as Partial<ProviderUpdate> | null;
    const patch = parseProviderUpdate(body);
    if (!patch) return c.json({ error: "invalid patch payload" }, 400);
    const tenantId = c.get("tenantId");
    const updated = await deps.providers.update(tenantId, id, patch);
    if (!updated) return c.json({ error: `provider ${id} not found` }, 404);
    return c.json(updated);
  });

  app.delete("/api/providers/:id", async (c) => {
    if (!deps.providers) return c.json({ error: "providers registry unavailable" }, 503);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
    const tenantId = c.get("tenantId");
    const ok = await deps.providers.delete(tenantId, id);
    if (!ok) return c.json({ error: `provider ${id} not found` }, 404);
    return c.json({ deleted: id });
  });

  app.get("/api/providers/:id/models", async (c) => {
    if (!deps.providers) return c.json({ error: "providers registry unavailable" }, 503);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
    const tenantId = c.get("tenantId");
    const provider = await deps.providers.get(tenantId, id);
    if (!provider) return c.json({ error: `provider ${id} not found` }, 404);
    const key = await deps.providers.getSecret(tenantId, id);
    try {
      const models = await listModels(provider, { apiKey: key });
      return c.json({ models });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return c.json({ error: message }, 502);
    }
  });

  app.post("/api/providers/:id/test", async (c) => {
    if (!deps.providers) return c.json({ error: "providers registry unavailable" }, 503);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: "invalid id" }, 400);
    const tenantId = c.get("tenantId");
    const provider = await deps.providers.get(tenantId, id);
    if (!provider) return c.json({ error: `provider ${id} not found` }, 404);
    const key = await deps.providers.getSecret(tenantId, id);
    const startedAt = Date.now();
    try {
      const models = await listModels(provider, { apiKey: key });
      return c.json({
        ok: true,
        modelCount: models.length,
        latencyMs: Date.now() - startedAt,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return c.json({ ok: false, error: message, latencyMs: Date.now() - startedAt }, 200);
    }
  });
}

function registerSessionRoute(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.get("/api/session/:id", async (c) => {
    const id = c.req.param("id");
    const tenantId = c.get("tenantId");
    const session = await deps.store.getById(tenantId, id);
    if (!session) {
      return c.json({ error: `session ${id} not found` }, 404);
    }
    return c.json(session);
  });

  // Learner strip data for the session drawer (spec 2026-10-06 M5): concept
  // rows for enrollments bound to this session's workstream, reusing the
  // same picker the recall hook uses. Always 200 with possibly-empty arrays
  // once the session resolves — the UI hides the section when empty.
  app.get("/api/learner/by-session/:id", async (c) => {
    const tenantId = c.get("tenantId");
    if (!deps.learnerRecall) {
      return c.json({ error: "learner recall not wired" }, 404);
    }
    const id = c.req.param("id");
    const session = await deps.store.getById(tenantId, id);
    if (!session) {
      return c.json({ error: `session ${id} not found` }, 404);
    }
    const concepts = await pickRelatedConcepts(tenantId, [{ id } as RecallHit], deps.learnerRecall);
    const wsMap = await deps.learnerRecall.sessions.getWorkstreamIds(tenantId, [id]);
    const wsId = wsMap.get(id);
    const enrollments = wsId
      ? await deps.learnerRecall.learners.listEnrollmentsByWorkstreams(tenantId, [wsId])
      : [];
    return c.json({
      enrollments: enrollments.map((e) => ({ learnerId: e.learnerId, courseId: e.courseId, status: e.status })),
      concepts,
    });
  });

  // Post-hoc supersedence write path. Mirrors the `mark_superseded` MCP tool
  // so UI + CLI + MCP all share one backend gesture. Path param is the
  // predecessor (the session being retired); body names the successor.
  app.post("/api/session/:id/supersede", async (c) => {
    const predecessorId = c.req.param("id");
    const tenantId = c.get("tenantId");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "request body must be JSON" }, 400);
    }
    if (!body || typeof body !== "object") {
      return c.json({ error: "request body must be a JSON object" }, 400);
    }
    const r = body as Record<string, unknown>;
    const successorId = r["successor_id"] ?? r["successorId"];
    const reason = r["reason"];
    if (typeof successorId !== "string" || successorId.length === 0) {
      return c.json({ error: "successor_id is required" }, 400);
    }
    if (reason !== undefined && typeof reason !== "string") {
      return c.json({ error: "reason must be a string if provided" }, 400);
    }
    try {
      await deps.store.markSuperseded(tenantId, predecessorId, successorId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const status =
        msg.includes("not found") || msg.includes("itself") || msg.includes("cycle")
          ? 400
          : 500;
      return c.json({ error: msg }, status);
    }
    void trackWork(deps, appendSupersedence(tenantId, {
      predecessorId,
      successorId,
      source: c.req.header("x-supersedence-source") ?? "http",
      ...(typeof reason === "string" ? { reason } : {}),
    }));
    return c.json({
      marked: true,
      predecessor_id: predecessorId,
      successor_id: successorId,
      ...(typeof reason === "string" ? { reason } : {}),
    });
  });
}

function parseActionInput(raw: unknown): {
  kind: string;
  subjectType: string;
  subjectId: string;
  payload?: Record<string, unknown>;
  actor?: string;
  runtime?: string;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind = typeof r["kind"] === "string" ? r["kind"] : null;
  const subjectType = typeof r["subject_type"] === "string" ? r["subject_type"] : null;
  const subjectId = typeof r["subject_id"] === "string" ? r["subject_id"] : null;
  if (!kind || !subjectType || !subjectId) return null;
  return {
    kind,
    subjectType,
    subjectId,
    ...(r["payload"] && typeof r["payload"] === "object" && !Array.isArray(r["payload"])
      ? { payload: r["payload"] as Record<string, unknown> }
      : {}),
    ...(typeof r["actor"] === "string" ? { actor: r["actor"] } : {}),
    ...(typeof r["runtime"] === "string" ? { runtime: r["runtime"] } : {}),
  };
}

const VALID_SOURCE_KINDS: ReadonlyArray<SourceKind> = [
  "claude-code", "codex", "hermes", "hermes-agent", "muse", "antigravity", "nxt", "aider", "cursor",
  "windsurf", "opencode", "pi", "jsonl-generic", "webhook",
];

function parseSourceInsert(raw: unknown): SourceInsert | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind = r["kind"];
  const name = r["name"];
  const runtimeLabel = r["runtimeLabel"] ?? r["runtime_label"];
  if (typeof kind !== "string" || !VALID_SOURCE_KINDS.includes(kind as SourceKind)) return null;
  if (typeof name !== "string" || name.length === 0) return null;
  if (typeof runtimeLabel !== "string" || runtimeLabel.length === 0) return null;
  const pathOrUrl = r["pathOrUrl"] ?? r["path_or_url"];
  const parseConfig = r["parseConfig"] ?? r["parse_config"];
  const enabled = r["enabled"];
  const out: SourceInsert = { kind: kind as SourceKind, name, runtimeLabel };
  if (typeof pathOrUrl === "string" || pathOrUrl === null) {
    (out as { pathOrUrl?: string | null }).pathOrUrl = pathOrUrl;
  }
  if (parseConfig && typeof parseConfig === "object") {
    (out as { parseConfig?: Record<string, unknown> }).parseConfig = parseConfig as Record<string, unknown>;
  }
  if (typeof enabled === "boolean") {
    (out as { enabled?: boolean }).enabled = enabled;
  }
  return out;
}

function parseSourceUpdate(raw: unknown): SourceUpdate | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const patch: SourceUpdate = {};
  if (typeof r["name"] === "string") (patch as { name?: string }).name = r["name"];
  if ("pathOrUrl" in r || "path_or_url" in r) {
    const v = r["pathOrUrl"] ?? r["path_or_url"];
    if (typeof v === "string" || v === null) (patch as { pathOrUrl?: string | null }).pathOrUrl = v;
  }
  const rt = r["runtimeLabel"] ?? r["runtime_label"];
  if (typeof rt === "string") (patch as { runtimeLabel?: string }).runtimeLabel = rt;
  const cfg = r["parseConfig"] ?? r["parse_config"];
  if (cfg && typeof cfg === "object") (patch as { parseConfig?: Record<string, unknown> }).parseConfig = cfg as Record<string, unknown>;
  if (typeof r["enabled"] === "boolean") (patch as { enabled?: boolean }).enabled = r["enabled"] as boolean;
  if (Object.keys(patch).length === 0) return null;
  return patch;
}

const VALID_PROVIDER_KINDS: ReadonlyArray<ProviderKind> = [
  "deepseek", "ollama", "openai", "anthropic", "openrouter", "openai-compatible",
];

function parseProviderInsert(raw: unknown): ProviderInsert | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind = r["kind"];
  const name = r["name"];
  if (typeof kind !== "string" || !VALID_PROVIDER_KINDS.includes(kind as ProviderKind)) return null;
  if (typeof name !== "string" || name.length === 0) return null;
  const out: ProviderInsert = { kind: kind as ProviderKind, name };
  const baseUrl = r["baseUrl"] ?? r["base_url"];
  if (typeof baseUrl === "string" || baseUrl === null) {
    (out as { baseUrl?: string | null }).baseUrl = baseUrl;
  }
  const apiKey = r["apiKey"] ?? r["api_key"];
  if (typeof apiKey === "string" || apiKey === null) {
    (out as { apiKey?: string | null }).apiKey = apiKey;
  }
  const defaultModel = r["defaultModel"] ?? r["default_model"];
  if (typeof defaultModel === "string" || defaultModel === null) {
    (out as { defaultModel?: string | null }).defaultModel = defaultModel;
  }
  if (typeof r["enabled"] === "boolean") {
    (out as { enabled?: boolean }).enabled = r["enabled"] as boolean;
  }
  return out;
}

function parseProviderUpdate(raw: unknown): ProviderUpdate | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const patch: ProviderUpdate = {};
  if (typeof r["name"] === "string") (patch as { name?: string }).name = r["name"];
  if ("baseUrl" in r || "base_url" in r) {
    const v = r["baseUrl"] ?? r["base_url"];
    if (typeof v === "string" || v === null) (patch as { baseUrl?: string | null }).baseUrl = v;
  }
  if ("apiKey" in r || "api_key" in r) {
    const v = r["apiKey"] ?? r["api_key"];
    if (typeof v === "string" || v === null) (patch as { apiKey?: string | null }).apiKey = v;
  }
  if ("defaultModel" in r || "default_model" in r) {
    const v = r["defaultModel"] ?? r["default_model"];
    if (typeof v === "string" || v === null) (patch as { defaultModel?: string | null }).defaultModel = v;
  }
  if (typeof r["enabled"] === "boolean") (patch as { enabled?: boolean }).enabled = r["enabled"] as boolean;
  if (Object.keys(patch).length === 0) return null;
  return patch;
}

function registerSignalRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.post("/api/signal", async (c) => {
    if (!deps.signalStore || deps.installScope === undefined) {
      return c.json({ error: "signal store not wired in this deployment" }, 503);
    }
    if (process.env["NLM_SIGNALS_ENABLED"] === "0") {
      return c.json({ error: "signals disabled" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    let signal;
    try {
      signal = normalizeSignal(body, deps.installScope);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "invalid signal" }, 400);
    }
    const rawBody = body as Record<string, unknown>;
    const tenantId = c.get("tenantId");
    signal = await stampSignalScope(signal, tenantId, {
      repoPath: typeof rawBody["repo_path"] === "string" ? rawBody["repo_path"] : null,
      sessionScopeReader: deps.sessionScopeReader,
    });
    try {
      await deps.signalStore.insert(tenantId, signal);
    } catch {
      return c.json({ error: "signal insert failed" }, 500);
    }
    // Best-effort code-exemplar capture: a code-bearing signal (git_sha or
    // detail.code) becomes a retrievable exemplar. Gated by the flag and
    // never allowed to fail the signal write — extractExemplar returns null
    // when there's no code, and embedding is fire-and-forget.
    if (
      process.env["NLM_CODE_EXEMPLARS_ENABLED"] === "1" &&
      deps.exemplarStore &&
      deps.installScope !== undefined
    ) {
      const exemplarStore = deps.exemplarStore;
      try {
        const exemplar = await extractExemplar(signal, { installScope: deps.installScope });
        if (exemplar) {
          const { id, skipped } = await exemplarStore.insert(tenantId, exemplar);
          if (!skipped && deps.codeEmbedder) {
            void trackWork(deps, deps.codeEmbedder
              .embed(composeEmbedText(exemplar.taskContext, exemplar.code), "document")
              .then((r) => exemplarStore.upsertEmbedding(tenantId, id, r.vector))
              .catch(() => { /* degraded; exemplar stored without a vector */ }));
          }
        }
      } catch { /* capture is best-effort; never blocks signal ingest */ }
    }
    return c.json({ id: signal.id, status: "accepted" }, 202);
  });

  app.get("/api/signals/failure-modes", async (c) => {
    if (!deps.signalStore || deps.installScope === undefined) {
      return c.json({ error: "signal store not wired in this deployment" }, 503);
    }
    const repo = c.req.query("repo");
    if (!repo) return c.json({ error: "repo is required" }, 400);
    const model = c.req.query("model");
    const tenantId = c.get("tenantId");
    const block = await buildFailureModeBlock(
      tenantId,
      deps.signalStore,
      { installScope: deps.installScope, repo, ...(model ? { model } : {}) },
    );
    return c.json({ repo, model: model ?? null, block });
  });

  app.get("/api/signals/stats", async (c) => {
    if (!deps.signalStore || deps.installScope === undefined) {
      return c.json({ error: "signal store not wired in this deployment" }, 503);
    }
    const daysStr = c.req.query("days") ?? "14";
    const days = Number.parseInt(daysStr, 10);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      return c.json({ error: "days must be 1..365" }, 400);
    }
    const sinceTs = new Date(Date.now() - days * 86_400_000).toISOString();
    const tenantId = c.get("tenantId");
    const rows = await deps.signalStore.listForAggregation(tenantId, { installScope: deps.installScope, sinceTs });
    const modes = aggregateFailureModes(rows);
    return c.json({ days, total: rows.length, modes });
  });

  // ── Code exemplar routes (NLM_CODE_EXEMPLARS_ENABLED=1) ───────────────────

  app.post("/api/exemplar", async (c) => {
    if (!deps.exemplarStore || deps.installScope === undefined) {
      return c.json({ error: "exemplar store not wired in this deployment" }, 503);
    }
    if (process.env["NLM_CODE_EXEMPLARS_ENABLED"] !== "1") {
      return c.json({ error: "code exemplars disabled" }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "body must be a JSON object" }, 400);
    }
    let inp;
    try {
      inp = normalizeExemplar({ ...(body as Record<string, unknown>), installScope: deps.installScope } as Parameters<typeof normalizeExemplar>[0]);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "invalid exemplar" }, 400);
    }
    inp = { ...inp, scope: scopeStampEnabled() ? inp.scope : null };
    const tenantId = c.get("tenantId");
    const { id, skipped } = await deps.exemplarStore.insert(tenantId, inp);
    if (!skipped && deps.codeEmbedder) {
      // Best-effort embedding: fire-and-forget, never blocks the response.
      void trackWork(deps, deps.codeEmbedder.embed(composeEmbedText(inp.taskContext, inp.code), "document")
        .then((r) => deps.exemplarStore!.upsertEmbedding(tenantId, id, r.vector))
        .catch(() => { /* degraded; exemplar is still stored without a vector */ }));
    }
    return c.json({ id, skipped, status: "accepted" }, 202);
  });

  app.post("/api/exemplar/:id/verdict", async (c) => {
    if (!deps.exemplarStore) {
      return c.json({ error: "exemplar store not wired in this deployment" }, 503);
    }
    if (process.env["NLM_CODE_EXEMPLARS_ENABLED"] !== "1") {
      return c.json({ error: "code exemplars disabled" }, 403);
    }
    let body: { retire?: unknown; outcome?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const patch: { retired?: boolean; outcome?: CodeExemplarOutcome } = {};
    if (typeof body.retire === "boolean") patch.retired = body.retire;
    if (body.outcome === "pass" || body.outcome === "fail" || body.outcome === "fix" || body.outcome === "exhausted") {
      patch.outcome = body.outcome;
    }
    if (patch.retired === undefined && patch.outcome === undefined) {
      return c.json({ error: "provide retire (boolean) and/or outcome" }, 400);
    }
    const tenantId = c.get("tenantId");
    const result = await deps.exemplarStore.setVerdict(tenantId, c.req.param("id"), patch, "human");
    if (result.status === "not_found") return c.json({ error: "exemplar not found" }, 404);
    return c.json({ id: c.req.param("id"), status: result.status }, 200);
  });

  app.get("/api/recall-code", async (c) => {
    if (!deps.exemplarStore || deps.installScope === undefined) {
      return c.json({ error: "exemplar store not wired in this deployment" }, 503);
    }
    if (process.env["NLM_CODE_EXEMPLARS_ENABLED"] !== "1") {
      return c.json({ error: "code exemplars disabled" }, 403);
    }
    const query = c.req.query("q");
    if (!query) return c.json({ error: "q (query) is required" }, 400);
    const kStr = c.req.query("k") ?? "5";
    const k = Math.max(1, Math.min(20, Number.parseInt(kStr, 10) || 5));
    const repo = c.req.query("repo");
    const lang = c.req.query("lang");
    const model = c.req.query("model");
    const includeNegatives = c.req.query("negatives") !== "0";
    const tenantId = c.get("tenantId");

    const result = await recallCode(
      tenantId,
      {
        query,
        installScope: deps.installScope,
        ...(repo ? { repo } : {}),
        ...(lang ? { lang } : {}),
        ...(model ? { model } : {}),
        includeNegatives,
        k,
      },
      deps.exemplarStore,
      deps.codeEmbedder ?? null,
      null,
    );
    return c.json(result);
  });
}

// ── Voice intake (NLM_VOICE_ENABLED=1) ─────────────────────────────────────
//
// The flag decides whether the route exists at all, so an install with the
// voice lane off answers 404 rather than leaking that a store is wired behind
// it — the code-exemplar lane is younger here and answers 403, but a producer
// probing for a lane should not be able to detect one that is switched off.
// Tenant and loopback come from the shared /api/* gate exactly as /api/signal
// gets them, and `install_scope` is stamped by the store, never read here.
function registerVoiceRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.post("/api/voice/sample", async (c) => {
    if (process.env["NLM_VOICE_ENABLED"] !== "1") {
      return c.json({ error: "not found" }, 404);
    }
    const store = deps.writingSampleStore;
    if (!store) {
      return c.json({ error: "writing-sample store not wired in this deployment" }, 503);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const parsed = toWritingSampleInput(body, () => new Date().toISOString());
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400);
    }

    const tenantId = c.get("tenantId");
    let stored: { id: string; skipped: boolean };
    try {
      stored = await store.insert(tenantId, parsed.input);
    } catch {
      return c.json({ error: "writing sample insert failed" }, 500);
    }

    // Best-effort on the prose lane, fire-and-forget: a sample the daemon could
    // not embed is still stored, and the voice-embed-sweep picks it up. A
    // duplicate is not re-embedded — its vector belongs to the row already
    // there. `context` never reaches the embedder (design invariant A.3).
    const prose = deps.embedder?.prose;
    if (!stored.skipped && prose) {
      void trackWork(
        deps,
        prose
          .embed(parsed.input.text, "document")
          .then((r) => store.upsertEmbedding(tenantId, stored.id, r.vector))
          .catch(() => { /* degraded; the sweep retries rows with no vector */ }),
      );
    }

    return c.json({ id: stored.id, skipped: stored.skipped }, stored.skipped ? 200 : 201);
  });

  // The inverse route: retire mislabelled imports by `source_ref`. Same flag
  // gate (404 with the lane off), same loopback/tenant gate, and the count
  // out is deliberately the only thing this answers — refs name content the
  // operator already knows; nothing new should come back.
  app.post("/api/voice/retire", async (c) => {
    if (process.env["NLM_VOICE_ENABLED"] !== "1") {
      return c.json({ error: "not found" }, 404);
    }
    const store = deps.writingSampleStore;
    if (!store) {
      return c.json({ error: "writing-sample store not wired in this deployment" }, 503);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const parsed = parseVoiceRetireBody(body);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400);
    }

    const tenantId = c.get("tenantId");
    try {
      const retired = await store.retireByRefs(tenantId, parsed.refs);
      return c.json({ retired });
    } catch {
      return c.json({ error: "writing sample retire failed" }, 500);
    }
  });
}

// ── Reprocess job supervision (single operator process, LOCAL disposition) ──
// Thin HTTP wrapping over JobSupervisor (core/jobs/job-supervisor.ts).
// start() is synchronous and throws BY DESIGN both when a run is already
// active and when the injected spawnChild adapter itself fails to launch
// the child — this route is the required catch point so neither case ever
// crashes the daemon (binding note from Task 1's review).
function registerJobRoutes(app: Hono<AppEnv>, deps: HttpDeps): void {
  app.post("/api/jobs/reprocess", async (c) => {
    if (!deps.jobSupervisor) return c.json({ error: "job supervisor not wired in this deployment" }, 503);
    let body: { args?: unknown } | null = null;
    try {
      const text = await c.req.text();
      body = text ? (JSON.parse(text) as { args?: unknown }) : null;
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const rawArgs = body?.args;
    if (rawArgs !== undefined && (!Array.isArray(rawArgs) || !rawArgs.every((a) => typeof a === "string"))) {
      return c.json({ error: "args must be an array of strings" }, 400);
    }
    // Passed straight through as argv entries by the real spawnChild
    // adapter (never through a shell) — no interpolation risk here either
    // way, but validating shape (not content) keeps this a passthrough,
    // exactly as the reprocess CLI itself validates its own flags.
    const args = (rawArgs as string[] | undefined) ?? [];
    try {
      deps.jobSupervisor.start(args);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message === "reprocess job already active") {
        return c.json({ error: message, snapshot: deps.jobSupervisor.snapshot() }, 409);
      }
      return c.json({ error: message }, 500);
    }
    return c.json({ ok: true, snapshot: deps.jobSupervisor.snapshot() }, 202);
  });

  app.delete("/api/jobs/reprocess", (c) => {
    if (!deps.jobSupervisor) return c.json({ error: "job supervisor not wired in this deployment" }, 503);
    deps.jobSupervisor.stop();
    return c.json({ ok: true, snapshot: deps.jobSupervisor.snapshot() }, 200);
  });
}

function mountSpa(app: Hono<AppEnv>, dist: string): void {
  const indexHtml = join(dist, "index.html");
  if (!existsSync(indexHtml)) return;

  app.get("/ui/*", (c) => {
    const rel = c.req.path.replace(/^\/ui\/?/, "");
    if (rel) {
      const safe = normalize(rel);
      if (!safe.startsWith("..") && !safe.startsWith(sep)) {
        const candidate = join(dist, safe);
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          const mime = MIME_TYPES[extname(candidate)] ?? "application/octet-stream";
          return c.body(readFileSync(candidate), 200, { "content-type": mime });
        }
      }
    }
    return c.html(readFileSync(indexHtml, "utf8"));
  });

  app.get("/ui", (c) => c.redirect("/ui/"));
}
