#!/usr/bin/env node
import { computeReDerivationOffLoop } from "../core/metrics/re-derivation-offloop.js";
import { WorkTracker } from "@core/lifecycle/work-tracker.js";
import { ManagedTimers } from "@core/lifecycle/timers.js";
import { createShutdown } from "@core/lifecycle/shutdown.js";
import { setTimeout as delay } from "node:timers/promises";
import { registerPropertyCommands } from "./property-commands.js";
/**
 * nlm — CLI entry point. Composition root for the whole stack.
 *
 * This is the one file that knows about every concrete implementation:
 * SqliteSessionStore (storage), OllamaClient (LLM), Hono (HTTP),
 * McpServer (MCP). Every other module depends on ports. Swapping a
 * backend means editing this file, not anything inside core/.
 *
 * Subcommands:
 *   nlm start    — boot HTTP server on $NLM_PORT (default 3940)
 *   nlm migrate  — run pending migrations against the canonical SQLite
 *   nlm recall   — one-shot recall query from the shell (debugging)
 *   nlm mcp      — run as an MCP stdio server (for ~/.mcp.json wiring)
 *   nlm setup    — interactive first-run wizard (recommended entry point)
 *   nlm install  — install the macOS LaunchAgent (auto-start on login)
 *   nlm uninstall — remove the macOS LaunchAgent
 *   nlm hook install   — add the recall hook to Claude Code (shadow mode)
 *   nlm hook uninstall — remove the recall hook from Claude Code
 *   nlm connect claude-code  — write MCP server block to ~/.mcp.json
 *   nlm connect codex        — install Codex marketplace plugin
 *   nlm disconnect claude-code — remove MCP block from ~/.mcp.json
 *   nlm disconnect codex       — remove Codex plugin
 *   nlm digest   — print a daily-activity digest (or --telegram to post)
 *   nlm reconcile-facts — retire live facts contradicting an authorities file
 *   nlm init     - print (or write) the agent recall contract snippet
 */

import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve, join } from "node:path";
import { homedir } from "node:os";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, copyFileSync, realpathSync, appendFileSync, renameSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { Command, InvalidArgumentError } from "commander";
import pkg from "../../package.json" with { type: "json" };
import { serve } from "@hono/node-server";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { FactRecallService } from "../core/recall-facts/fact-recall-service.js";
import { RecallService } from "../core/recall/recall-service.js";
import { ProviderRegistry } from "../core/providers/provider-registry.js";
import { scanNxtLogsInbox } from "../core/sources/nxtlogs-inbox.js";
import type { SourceRegistryPort } from "../core/sources/source-registry.js";
import { SqliteStorage } from "../core/storage/sqlite-storage.js";
import { SqliteSessionStore } from "../core/storage/sqlite-session-store.js";
import { FactJudge, judgeModeFromEnv } from "../core/facts/write-judge.js";
import { PgStorage } from "../core/storage/pg-storage.js";
import { loadStoredDreamSettings } from "../core/dream/settings.js";
import { applyPendingRestore, stageRestore } from "../core/storage/db-restore.js";
import {
  applyRetirements,
  previewRetirements,
  findContradictions,
  formatReport,
  loadAuthorities,
} from "../core/facts/reconcile-facts.js";
import { listBackupDates, resolveBackup, runRollingBackup } from "../core/storage/backup-rotation.js";
import { backupDir } from "../core/storage/backup-rotation.js";
import { backupIntervalMs, nextScheduledBackupDelayMs, runScheduledBackup, scheduledBackupEnabled } from "../core/storage/scheduled-backup.js";
import { pickNewestBackup, runRestoreDrill } from "../core/storage/restore-drill.js";
import { offdiskDir, predeployKeepDays, runPredeployRetention, runWeeklyOffdiskCopy, weeklyKeep } from "../core/storage/predeploy-retention.js";
import { createDiskGuard } from "../core/health/disk-guard.js";
import { fileBackedDbPath } from "../core/storage/one-shot-worker.js";
import { createWalPredrainer, WAL_PREDRAIN_CHECK_INTERVAL_MS } from "../core/storage/wal-predrain.js";
import { createApp } from "../http/app.js";
import { createMcpServer, listMergeSuggestionsHandler, mergeWorkstreamsHandler, rebindSessionHandler, recallWorkstreamHandler, renameWorkstreamHandler, retireWorkstreamHandler } from "../mcp/server.js";
import { classifierEgressNotice } from "../llm/classifier-egress.js";
import { buildClassifier } from "../llm/build-classifier.js";
import type { CodeEmbedder } from "../ports/code-embedder.js";
import { autoloadEnv } from "../llm/env-autoload.js";
import { buildEmbedderFrom, buildCodeEmbedderFrom } from "../llm/build-embedder.js";
import { EmbedderBox, CodeEmbedderBox } from "../llm/embedder-box.js";
import { laneValues, resolveEmbedderLane, type EmbedderLaneValues } from "../core/embedding/embedder-config.js";
import { NO_STORED_EMBEDDER } from "../ports/embedder-settings-store.js";
import { addHook, buildHookCommand, removeHook } from "../core/hook/claude-settings.js";
import {
  codexBinaryAvailable,
  codexHasEffectiveMcpServer,
  connectCodex,
  disconnectCodex,
  repairCodex,
  pluginScriptsDir,
} from "../install/codex.js";
import { claudeUserConfigPath, connectClaudeCode, disconnectClaudeCode, hasNlmMcpServer, installClaudeCodeHooks, mcpConfigPath, nvmPinnedHookWarning, projectMcpPaths } from "../install/claude-code.js";
import { evaluateInstallHealth, evaluateModelHealth, evaluateRecallSmoke } from "../install/health.js";
import type { HealthCheck, InstallProbe } from "../install/health.js";
import { codexConfigPath } from "../install/codex.js";
import { hardenNlmDirPermissions } from "../install/nlm-dir-perms.js";
import { embeddingModelPresent, ensureMcpToken, ollamaModelPresent } from "../install/ollama.js";
import { connectCursor, disconnectCursor } from "../install/cursor.js";
import { connectLocalSource, type LocalSourceSpec } from "../install/local-source.js";
import { defaultDbPath as openCodeDefaultDbPath } from "../core/adapters/opencode.js";
import { defaultSessionsPath as museDefaultSessionsPath } from "../core/adapters/muse.js";
import { defaultNxtStatePath } from "../core/adapters/nxt.js";
import {
  describeRemove,
  describeUpsert,
  installCursorRules,
  installOpencodeRules,
  installWindsurfRules,
  uninstallCursorRules,
  uninstallOpencodeRules,
  uninstallWindsurfRules,
} from "../install/rules-install.js";
import { runSupersedeCommand } from "./supersede.js";
import { runInitCommand } from "./init.js";
import { DEFAULT_TEAM_ID } from "../core/tenancy/default-team.js";
import { hashTeamToken } from "../core/tenancy/team-auth.js";
import { formatDecision, guardSweep } from "../core/util/sweep-guard.js";
import { runScopeBackfill, formatBackfillResult } from "./scope-backfill.js";
import { runScopeCoverage, formatCoverageResult } from "./scope-coverage.js";
import { loadAliasMap } from "../core/scope/alias-map.js";
import { getUpdateStatus } from "../core/update-check/check.js";
import { checkDriftAndAlert, checkEmbedderAndAlert, checkIngestLagAndAlert, checkClassifierBacklogAndAlert, checkEmbeddingBacklogAndAlert, runAlertChecks } from "../core/alerts/check-and-alert.js";
import { fireAlert } from "../core/alerts/fire-alert.js";
import { buildJobAlertEvent } from "../core/alerts/job-alert.js";
import { buildWikiDriftEvent, buildWikiFailureEvent } from "../core/alerts/wiki-alert.js";
import { projectWiki } from "../core/wiki/project.js";
import { FsWikiWriter } from "../core/adapters/fs-wiki-writer.js";
import { JobSupervisor } from "../core/jobs/job-supervisor.js";
import { startLoopLagMonitor, timeJob, withActiveJob } from "../core/scheduler/loop-monitor.js";
import { realClock, createJobSpawnChild } from "./reprocess-job-adapters.js";
import { connectHermes, disconnectHermes, hermesConfigPath } from "../install/hermes.js";
import { connectHermesAgent, disconnectHermesAgent, hermesAgentPluginDir } from "../install/hermes-agent.js";
import { connectWindsurf, disconnectWindsurf } from "../install/windsurf.js";
import { connectPi, connectPiMcp, disconnectPi, piSettingsPath } from "../install/pi.js";
import { connectMuse, disconnectMuse, museSettingsPath } from "../install/muse.js";
import { formatUpdateNotice } from "../install/update-notice.js";
import { runSetup } from "../install/setup.js";
import { runParity } from "./classify-parity.js";
import { reembedCorpus } from "../core/embedding/embed-backfill.js";
import { reembedCorpusPg } from "../core/embedding/pg-embed-backfill.js";
import { backfillExemplarEmbeddingsPg } from "../core/exemplars/pg-embed-backfill.js";
import { backfillExemplarEmbeddings, type ExemplarBackfillReport } from "../core/exemplars/embed-backfill.js";
import { backfillFactEmbeddings } from "../core/facts/embed-backfill.js";
import { MAX_CHUNK_EMBED_ATTEMPTS, stuckChunksOnPg, stuckChunksOnSqlite, sweepChunkEmbeddings, requeueExhaustedChunks, CHUNK_REQUEUE_DEFAULT_LIMIT, type StuckChunk, type ChunkRequeueReport } from "../core/embedding/chunk-retry.js";
import { runFactEmbedTick } from "../core/facts/embed-sweep-tick.js";
import { sweepVoiceEmbeddings } from "../core/voice/embed-sweep.js";
import { computeFactEmbedStatsOnPg, oldestFactEmbedPending, oldestFactEmbedPendingOnPg } from "../core/facts/embed-missing.js";
import { computeFactEmbedStatsOffLoop } from "../core/facts/embed-stats-offloop.js";
import { oldestChunkEmbedPending, oldestChunkEmbedPendingOnPg } from "../core/embedding/chunk-retry.js";
import { classifyOutcomesSnapshot } from "../core/health/classify-outcomes.js";
import { classifyInflightSnapshot } from "../core/scheduler/classify-inflight.js";
import { warmCodeEmbedder } from "../core/exemplars/warm-embedder.js";
import { markWarm, markWarmFailure } from "../core/health/warmup-state.js";
import { setLaneHealth } from "../core/health/embedding-lane-state.js";
import { retryUntilWarm } from "../core/health/warmup-retry.js";
import { setCorpusSnapshot, corpusSnapshot } from "../core/health/corpus-state.js";
import { computeCorpusStats, sqliteCorpusStatsDeps, parseCorpusThresholds, thresholdState } from "../core/metrics/corpus-stats.js";
import { computeReDerivationRate, sqliteReDerivationDeps } from "../core/metrics/re-derivation.js";
import { reconcileLane } from "../core/embedding/embedding-config.js";
import type { EmbeddingConfigStore, EmbeddingLaneConfig } from "../core/embedding/embedding-config.js";
import { backfillFacts } from "../core/facts/backfill-facts.js";
import { adapterStateReader, createIngestLagMonitor, ingestLagThresholdHours } from "../core/health/ingest-lag.js";
import { createSloMetricsStore, SLO_TARGETS } from "../core/health/slo-metrics.js";
import { DEFAULT_IDLE_MINUTES, ScanScheduler } from "../core/scheduler/scheduler.js";
import { warnOnRetiredEnvKeysOnce } from "./retired-env.js";
import { MemoSweepScheduler } from "../core/hook/memo-sweep.js";
import { installTimestampedConsole } from "../core/logging/timestamped-console.js";
import { isAgentLoaded, isBenignBootoutError } from "./launchctl-helpers.js";
import { DAEMON_PKILL_PATTERN, planRestart, executeRestartPlan, type ExecuteRestartPlanDeps } from "./restart-helpers.js";
import { isDevBuild, updateCheckCachePath } from "./upgrade-helpers.js";
import { applyEnvAssignment } from "./config-env.js";
import { adapterFromSource, closeAdapters } from "../core/adapters/from-source.js";
import { adapterForCurrentSession, findCurrentSession, runtimeAdapterNames, sessionIdFromEnvironment } from "../core/transcript/current-session.js";
import type { TranscriptAdapter } from "../ports/transcript-adapter.js";
import type { LLMClient } from "../ports/llm-client.js";
import { runDigest } from "./digest.js";
import { installScope } from "../core/signals/install-scope.js";
import { buildWorkDigest } from "../core/work-digest/build-work-digest.js";
import { composeWorkDigest } from "../core/work-digest/compose-work-digest.js";
import { defaultTopicProvider, aliasTopicProvider, type TopicProvider } from "../core/work-digest/topics.js";
import { runChecksOnSqlite, runChecksOnPg, applyFixOnSqlite, applyFixOnPg, planConflictRepairsOnSqlite, planConflictRepairsOnPg, planDanglingRepairsOnSqlite, planDanglingRepairsOnPg, planStaleAdapterStatePrune, planStaleAdapterStatePruneOnPg, stalePruneSources, type StalePruneSource } from "../core/integrity/check-invariants.js";
import { conflictRepairLine, danglingRepairLine, fixReportLines } from "./doctor-fix-report.js";
import { resolveRecallScope } from "../core/recall/resolve-scope.js";
import { suggestMerges } from "../core/entities/dedup-suggest.js";
import { DEFAULT_NLM_PORT } from "../shared/net.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MIGRATIONS_DIR = resolve(__dirname, "../../migrations");
const CLASSIFIER_FIXTURES_DIR = resolve(__dirname, "../../fixtures/classifier-gold");
const PG_MIGRATIONS_DIR = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../migrations/pg",
);
const UI_DIST = resolve(__dirname, "../../dist/ui");
const DEFAULT_DB_PATH = resolve(homedir(), ".nlm/canonical.sqlite");

const DEFAULT_PORT = Number.parseInt(DEFAULT_NLM_PORT, 10);

function dbPath(): string {
  return process.env["NLM_DB_PATH"] ?? DEFAULT_DB_PATH;
}

function port(): number {
  const raw = process.env["NLM_PORT"];
  if (!raw) return DEFAULT_PORT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1 || n > 65_535) return DEFAULT_PORT;
  return n;
}

function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function ollamaUrl(): string {
  return process.env["NLM_OLLAMA_URL"] ?? "http://localhost:11434";
}

export function resolveDigestDate(date: string | undefined): string {
  if (date !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`invalid --date "${date}"; expected YYYY-MM-DD`);
    }
    return date;
  }
  const d = new Date();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mo}-${da}`;
}

function workDigestEnv(): { idleThresholdMin: number; deepBlockMin: number } {
  const idle = Number.parseInt(process.env["NLM_WORK_IDLE_THRESHOLD_MIN"] ?? "5", 10);
  const deep = Number.parseInt(process.env["NLM_WORK_DEEP_BLOCK_MIN"] ?? "25", 10);
  return {
    idleThresholdMin: Number.isFinite(idle) && idle > 0 ? idle : 5,
    deepBlockMin: Number.isFinite(deep) && deep > 0 ? deep : 25,
  };
}

const TREND_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export function shouldAppendTrend(lastLineTs: string | null, now: number): boolean {
  if (lastLineTs === null) return true;
  const parsed = Date.parse(lastLineTs);
  if (!Number.isFinite(parsed)) return true;
  return now - parsed >= TREND_INTERVAL_MS;
}

/**
 * Recomputes `computeReDerivationRate` and overwrites the pairs cache file
 * (#405) that `@core/storage/sqlite-outcome-store.js` reads instead of
 * recomputing the same O(n^2) scan inline. Called every 24h corpus-monitor
 * cycle (not gated by `shouldAppendTrend`, which only paces the separate
 * append-only trend log) so the cache stays ~24h fresh while the monitor
 * runs. Exported for direct testing and smoke runs against a corpus copy.
 * `tenantId` scopes both the session scan (sqliteReDerivationDeps) and the
 * cache file this write targets — two tenants must never compute or read
 * each other's pairs.
 */
export async function persistReDerivationPairs(
  rawDb: Parameters<typeof sqliteReDerivationDeps>[0],
  tenantId: string,
  pairsPath: string,
  windowDays: number,
): Promise<Awaited<ReturnType<typeof computeReDerivationRate>>> {
  const report = await computeReDerivationOffLoop(rawDb, tenantId, windowDays);
  // Write-temp-then-rename: the outcome adapters read this file on every
  // get_session, so a crash mid-write must never leave truncated JSON at
  // the final path. rename is atomic within the same directory.
  const tmpPath = `${pairsPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(report.pairs), "utf8");
  renameSync(tmpPath, pairsPath);
  return report;
}

/**
 * One daemon pass of the exemplar embed-backfill (T1772 review): the sweep
 * opens the live store read-write (a vector upsert per missing row, plus
 * the rebuild path), so it asks the disk guard before touching it — the
 * same contract as the db-backup, fact-embed-sweep and chunk-embed-sweep
 * ticks; without the gate a tripped volume takes this sweep's writes
 * straight into SQLITE_FULL, the exact failure the guard exists to
 * prevent. Exported with the gate inside the tick so the pairing is
 * testable; `backfill` is the live-store sweep, injected so the gate is
 * provably ahead of any write. Errors stay one log line — a daemon timer
 * must never crash on a pass.
 */
/**
 * One repair-sweep summary. Failures are named only when there are some: the
 * daemon's log levels are textual, and "(0 failed)" made every clean repair an
 * ERROR line (86 of them in daemon.err by 2026-11-23), drowning real ones.
 */
export function repairLine(job: string, repaired: number, attempted: number, failed: number, shed = false): string {
  const notes = [...(failed > 0 ? [`${failed} failed`] : []), ...(shed ? ["shed at cap"] : [])];
  return `[${job}] ${repaired}/${attempted} repaired${notes.length ? ` (${notes.join(", ")})` : ""}`;
}

export async function runExemplarBackfillTick(deps: {
  diskGuard: { shouldSkip(job: string): Promise<boolean> };
  backfill: () => Promise<Pick<ExemplarBackfillReport, "total" | "succeeded" | "failed">>;
  logger?: (msg: string) => void;
}): Promise<void> {
  const log = deps.logger ?? ((m: string) => console.error(m));
  if (await deps.diskGuard.shouldSkip("exemplar-backfill")) return;
  try {
    const report = await deps.backfill();
    if (report.succeeded > 0 || report.failed > 0) {
      log(repairLine("exemplar-backfill", report.succeeded, report.total, report.failed));
    }
  } catch (e) {
    log(`[exemplar-backfill] error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function loadTopicProvider(): TopicProvider {
  try {
    const raw = readFileSync(join(homedir(), ".nlm", "work-topics.json"), "utf8");
    const map = JSON.parse(raw) as Record<string, string>;
    return aliasTopicProvider(map);
  } catch {
    return defaultTopicProvider;
  }
}

async function reconcileEmbeddingLanes(
  storage: SqliteStorage | PgStorage,
  embedder: LLMClient,
  codeEmbedder: CodeEmbedder,
  lanes: { readonly prose: EmbedderLaneValues; readonly code: EmbedderLaneValues },
): Promise<void> {
  const configStore = (storage as { embeddingConfig?: EmbeddingConfigStore }).embeddingConfig;
  if (!configStore) return;

  const nowIso = new Date().toISOString();

  try {
    const result = await embedder.embed("nlm dimension probe", "query");
    const dim = result.vector.length;
    const info = lanes.prose;
    const runtime: EmbeddingLaneConfig = { lane: "prose", provider: info.provider, model: info.model, dim };
    const rec = await reconcileLane(configStore, runtime, nowIso);
    if (rec.state === "stale") {
      const stored = rec.stored!;
      console.error(
        `nlm-memory: prose embedding lane stale: stored ${stored.provider}/${stored.model}@${stored.dim}` +
        ` vs runtime ${info.provider}/${info.model}@${dim}; run \`nlm embed-backfill\` to re-embed`,
      );
      setLaneHealth("prose", "stale");
    } else {
      setLaneHealth("prose", "ok");
    }
  } catch {
    // probe failure; prose lane stays unknown
  }

  if (process.env["NLM_CODE_EXEMPLARS_ENABLED"] !== "1") return;
  try {
    const result = await codeEmbedder.embed("nlm dimension probe", "query");
    const dim = result.dim;
    const { provider, model } = lanes.code;
    const runtime: EmbeddingLaneConfig = { lane: "code", provider, model, dim };
    const rec = await reconcileLane(configStore, runtime, nowIso);
    if (rec.state === "stale") {
      const stored = rec.stored!;
      console.error(
        `nlm-memory: code embedding lane stale: stored ${stored.provider}/${stored.model}@${stored.dim}` +
        ` vs runtime ${provider}/${model}@${dim}; run \`nlm embed-backfill --exemplars\` to re-embed`,
      );
      setLaneHealth("code", "stale");
    } else {
      setLaneHealth("code", "ok");
    }
  } catch {
    // probe failure; code lane stays unknown
  }
}

async function buildAdapters(sources: SourceRegistryPort, tenantId: string): Promise<TranscriptAdapter[]> {
  // Sources table is the source of truth. Each enabled row maps to one
  // adapter via adapterFromSource(). Detection still gates registration —
  // a row pointing at a missing dir won't poll. NLM_ADAPTERS keeps working
  // as a name-based filter for forcing a subset during dev.
  const explicit = process.env["NLM_ADAPTERS"];
  const allowed = explicit ? new Set(explicit.split(",").map((s) => s.trim())) : null;
  const rows = await sources.list(tenantId);
  const out: TranscriptAdapter[] = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    const adapter = adapterFromSource(row);
    if (!adapter) continue;
    if (allowed && !allowed.has(adapter.name)) continue;
    if (!adapter.detect().enabled) continue;
    out.push(adapter);
  }
  return out;
}

async function buildStorage(path: string, singleWriterGuard = false): Promise<SqliteStorage | PgStorage> {
  const pgUrl = process.env["NLM_PG_URL"];
  if (pgUrl) {
    const storage = PgStorage.create({ connectionString: pgUrl, migrationsDir: PG_MIGRATIONS_DIR });
    await storage.init();
    return storage;
  }
  return SqliteStorage.create({ dbPath: path, migrationsDir: MIGRATIONS_DIR, singleWriterGuard });
}

export async function buildStack() {
  // Load .env before any registry seeds so secrets carried in env vars
  // (DEEPSEEK_API_KEY today; OPENAI_API_KEY etc. tomorrow) bridge into
  // the providers table on first boot under launchd.
  autoloadEnv();
  // A restore staged via POST /api/data/restore is promoted here, before
  // the store opens — the daemon can't swap a DB file it already holds.
  const restored = applyPendingRestore(dbPath());
  if (restored.applied) {
    console.error(`nlm-memory: restored database from staged backup`);
    if (restored.archivedTo) console.error(`  previous db archived at ${restored.archivedTo}`);
  }
  const storage = await buildStorage(dbPath(), true);
  // T3358: warm the SQLite read pool before serving to reduce cold keyword
  // recall latency. Pg init already ran inside buildStorage.
  // T3538: semantic workers start on first use and finish booting even if
  // the request that started them is cancelled.
  if (storage instanceof SqliteStorage) {
    await storage.init();
    const warmStatus = await storage.warmReadPool();
    if (warmStatus !== "warm") {
      console.error(`[nlm] read pool warmup ${warmStatus}, continuing with lazy boot`);
    }
    // T3401 follow-up: the writer worker is lazy (see SqliteStorage.init),
    // so warm it here — before serving — or the first insert would pay
    // thread startup inside its 250ms slice. Best-effort like the pools: a
    // failure falls back to boot-on-first-write.
    try {
      await storage.sessions.writeWorker?.warmup();
    } catch (e) {
      console.error(`[nlm] write worker warmup failed, continuing with lazy boot: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Dreaming lane settings (T1729): a stored row wins over the NLM_DREAM_*
  // env seed, and the store stays attached so every accepted
  // POST /api/dreaming writes the document back through this handle. A row
  // the settings module refuses to read falls back to env inside the load.
  await loadStoredDreamSettings(storage.dreamSettings, { logger: (msg) => console.error(msg) });
  const store = storage.sessions;
  // FactStore shares the SessionStore's connection so session+facts ingest
  // can commit in one transaction. Phase B.1 wires it in; no callers yet.
  const facts = storage.facts;
  const signals = storage.signals;
  const scope = installScope();
  const sources = storage.sources;
  await sources.seedDefaults(DEFAULT_TEAM_ID);
  const providers = storage.providers;
  // Provider seeding is SQLite-only: it bridges from the local DEEPSEEK_API_KEY
  // env, which is wrong for a hosted multi-tenant PG. PgProviderRegistry has no
  // seedDefaults (not on ProviderRegistryPort), so this narrows to the SQLite case.
  if (providers instanceof ProviderRegistry) await providers.seedDefaults(DEFAULT_TEAM_ID);
  // Recall only uses embed(). Default embedder is local Ollama; NLM_EMBED_*
  // can point it at any OpenAI-compatible endpoint. Classifier is wired
  // separately for Phase D ingest.
  const lanes = {
    prose: laneValues(resolveEmbedderLane("prose", await storage.embedderSettings.get("prose"), process.env)),
    code: laneValues(resolveEmbedderLane("code", await storage.embedderSettings.get("code"), process.env)),
  };
  const embedder = new EmbedderBox(buildEmbedderFrom(lanes.prose));
  const codeEmbedder = new CodeEmbedderBox(buildCodeEmbedderFrom(lanes.code));
  const classifier = buildClassifier(await storage.classifierSettings.get());
  if (judgeModeFromEnv() !== "off" && store instanceof SqliteSessionStore) {
    store.setFactJudge(new FactJudge({ store: facts, llm: classifier, embedder }));
  }
  const wsStore = storage.workstreams;
  const recall = new RecallService({
    store,
    llm: embedder,
    properties: storage.properties,
    factStore: facts,
    learnerDeps: { learners: storage.learners, sessions: store },
    exemplarStore: storage.exemplars,
    codeEmbedder,
    installScope: scope,
    resolveWorkstreamMembers: async (tenantId, selector) => (await resolveRecallScope(wsStore, tenantId, selector)).workstreamIds ?? [],
  });
  const factRecall = new FactRecallService({ factStore: facts, llm: embedder, properties: storage.properties,
    resolveWorkstreamMembers: async (tenantId, selector) => (await resolveRecallScope(wsStore, tenantId, selector)).workstreamIds ?? [],
  });
  return { storage, store, facts, signals, scope, sources, providers, recall, factRecall, embedder, codeEmbedder, classifier, lanes };
}

export interface ClassifierEvalDeps {
  readonly classify: (transcript: string) => Promise<import("../ports/llm-client.js").ClassifyResult>;
  readonly provider: string;
  readonly model: string;
  readonly fixturesDir: string;
  readonly limit?: number;
  readonly json: boolean;
  readonly stdout: (s: string) => void;
}

export async function runClassifierEvalCommand(deps: ClassifierEvalDeps): Promise<void> {
  const { runClassifierFixtureEval } = await import("../core/eval/classifier-fixture-eval.js");
  const result = await runClassifierFixtureEval(
    deps.classify,
    deps.fixturesDir,
    deps.limit !== undefined ? { limit: deps.limit } : undefined,
  );
  if (deps.json) {
    deps.stdout(JSON.stringify({ ...result, provider: deps.provider, model: deps.model }, null, 2) + "\n");
    return;
  }
  const a = result.aggregate;
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  deps.stdout(`lane: ${deps.provider}/${deps.model}\n`);
  deps.stdout(`n=${result.perTranscript.length}\n`);
  deps.stdout(`schema-valid:     ${pct(a.schemaValidRate)}\n`);
  deps.stdout(`label-accuracy:   ${pct(a.labelAccuracy)}\n`);
  deps.stdout(`entity-F1:        ${pct(a.entityF1)}\n`);
  deps.stdout(`decision-F1:      ${pct(a.decisionF1)}\n`);
  deps.stdout(`conf-calibration: ${pct(a.confidenceCalibrationRate)}\n`);
  deps.stdout(`p50-latency:      ${a.p50LatencyMs}ms\n`);
  deps.stdout(`p95-latency:      ${a.p95LatencyMs}ms\n`);
  if (a.timedOutOrUnreachable > 0) {
    deps.stdout(`timed-out:        ${a.timedOutOrUnreachable} fixture(s) scored as failures (LLM unreachable/timeout)\n`);
  }
  deps.stdout(`see: docs/classifier-tiers.md\n`);
}

const program = new Command();
program
  .name("nlm")
  .description("Local-first memory operating system for AI operators")
  .version(pkg.version);

const transcriptCmd = program
  .command("transcript")
  .description("Read normalized transcripts from the registered runtime sources");

transcriptCmd
  .command("current")
  .description("Print the current runtime session as normalized JSON (session-close's scanner input)")
  .option("--runtime <name>", "auto, antigravity, claude-code, codex, hermes, muse, opencode, or pi", "auto")
  .option("--session-id <id>", "exact runtime session ID (default: the runtime's session env var, else newest in --cwd)")
  .option("--cwd <path>", "project directory for the newest-session fallback", process.cwd())
  .option("--since-min <n>", "newest-session lookback in minutes", (v) => Number.parseInt(v, 10), 1440)
  .action(async (opts: { runtime: string; sessionId?: string; cwd: string; sinceMin: number }) => {
    autoloadEnv();
    if (!Number.isFinite(opts.sinceMin) || opts.sinceMin < 1) {
      throw new Error("--since-min must be a positive integer");
    }
    const adapterNames = runtimeAdapterNames(opts.runtime, process.env);
    const sessionId = opts.sessionId ?? sessionIdFromEnvironment(adapterNames, process.env);
    const storage = await buildStorage(dbPath());
    try {
      await storage.sources.seedDefaults(DEFAULT_TEAM_ID);
      const allowed = adapterNames ? new Set(adapterNames) : null;
      const adapters = (await storage.sources.list(DEFAULT_TEAM_ID))
        .map((row) => adapterForCurrentSession(row, process.env))
        .filter((a): a is TranscriptAdapter => a !== null && (!allowed || allowed.has(a.name)));
      const result = await findCurrentSession({
        adapters,
        ...(sessionId ? { sessionId } : {}),
        cwd: opts.cwd,
        since: new Date(Date.now() - opts.sinceMin * 60_000),
      });
      if (!result) {
        const runtime = opts.runtime === "auto" ? "a registered runtime" : opts.runtime;
        throw new Error(`no ${runtime} transcript found ${sessionId ? `with session ID ${sessionId}` : `for ${opts.cwd}`}`);
      }
      process.stdout.write(
        JSON.stringify({ schemaVersion: 1, adapter: result.adapterName, selection: result.selection, session: result.session }) + "\n",
      );
    } finally {
      await storage.close();
    }
  });

program
  .command("start")
  .description("Boot the HTTP server + ingest scheduler")
  .option("--no-scheduler", "HTTP only; skip the ingest tick loop")
  .option("--interval-min <n>", "scheduler tick interval (min, default 10)", (v) => Number.parseInt(v, 10), 10)
  .action(async (opts) => {
    // T1771: launchd routes the daemon's stdout/stderr to ~/.nlm/daemon.log /
    // daemon.err with no timestamps on any of the ~300 lines it writes. Only
    // this long-running path installs the prefix; one-shot CLI commands keep
    // their output verbatim (terminal noise + `--json` pipes).
    installTimestampedConsole();
    // Self-heal perms on every daemon start. Idempotent. Covers upgrade
    // path from pre-v0.4.2 installs where ~/.nlm contents were world-readable.
    hardenNlmDirPermissions();
    // Generate NLM_MCP_TOKEN if missing so /api/* gets Bearer-protected for
    // non-browser callers. Idempotent: re-reads persisted token first.
    autoloadEnv();
    warnOnRetiredEnvKeysOnce();
    const mcpToken = ensureMcpToken();
    const workTracker = new WorkTracker();
    const managedTimers = new ManagedTimers();
    const warmupAbort = new AbortController();
    let earlyShutdownRequested = false;
    let earlyDeadline: ReturnType<typeof setTimeout> | undefined;
    const earlyShutdown = () => {
      earlyShutdownRequested = true;
      workTracker.stopAdmission();
      warmupAbort.abort();
      earlyDeadline ??= setTimeout(() => {
        console.error("[shutdown] startup did not finish within 30 seconds");
        process.exit(1);
      }, 30_000);
    };
    process.on("SIGINT", earlyShutdown);
    process.on("SIGTERM", earlyShutdown);
    const { storage, store, facts, signals, scope, sources, providers, recall, factRecall, embedder, codeEmbedder: codeEmb, classifier, lanes } = await buildStack();
    // Local-mode continuity (program spec §3 M3): idempotently seed the
    // existing NLM_MCP_TOKEN's hash for the default team, so an install that
    // already has a token keeps authenticating through the same
    // resolveTeamByToken path as any future per-team token. No-op after the
    // first boot (ensureActive is insert-if-absent).
    await storage.teamTokens.ensureActive(hashTeamToken(mcpToken), DEFAULT_TEAM_ID);
    const { existsSync } = await import("node:fs");
    const hasMcpToken = Boolean(process.env["NLM_MCP_TOKEN"]);
    // Job supervision: owns the daemon's own reprocess child, restarting it
    // on a non-clean exit while work remains and reporting stalls — see
    // core/jobs/job-supervisor.ts for why this exists (a detached
    // `nlm reprocess` died on OOM and sat unobserved).
    // onEvent -> fireAlert is fire-and-forget on purpose: fireAlert already
    // never throws (best-effort delivery, see fire-alert.ts) and JobSupervisor
    // itself catches/logs anything an onEvent callback throws, so this can't
    // crash the daemon either way.
    const jobSupervisor = new JobSupervisor({
      job: "reprocess",
      spawnChild: createJobSpawnChild({ subcommand: "reprocess", execPath: process.execPath, nlmScriptPath: __filename }),
      clock: realClock,
      onEvent: (event) => {
        void workTracker.track(fireAlert(buildJobAlertEvent(event)));
      },
    });
    // Embedding rebuild: the same supervisor running `nlm embed-backfill`, started
    // by a confirmed embedder settings change (PUT /api/embedder/settings).
    const embedJobSupervisor = new JobSupervisor({
      job: "embed-rebuild",
      spawnChild: createJobSpawnChild({ subcommand: "embed-backfill", execPath: process.execPath, nlmScriptPath: __filename }),
      clock: realClock,
      onEvent: (event) => {
        void workTracker.track(fireAlert(buildJobAlertEvent(event)));
      },
    });
    const ingestLag = createIngestLagMonitor({
      listAdapters: () => buildAdapters(sources, DEFAULT_TEAM_ID),
      readState: adapterStateReader(store),
      idleMinutes: DEFAULT_IDLE_MINUTES,
      thresholdHours: ingestLagThresholdHours(),
      schedulerIntervalMs: opts.intervalMin * 60_000,
    });
    // T1772: one disk guard for the whole daemon — every write-heavy tick
    // (ingest, embed sweeps, the scheduled backup) asks it before touching
    // the store, and /api/health exposes its last snapshot. Reads are never
    // gated. See core/health/disk-guard.ts.
    const diskGuard = createDiskGuard({ path: dbPath(), logger: (m) => console.error(m) });
    // T1771: rolling 24h/7d SLO counters for GET /api/health/slo. Hook
    // processes own hook-log.jsonl, so the daemon tail-reads it by byte
    // offset; the counter file persists atomically on the refresh timer.
    const sloMetrics = createSloMetricsStore();
    sloMetrics.load();
    const app = createApp({
      ...(storage.nxtosSessionStarts ? { nxtosSessionStarts: storage.nxtosSessionStarts } : {}),
      workTracker,
      ingestLag,
      diskGuard: () => diskGuard.status(),
      slo: sloMetrics,
      properties: storage.properties,
      recall,
      store,
      liveStore: store,
      factRecall,
      factStore: facts,
      dbPath: dbPath(),
      classifier,
      classifierSettings: storage.classifierSettings,
      sources,
      jobSupervisor,
      embedder: { settings: storage.embedderSettings, config: storage.embeddingConfig, prose: embedder, code: codeEmb, jobs: embedJobSupervisor, env: process.env },
      providers,
      teamTokens: storage.teamTokens,
      ingest: {
        classifier,
        embedder,
        store,
        ...(facts ? { factStore: facts } : {}),
        classifierDescriptor: { provider: classifier.provider, model: classifier.model },
      },
      signalStore: signals,
      learnerRecall: { learners: storage.learners, sessions: store },
      installScope: scope,
      // Signal scope inheritance (NLM_SCOPE_STAMP): a signal with only a
      // session_id inherits that session's stamped scope at ingest.
      sessionScopeReader: store,
      // Code-exemplar lane. The store + code embedder are always wired; the
      // NLM_CODE_EXEMPLARS_ENABLED flag gates capture (POST /api/signal) and
      // the /api/exemplar + /api/recall-code routes at request time.
      exemplarStore: storage.exemplars,
      codeEmbedder: codeEmb,
      // Voice lane (T2438): always wired; NLM_VOICE_ENABLED gates the route at
      // request time, so a flag-off install answers 404 rather than 503.
      writingSampleStore: storage.writingSamples,
      // Dreaming control plane (GET/POST /api/dreaming): the daemon owns the
      // one process-global dream-settings module the passes read, so it is
      // always wired — without it the Dreaming settings page 503s. The risky
      // switch behind it (contradiction apply mode) is refused inside the
      // settings module until that pass's precision gate passes.
      dreaming: true,
      ...(existsSync(UI_DIST) ? { uiDist: UI_DIST } : {}),
      // Wire POST /mcp only when NLM_MCP_TOKEN is present. Absent = route never
      // mounts, zero attack surface. Present = token-gated Streamable-HTTP MCP
      // endpoint for container agents (e.g. Hermes WebUI).
      ...(hasMcpToken
        ? {
            mcpDeps: {
              slo: sloMetrics,
              recall,
              store,
              factRecall,
              factStore: facts,
              // Parity with the stdio `nlm mcp` server: remote/container MCP
              // clients hitting POST /mcp get recall_code too when the flag is on.
              exemplarStore: storage.exemplars,
              codeEmbedder: codeEmb,
              writingSamples: storage.writingSamples,
              installScope: scope,
              signalStore: signals,
              sessionScopeReader: store,
              workDigest: { store, topicProvider: loadTopicProvider(), workstreams: storage.workstreams, ...workDigestEnv() },
              properties: storage.properties,
              workstreams: { store: storage.workstreams, sessions: store, facts: facts, exemplars: storage.exemplars },
              learners: { store: storage.learners, workstreams: storage.workstreams, sessions: store },
            },
          }
        : {}),
    });
    void workTracker.track(warmCodeEmbedder(codeEmb, warmupAbort.signal));
    void workTracker.track(reconcileEmbeddingLanes(storage, embedder, codeEmb, lanes).catch(() => {}));

    // Retried, not one-shot. A single attempt with a swallowed catch latched
    // this stage cold for the whole uptime whenever the backend was not yet
    // servable, which is the normal case when the embedder host is started by
    // hand after a reboot.
    void workTracker.track(retryUntilWarm({
      signal: warmupAbort.signal,
      attempt: () => embedder.embed("warmup init", "query", { signal: warmupAbort.signal }),
      onSuccess: () => {
        markWarm("textEmbedder");
        setLaneHealth("prose", "ok");
      },
      onFailure: (reason, attempt) => markWarmFailure("textEmbedder", reason, attempt),
      sleep: (ms) => delay(ms, undefined, { signal: warmupAbort.signal, ref: false }),
    }));

    void workTracker.track(Promise.resolve().then(() => recall
      .search(DEFAULT_TEAM_ID, { query: "warmup init", mode: "keyword", limit: 1 }))
      .then(() => markWarm("fts5"))
      .catch(() => {}));

    const p = port();
    // T679 measurement. better-sqlite3 calls are synchronous, so any background
    // job that scans without a LIMIT freezes every in-flight request for the
    // whole duration — which is what a prompt-recall hook timeout looks like.
    // These two hooks name the offender: a process-wide lag sample every 5
    // minutes, plus one `[loop] <job> took ..` line whenever a single
    // synchronous slice inside a job crosses 250ms. NLM_LOOP_LOG=0 mutes both.
    const loopMonitor = startLoopLagMonitor({
      logger: (msg) => console.error(msg),
      // Use the same threshold for SLO counting and rate-limited job
      // attribution, so even short breaches can appear in the daemon log.
      stallThresholdMs: SLO_TARGETS.maxStallMs,
      onStallObserved: (ms, jobs) => sloMetrics.recordStall(ms, undefined, jobs),
    });
    // T1757: every daemon job registers itself in the process-wide active-job
    // set whether or not timing is on, so the `[loop] stall <ms>ms during: ..`
    // line the lag monitor emits can name who was holding the loop. Muting the
    // timing lines (NLM_LOOP_LOG=0) must not blind the attribution.
    const loopLogMuted = process.env["NLM_LOOP_LOG"] === "0";
    const loopLog = (msg: string) => console.error(msg);
    const timedJob = <T>(name: string, run: () => Promise<T> | T): Promise<T> =>
      workTracker.track(withActiveJob(name, () =>
        loopLogMuted ? Promise.resolve().then(run) : timeJob(name, run, { logger: loopLog }),
      ));
    const httpServer = serve({ fetch: app.fetch, port: p, hostname: "127.0.0.1" }, (info) => {
      console.error(`nlm-memory http listening on http://localhost:${info.port}`);
      if (hasMcpToken) {
        console.error(`  mcp:    http://localhost:${info.port}/mcp (token-gated)`);
      }
      console.error(`  db:     ${dbPath()}`);
      console.error(`  ollama: ${ollamaUrl()}`);
      const classifier = (process.env["NLM_CLASSIFIER"] ?? "ollama").toLowerCase();
      const egress = classifierEgressNotice(classifier, process.env["NLM_CLASSIFIER_BASE_URL"]);
      const classifyTarget =
        classifier === "openai" && process.env["NLM_CLASSIFIER_BASE_URL"]
          ? `${classifier} (${process.env["NLM_CLASSIFIER_BASE_URL"]})`
          : classifier;
      console.error(`  classify: ${classifyTarget} [${egress ? "cloud egress" : "local"}]`);
      if (egress) console.error(`  notice: ${egress}`);
      // Passive update notice. Fire-and-forget so a slow npm registry
      // round-trip can't delay the startup banner; surfaced only when
      // strictly behind. See src/core/update-check/check.ts for the
      // local-first / no-telemetry contract this honors. The instruction
      // itself depends on the layout the running bundle lives in — an
      // npm `-g` install upgrades with npm, a NxtOS versioned install
      // flips its `current` pointer and npm would install a copy nothing
      // loads.
      if (workTracker.isAccepting()) {
        void workTracker.track(getUpdateStatus({ currentVersion: pkg.version }).then((status) => {
          if (status.behind && status.latest) {
            console.error(formatUpdateNotice(status.current, status.latest, __dirname));
          }
        }));
      }
    });

    // Keep the SQLite WAL bounded. WAL mode is on but nothing else
    // checkpoints it; under continuous readers it grows without limit
    // (it had reached 38 MB), which slows every read. Drain once at boot,
    // then every 5 minutes. Skip entirely when using PgStorage (no WAL).
    if (!(storage instanceof PgStorage)) {
          const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60_000;
          const sqliteStore = store as import("../core/storage/sqlite-session-store.js").SqliteSessionStore;
          // T3358: fire-and-forget for startup timing (awaiting a worker
          // round-trip would delay every sweep registration line), but tracked
          // so shutdown drains it: process.exit with an in-flight worker
          // aborts (SIGABRT) instead of exiting 0. The 5-minute compactor
          // retries, so a lost boot race changes nothing.
          void workTracker.track(
            withActiveJob("wal-checkpoint", () => sqliteStore.checkpointOffLoop()).catch(() => {
              // Boot checkpoint can lose a race with readers — the interval retries.
            }),
          );
          // T1770 opportunistic pre-drain: a 5 s stat gate with a ~500-frame
          // threshold keeps the WAL below the 1000-page auto-checkpoint trip,
          // so the inline fsync burst fires less often on the writer path.
          // PASSIVE-only on a one-shot worker; the auto backstop, durability
          // settings and the TRUNCATE compactor below are unchanged, and a
          // missed or deferred pre-drain falls back to them silently.
          const walPredrainer = createWalPredrainer({
            dbPath: fileBackedDbPath(sqliteStore.rawDb()) ?? dbPath(),
            pageSize: Number(sqliteStore.rawDb().pragma("page_size", { simple: true })),
          });
          const walPredrainTimer = managedTimers.interval(() => {
            void timedJob("wal-predrain", () => walPredrainer.maybePredrain()).catch(() => {
              // Best-effort: the auto backstop and the compactor cover a miss.
            });
          }, WAL_PREDRAIN_CHECK_INTERVAL_MS);
          walPredrainTimer.unref();
          const t = managedTimers.interval(() => {
            void timedJob("wal-checkpoint", async () => {
              // T3358: TRUNCATE runs on a one-shot worker (fail-fast on
              // locks), never on the loop — the RC12 6.7s `wal-checkpoint`
              // sync slice after a large prune cannot recur. Never race an
              // in-flight off-loop drain; a busy/uncheckpointed result or a
              // throw just means the next 5-minute turn retries.
              if (walPredrainer.workerInFlight) return;
              await sqliteStore.checkpointOffLoop();
            }).catch(() => {
              // Checkpoint contention — the next tick retries.
            });
          }, WAL_CHECKPOINT_INTERVAL_MS);
          t.unref();
    }

    // Signal retention prune. Best-effort, every 6h, default 90d. Runs on
    // both SQLite and Pg backends since both expose pruneOlderThan().
    const parsedRetentionDays = Number.parseInt(process.env["NLM_SIGNAL_RETENTION_DAYS"] ?? "90", 10);
    const SIGNAL_RETENTION_DAYS = Number.isFinite(parsedRetentionDays) && parsedRetentionDays > 0 ? parsedRetentionDays : 90;
    const SIGNAL_PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
    const signalPruneTimer = managedTimers.interval(() => {
      const cutoff = new Date(Date.now() - SIGNAL_RETENTION_DAYS * 86_400_000).toISOString();
      void timedJob("signal-prune", () => signals.pruneOlderThan(DEFAULT_TEAM_ID, cutoff)).catch(() => { /* prune is best-effort */ });
    }, SIGNAL_PRUNE_INTERVAL_MS);
    signalPruneTimer.unref();

    // NLM_ALERT_WEBHOOK self-reporting: version-drift + embedder-cold
    // transitions POST to an operator-owned webhook. No-op (zero network
    // calls) when the env var is unset — see core/alerts/fire-alert.ts.
    const ALERT_CHECK_INTERVAL_MS = 5 * 60_000;
    // Drift stays hourly: every 12th round (the update check itself is cached 24h).
    const ALERT_DRIFT_EVERY_N_ROUNDS = 12;
    let alertRound = 0;
    const alertHealthTimer = managedTimers.interval(() => {
      alertRound += 1;
      void timedJob("alert-health", () =>
        runAlertChecks([
          () => checkEmbedderAndAlert(),
          () => checkIngestLagAndAlert(() => ingestLag.get()),
          // T1769 backlog-age coverage, same 5-minute cadence, best-effort
          // like every other check here. Classifier reuses the cached ingest
          // report plus in-process progress (zero new queries); embedding
          // samples the two small pending tables (one aggregate each, async
          // on PG) — bounded by the failure count, never by the corpus.
          () => checkClassifierBacklogAndAlert(() => ingestLag.get(), () => classifyOutcomesSnapshot(), () => classifyInflightSnapshot()),
          () => checkEmbeddingBacklogAndAlert(
            () => storage instanceof PgStorage
              ? oldestFactEmbedPendingOnPg(storage.pgPool())
              : oldestFactEmbedPending((storage as SqliteStorage).rawDb()),
            () => storage instanceof PgStorage
              ? oldestChunkEmbedPendingOnPg(storage.pgPool())
              : oldestChunkEmbedPending((storage as SqliteStorage).rawDb()),
          ),
          ...(alertRound % ALERT_DRIFT_EVERY_N_ROUNDS === 0
            ? [() => checkDriftAndAlert({ currentVersion: pkg.version })]
            : []),
        ]),
      );
    }, ALERT_CHECK_INTERVAL_MS);
    alertHealthTimer.unref();

    // SLO counters (T1771): tail the hook log for new recall outcomes, take
    // the cached /api/health/ingest numbers, persist the state file. Same
    // cadence as the alert checks; unref so diagnostics never hold the daemon
    // open, and timedJob so a slow tail shows up in the lag attribution.
    const SLO_REFRESH_INTERVAL_MS = 60_000;
    managedTimers.timeout(() => {
      void timedJob("slo-metrics", () => sloMetrics.refresh(ingestLag));
    }, 30_000).unref();
    managedTimers.interval(() => {
      void timedJob("slo-metrics", () => sloMetrics.refresh(ingestLag));
    }, SLO_REFRESH_INTERVAL_MS).unref();

    // Corpus monitor: 24h stats job + pairs-cache refresh + weekly trend log.
    // SQLite only. First run is delayed ~60s so warmup finishes first; then
    // repeats every 24h.
    if (!(storage instanceof PgStorage)) {
      const CORPUS_MONITOR_INTERVAL_MS = 24 * 60 * 60 * 1000;
      const CORPUS_MONITOR_INITIAL_DELAY_MS = 60 * 1000;
      const nlmDataDir = join(homedir(), ".nlm");
      const corpusStatsPath = join(nlmDataDir, "corpus-stats.jsonl");
      const rederivTrendPath = join(nlmDataDir, "re-derivation-trend.jsonl");
      const rederivPairsPath = join(nlmDataDir, "re-derivation-pairs.json");

      const runCorpusMonitor = async () => {
        try {
          const sqliteStorage = storage as SqliteStorage;
          const rawDb = sqliteStorage.rawDb();
          const deps = sqliteCorpusStatsDeps(rawDb, dbPath(), undefined, sqliteStorage.facts.readPool);
          const stats = await computeCorpusStats(deps);
          const thresholds = parseCorpusThresholds(process.env);
          const state = thresholdState(stats.dbBytes, thresholds);
          const ts = new Date().toISOString();
          // hapaxEntities derives from the denormalized entities.session_count column,
          // which drifts (~6% today) until the entity-merge primitive recomputes counts
          // exactly. This is a monitoring approximation, not ground truth.
          const snap = { ...stats, state, lastComputedAt: ts };
          setCorpusSnapshot(snap);
          mkdirSync(nlmDataDir, { recursive: true });
          appendFileSync(corpusStatsPath, JSON.stringify({ ts, ...stats, state }) + "\n", "utf8");
          if (state === "warn" || state === "alert") {
            console.error(`[corpus-monitor] ${state}: db is ${stats.dbBytes} bytes`);
          }

          const now = Date.now();
          let lastTrendTs: string | null = null;
          let lastTrendIsLegacyRate = false;
          try {
            const trendContent = readFileSync(rederivTrendPath, "utf8");
            const lines = trendContent.split("\n").filter(Boolean);
            const lastLine = lines[lines.length - 1];
            if (lastLine) {
              const parsed = JSON.parse(lastLine) as {
                ts?: string;
                rate?: number;
                sessionRate?: number;
              };
              lastTrendTs = typeof parsed.ts === "string" ? parsed.ts : null;
              lastTrendIsLegacyRate =
                typeof parsed.rate === "number" && parsed.sessionRate === undefined;
            }
          } catch {
            // file absent or unreadable; treat as no prior entry
          }
          // Pairs cache is refreshed every 24h cycle regardless of the trend
          // gate below - the trend JSONL is an append-only history and stays
          // on its existing weekly cadence, but the pairs cache is a single
          // overwritten file so refreshing it daily costs nothing extra and
          // keeps sqlite-outcome-store.ts's reads within a ~24h staleness
          // bound (see #405).
          const report = await workTracker.track(persistReDerivationPairs(rawDb, DEFAULT_TEAM_ID, rederivPairsPath, 42));
          if (shouldAppendTrend(lastTrendTs, now)) {
            if (lastTrendIsLegacyRate) {
              appendFileSync(
                rederivTrendPath,
                JSON.stringify({ ts, recalibrated: "2026-12-19", note: "sessionRate replaces pair-space rate; earlier rows are pair-space" }) + "\n",
                "utf8",
              );
            }
            appendFileSync(
              rederivTrendPath,
              JSON.stringify({ ts, windowDays: 42, sessionRate: report.sessionRate, reDerivingSessions: report.reDerivingSessions, decisionBearingSessions: report.decisionBearingSessions, pairCount: report.pairs.length }) + "\n",
              "utf8",
            );
          }
        } catch (e) {
          console.error(`[corpus-monitor] error: ${e instanceof Error ? e.message : String(e)}`);
        }
      };

      const corpusMonitorTimer = managedTimers.interval(() => { void timedJob("corpus-monitor", runCorpusMonitor); }, CORPUS_MONITOR_INTERVAL_MS);
      corpusMonitorTimer.unref();
      managedTimers.timeout(() => { void timedJob("corpus-monitor", runCorpusMonitor); }, CORPUS_MONITOR_INITIAL_DELAY_MS).unref();

      // Wiki projection: regenerate the generated markdown tree. SQLite only,
      // same as the corpus monitor. Idempotent, so a run with no corpus change
      // writes zero bytes. Failure leaves the previous tree untouched and
      // self-reports on the operator's webhook if one is configured. Opt-in:
      // nlm-memory is a published public package, so the projection only
      // registers (timer, directory, log line) when an operator explicitly
      // sets NLM_WIKI_DIR — an upgrade must never start writing ~500 markdown
      // files under a stranger's home directory on its own.
      const wikiDir = process.env["NLM_WIKI_DIR"];
      if (wikiDir) {
        const parsedWikiHours = Number.parseInt(process.env["NLM_WIKI_INTERVAL_HOURS"] ?? "6", 10);
        const WIKI_INTERVAL_MS =
          (Number.isFinite(parsedWikiHours) && parsedWikiHours > 0 ? parsedWikiHours : 6) * 60 * 60_000;
        const WIKI_INITIAL_DELAY_MS = 90 * 1000;
        const wikiConfig = {
          minFacts: positiveIntEnv("NLM_WIKI_MIN_FACTS", 3),
          minSessions: positiveIntEnv("NLM_WIKI_MIN_SESSIONS", 3),
          linkBase: process.env["NLM_WIKI_LINK_BASE"] ?? `http://127.0.0.1:${p}`,
        };
        const wikiTarget = join(wikiDir, "Memory");

        const runWikiProjection = async () => {
          try {
            const writer = new FsWikiWriter(wikiTarget);
            const today = new Date().toISOString().slice(0, 10);
            const result = await projectWiki({ facts, writer }, DEFAULT_TEAM_ID, wikiConfig, today);
            console.error(
              `[wiki] ${result.written} written, ${result.unchanged} unchanged, ${result.removed} removed` +
                (result.skippedReserved > 0
                  ? `, ${result.skippedReserved} skipped_reserved`
                  : ""),
            );
            const drift = buildWikiDriftEvent(result);
            if (drift) await fireAlert(drift);
          } catch (e) {
            console.error(`[wiki] error: ${e instanceof Error ? e.message : String(e)}`);
            await fireAlert(buildWikiFailureEvent(e)).catch(() => {
              // Self-reporting is best-effort; a webhook outage never escalates.
            });
          }
        };

        console.error(`  wiki: enabled, projecting to ${wikiTarget}`);
        const wikiTimer = managedTimers.interval(() => { void timedJob("wiki-projection", runWikiProjection); }, WIKI_INTERVAL_MS);
        wikiTimer.unref();
        managedTimers.timeout(() => { void timedJob("wiki-projection", runWikiProjection); }, WIKI_INITIAL_DELAY_MS).unref();
      }
    }

    // Exemplar embed-backfill: repairs code_exemplars rows whose vector was
    // dropped by a cold CodeRankEmbed on first capture (see
    // core/exemplars/embed-backfill.ts). SQLite only, same constraint as the
    // corpus monitor above — discovery reads code_exemplars_vec directly via
    // dbPath(). Daily cadence: the drop is a rare cold-embedder race, not a
    // steady leak, so this just keeps recall_code from silently degrading
    // between operator-run `nlm embed-backfill --exemplars` passes. The sweep
    // writes to the live store, so the tick asks the disk guard first (T1772).
    if (!(storage instanceof PgStorage) && process.env["NLM_CODE_EXEMPLARS_ENABLED"] === "1") {
      const EXEMPLAR_BACKFILL_INTERVAL_MS = 24 * 60 * 60 * 1000;
      const EXEMPLAR_BACKFILL_INITIAL_DELAY_MS = 120 * 1000;
      const runExemplarBackfill = () =>
        runExemplarBackfillTick({
          diskGuard,
          backfill: async () => {
            // Re-resolved per tick: a Settings save swaps codeEmb live, so boot-time lanes.code goes stale.
            const code = laneValues(resolveEmbedderLane("code", await storage.embedderSettings.get("code"), process.env));
            return backfillExemplarEmbeddings({
              tenantId: DEFAULT_TEAM_ID,
              dbPath: dbPath(),
              embedder: codeEmb,
              store: storage.exemplars,
              provider: code.provider,
              model: code.model,
              onStale: "skip",
            });
          },
          logger: (m) => console.error(m),
        });
      const exemplarBackfillTimer = managedTimers.interval(() => { void timedJob("exemplar-backfill", runExemplarBackfill); }, EXEMPLAR_BACKFILL_INTERVAL_MS);
      exemplarBackfillTimer.unref();
      managedTimers.timeout(() => { void timedJob("exemplar-backfill", runExemplarBackfill); }, EXEMPLAR_BACKFILL_INITIAL_DELAY_MS).unref();
      console.error("  exemplar-backfill: enabled, repair sweep every 24h");
    }

    // Schedule the next online backup from the verified snapshot's age.
    // Restarting shortly before it is due must not defer it another full interval.
    if (!(storage instanceof PgStorage) && scheduledBackupEnabled(process.env)) {
      const BACKUP_INITIAL_DELAY_MS = 60_000;
      const BACKUP_INTERVAL_MS = backupIntervalMs(process.env);
      const runBackup = async () => {
        let nextDelayMs = nextScheduledBackupDelayMs(BACKUP_INTERVAL_MS);
        try {
          if (await diskGuard.shouldSkip("db-backup")) return;
          const result = await runScheduledBackup({
            db: (storage as SqliteStorage).rawDb(),
            dbPath: dbPath(),
            logger: (m) => console.error(m),
          });
          nextDelayMs = nextScheduledBackupDelayMs(BACKUP_INTERVAL_MS, result);
        } catch (e) {
          console.error(`[backup] error: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          if (workTracker.isAccepting()) {
            managedTimers.timeout(queueBackup, nextDelayMs).unref();
          }
        }
      };
      const queueBackup = () => { void timedJob("db-backup", runBackup); };
      managedTimers.timeout(queueBackup, BACKUP_INITIAL_DELAY_MS).unref();
      console.error(
        `  backup: online snapshot every ${Math.round(BACKUP_INTERVAL_MS / 3_600_000)}h to ${backupDir(dbPath())}`,
      );
    }

    // Fact-embedding sweep (T732 / E1): re-embeds facts whose vector failed or
    // was shed (fact_embed_pending) plus unrecorded drops, a small batch every
    // 2 min under the shared embed in-flight cap, then publishes the
    // missing-share for /api/health and alerts when it exceeds 0.5%.
    {
      const FACT_EMBED_SWEEP_INTERVAL_MS = 2 * 60 * 1000;
      const FACT_EMBED_SWEEP_INITIAL_DELAY_MS = 90 * 1000;
      const runFactEmbedSweep = async () => {
        if (await diskGuard.shouldSkip("fact-embed-sweep")) return;
        try {
          const report = await runFactEmbedTick({
            tenantId: DEFAULT_TEAM_ID,
            store: storage instanceof PgStorage ? storage.facts : (storage as SqliteStorage).facts,
            stats: storage instanceof PgStorage
              ? () => computeFactEmbedStatsOnPg(storage.pgPool())
              : () => computeFactEmbedStatsOffLoop((storage as SqliteStorage).rawDb()),
            embedder,
            fire: fireAlert,
          });
          if (report.repaired > 0 || report.failed > 0) {
            console.error(repairLine("fact-embed-sweep", report.repaired, report.attempted, report.failed, report.shed));
          }
        } catch (e) {
          console.error(`[fact-embed-sweep] error: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      managedTimers.interval(() => { void timedJob("fact-embed-sweep", runFactEmbedSweep); }, FACT_EMBED_SWEEP_INTERVAL_MS).unref();
      managedTimers.timeout(() => { void timedJob("fact-embed-sweep", runFactEmbedSweep); }, FACT_EMBED_SWEEP_INITIAL_DELAY_MS).unref();
      console.error("  fact-embed-sweep: enabled, retry sweep every 2m");
    }

    // Chunk-embedding retry sweep: re-embeds session chunks whose vector failed
    // at ingest (chunk_embed_pending), a few every 2 min under the shared embed
    // in-flight cap. Chunks failing 5 times are left for `nlm doctor` to report.
    {
      const CHUNK_EMBED_SWEEP_INTERVAL_MS = 2 * 60 * 1000;
      const CHUNK_EMBED_SWEEP_INITIAL_DELAY_MS = 105 * 1000;
      const runChunkEmbedSweep = async () => {
        if (await diskGuard.shouldSkip("chunk-embed-sweep")) return;
        try {
          const report = await sweepChunkEmbeddings({ store: storage instanceof PgStorage ? storage.sessions : (storage as SqliteStorage).sessions, embedder });
          if (report.repaired > 0 || report.failed > 0) {
            console.error(repairLine("chunk-embed-sweep", report.repaired, report.attempted, report.failed, report.shed));
          }
        } catch (e) {
          console.error(`[chunk-embed-sweep] error: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      managedTimers.interval(() => { void timedJob("chunk-embed-sweep", runChunkEmbedSweep); }, CHUNK_EMBED_SWEEP_INTERVAL_MS).unref();
      managedTimers.timeout(() => { void timedJob("chunk-embed-sweep", runChunkEmbedSweep); }, CHUNK_EMBED_SWEEP_INITIAL_DELAY_MS).unref();
      console.error("  chunk-embed-sweep: enabled, retry sweep every 2m");
    }

    // Voice-embedding retry sweep (T2438 C): re-embeds writing samples whose
    // ingest embed failed or was shed, a few every 2 min under the same shared
    // embed cap. Registered only while the flag is on — with the lane off
    // nothing can insert, so there would never be anything to repair.
    if (process.env["NLM_VOICE_ENABLED"] === "1") {
      const VOICE_EMBED_SWEEP_INTERVAL_MS = 2 * 60 * 1000;
      const VOICE_EMBED_SWEEP_INITIAL_DELAY_MS = 120 * 1000;
      const runVoiceEmbedSweep = async () => {
        if (await diskGuard.shouldSkip("voice-embed-sweep")) return;
        try {
          const report = await sweepVoiceEmbeddings({
            tenantId: DEFAULT_TEAM_ID,
            store: storage.writingSamples,
            embedder,
          });
          if (report.repaired > 0 || report.failed > 0) {
            console.error(repairLine("voice-embed-sweep", report.repaired, report.attempted, report.failed, report.shed));
          }
        } catch (e) {
          console.error(`[voice-embed-sweep] error: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      managedTimers.interval(() => { void timedJob("voice-embed-sweep", runVoiceEmbedSweep); }, VOICE_EMBED_SWEEP_INTERVAL_MS).unref();
      managedTimers.timeout(() => { void timedJob("voice-embed-sweep", runVoiceEmbedSweep); }, VOICE_EMBED_SWEEP_INITIAL_DELAY_MS).unref();
      console.error("  voice-embed-sweep: enabled, retry sweep every 2m");
    }

    // Memo sweep runs independently of the transcript scheduler — it's the
    // backstop for SessionEnd hook unreliability (crashes, kill -9, IDE
    // force-close don't fire SessionEnd, so memo files would otherwise
    // accumulate forever). Always on, even when --no-scheduler.
    const memoSweep = new MemoSweepScheduler();
    memoSweep.start();
    console.error("  memo sweep: dormant cleanup every 5m (threshold 24h)");

    let scheduler: ScanScheduler | undefined;
    let scheduledAdapters: TranscriptAdapter[] = [];
    let interruptedChild = false;
    let finishStartup!: () => void;
    const startupFinished = new Promise<void>((resolve) => { finishStartup = resolve; });
    const shutdown = createShutdown({
      stopAdmission: () => { workTracker.stopAdmission(); warmupAbort.abort(); },
      cancelTimers: () => managedTimers.stop(),
      closeServer: () => new Promise<void>((resolve, reject) => {
        httpServer.close((error: NodeJS.ErrnoException | undefined) => {
          // SIGTERM can arrive before the listener finishes binding. Closing then
          // leaves no server to drain, but Node reports ERR_SERVER_NOT_RUNNING.
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        });
      }),
      stopWorkers: () => {
        loopMonitor.stop();
        scheduler?.stop();
        memoSweep.stop();
        const reprocessInterrupted = jobSupervisor.shutdown();
        const embeddingInterrupted = embedJobSupervisor.shutdown();
        interruptedChild = reprocessInterrupted || embeddingInterrupted;
      },
      drain: async () => {
        await startupFinished;
        scheduler?.stop();
        await Promise.all([
          workTracker.drain(), scheduler?.drain(),
          jobSupervisor.drain(), embedJobSupervisor.drain(),
        ]);
        if (interruptedChild) throw new Error("child job interrupted; reconcile state before handoff");
      },
      // T3363 follow-up: adapter pooled readers hold worker threads open, which
      // kept the event loop alive (and SIGABRTed a teardown) when never
      // closed. Close them here — the scheduler is already stopped and
      // drained by this point, and the DB closes right after.
      // T3363 follow-up: adapter pooled readers hold worker threads open, which
      // kept the event loop alive (and SIGABRTed a teardown) when never
      // closed. Close them here — the scheduler is already stopped and
      // drained by this point, and the DB closes right after. A rejecting
      // close must not skip the DB close (closeAdapters never throws).
      closeStorage: async () => {
        await closeAdapters(scheduledAdapters, (name, error) =>
          console.error(`[shutdown] adapter ${name} close failed: ${error instanceof Error ? error.message : String(error)}`),
        );
        await storage.close();
      },
    }, 30_000);
    const onShutdown = () => {
      void shutdown().then(() => process.exit(0), (error: unknown) => {
        console.error(`[shutdown] ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      });
    };
    process.on("SIGINT", onShutdown);
    process.on("SIGTERM", onShutdown);
    process.off("SIGINT", earlyShutdown);
    process.off("SIGTERM", earlyShutdown);
    if (earlyDeadline) clearTimeout(earlyDeadline);
    if (earlyShutdownRequested) onShutdown();

    try {
      if (opts.scheduler !== false && workTracker.isAccepting()) {
        const lessonInbox = process.env["NLM_NXTLOGS_LESSON_INBOX"];
        if (lessonInbox && storage instanceof SqliteStorage) {
          let scanningLessons = false;
          const queueLessonScan = () => {
            if (scanningLessons || !workTracker.isAccepting()) return;
            scanningLessons = true;
            void timedJob("nxtlogs-inbox", async () => {
              if (await diskGuard.shouldSkip("nxtlogs-inbox")) return;
              await scanNxtLogsInbox(lessonInbox, storage.sessions, DEFAULT_TEAM_ID);
            }).catch((error: unknown) => {
              console.error(`[nxtlogs-inbox] ${error instanceof Error ? error.message : String(error)}`);
            }).finally(() => { scanningLessons = false; });
          };
          managedTimers.interval(queueLessonScan, opts.intervalMin * 60_000).unref();
          queueLessonScan();
        }

        const adapters = await buildAdapters(sources, DEFAULT_TEAM_ID);
        scheduledAdapters = adapters;
        if (!workTracker.isAccepting()) {
          // A shutdown requested while adapter discovery was in progress.
        } else if (adapters.length === 0) {
          console.error("  scheduler: no adapters detected (set NLM_ADAPTERS to force-enable)");
        } else {
          scheduler = new ScanScheduler({
            store,
            adapters,
            classifier,
            classifyTimeoutMs: () => classifier.timeoutMs,
            embedder,
            factStore: facts ?? null,
            signalStore: signals,
            installScope: scope,
            intervalMs: opts.intervalMin * 60_000,
            exemplarStore: storage.exemplars,
            codeEmbedder: codeEmb,
            workstreams: storage.workstreams,
            classifierDescriptor: { provider: classifier.provider, model: classifier.model },
            diskGuard,
          });
          scheduler.start();
          console.error(
            `  scheduler: ${adapters.map((a) => a.name).join(", ")} every ${opts.intervalMin}m`,
          );

        }
      }
    } finally {
      finishStartup();
    }
  });

program
  .command("migrate")
  .description("Run pending migrations against the canonical SQLite")
  .action(async () => {
    // SqliteSessionStore's constructor loads sqlite-vec and runs migrations.
    // Opening + closing is the whole operation.
    const storage = SqliteStorage.create({
      dbPath: dbPath(),
      migrationsDir: MIGRATIONS_DIR,
    });
    await storage.init();
    await storage.close();
    console.error(`nlm-memory: migrations applied at ${dbPath()}`);
  });

program
  .command("recall")
  .description("One-shot recall query (for shell debugging)")
  .argument("<query>", "search query")
  .option("-e, --entity <name>", "filter by entity")
  .option("-k, --kind <kind>", "filter by marker kind (decision|open)")
  .option("-m, --mode <mode>", "recall mode: keyword, semantic, or hybrid (default: keyword)", "keyword")
  .option("-l, --limit <n>", "max results", (v) => Number.parseInt(v, 10), 10)
  .option("--property <slug>", "filter by canonical property")
  .option("-w, --workstream <idOrLabel>", "filter by workstream (id or label; merge chains resolve)")
  .option("--json", "emit the raw JSON result instead of rendered lines")
  .action(async (query, opts) => {
    const { storage, recall } = await buildStack();
    try {
      const result = await recall.search(DEFAULT_TEAM_ID, {
        query,
        mode: opts.mode,
        limit: opts.limit,
        // Investigative surface: surface superseded sessions down-ranked and
        // badged with their successor. The hooks keep strict exclusion.
        includeSuperseded: true,
        ...(opts.entity ? { entity: opts.entity } : {}),
        ...(opts.kind ? { kind: opts.kind } : {}),
        ...(opts.workstream ? { workstream: opts.workstream } : {}),
        ...(opts.property ? { property: opts.property } : {}),
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        for (const r of result.results) {
          const badge =
            r.status === "superseded" ? ` [SUPERSEDED -> ${r.supersededBy ?? "?"}]` : "";
          process.stdout.write(
            `${r.matchScore.toFixed(4)}  ${r.id}  ${r.label}${badge}\n`,
          );
        }
        if (result.results.length === 0) process.stdout.write("(no matches)\n");
      }
    } finally {
      await storage.close();
    }
  });

program
  .command("recall-workstream")
  .description("Recall a workstream's accumulated context (id or label)")
  .argument("<idOrLabel>", "workstream id or label")
  .action(async (idOrLabel) => {
    const { storage, store } = await buildStack();
    try {
      const r = await recallWorkstreamHandler(
        { recall: {} as never, store, workstreams: { store: storage.workstreams, sessions: store, facts: storage.facts, exemplars: storage.exemplars } } as never,
        DEFAULT_TEAM_ID,
        { idOrLabel },
      );
      process.stdout.write(r.content[0]!.text + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("rebind-session")
  .description("Rebind a session to a workstream (operator correction)")
  .argument("<sessionId>", "session id")
  .argument("<workstream>", "target workstream id or label")
  .action(async (sessionId, workstream) => {
    const { storage, store } = await buildStack();
    try {
      const r = await rebindSessionHandler(
        { recall: {} as never, store, workstreams: { store: storage.workstreams, sessions: store, facts: storage.facts, exemplars: storage.exemplars } } as never,
        DEFAULT_TEAM_ID,
        { sessionId, workstream },
      );
      process.stdout.write(r.content[0]!.text + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("merge-workstreams")
  .description("Merge a duplicate workstream into the one to keep")
  .argument("<from>", "duplicate workstream id or label")
  .argument("<into>", "survivor workstream id or label")
  .action(async (from, into) => {
    const { storage, store } = await buildStack();
    try {
      const r = await mergeWorkstreamsHandler(
        { recall: {} as never, store, workstreams: { store: storage.workstreams, sessions: store, facts: storage.facts, exemplars: storage.exemplars } } as never,
        DEFAULT_TEAM_ID,
        { from, into },
      );
      process.stdout.write(r.content[0]!.text + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("rename-workstream")
  .description("Rename a workstream")
  .argument("<idOrLabel>", "workstream id or current label")
  .argument("<label>", "new label")
  .action(async (idOrLabel, label) => {
    const { storage, store } = await buildStack();
    try {
      const r = await renameWorkstreamHandler(
        { recall: {} as never, store, workstreams: { store: storage.workstreams, sessions: store, facts: storage.facts, exemplars: storage.exemplars } } as never,
        DEFAULT_TEAM_ID,
        { idOrLabel, label },
      );
      process.stdout.write(r.content[0]!.text + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("retire-workstream")
  .description("Retire (mark dead) a workstream")
  .argument("<idOrLabel>", "workstream id or label")
  .action(async (idOrLabel) => {
    const { storage, store } = await buildStack();
    try {
      const r = await retireWorkstreamHandler(
        { recall: {} as never, store, workstreams: { store: storage.workstreams, sessions: store, facts: storage.facts, exemplars: storage.exemplars } } as never,
        DEFAULT_TEAM_ID,
        { idOrLabel },
      );
      process.stdout.write(r.content[0]!.text + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("merge-suggestions")
  .description("List likely-duplicate workstreams to merge")
  .option("-m, --min-score <n>", "minimum similarity score 0..1", "0.5")
  .action(async (opts) => {
    const minScore = Number(opts.minScore);
    if (!Number.isFinite(minScore)) {
      process.stderr.write(`nlm: invalid --min-score "${opts.minScore}" (expected a number 0..1)\n`);
      process.exitCode = 1;
      return;
    }
    const { storage, store } = await buildStack();
    try {
      const r = await listMergeSuggestionsHandler(
        { recall: {} as never, store, workstreams: { store: storage.workstreams, sessions: store, facts: storage.facts, exemplars: storage.exemplars } } as never,
        DEFAULT_TEAM_ID,
        { minScore },
      );
      process.stdout.write(r.content[0]!.text + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("eval")
  .description("Evaluate recall quality (--queries) or classifier extraction quality (--classifier)")
  .option("--queries <file>", "JSON file: [{ query, expectedIds }]")
  .option("--classifier", "benchmark the configured classifier lane against shipped gold fixtures")
  .option("--limit <n>", "run only the first N fixtures (classifier mode)", (v) => Number.parseInt(v, 10))
  .option("--mode <mode>", "keyword | semantic | hybrid (queries mode)", "keyword")
  .option("--json", "emit JSON instead of a table")
  .action(async (opts) => {
    if (opts.classifier) {
      const stack = await buildStack();
      try {
        const limitVal = opts.limit as number | undefined;
        await runClassifierEvalCommand({
          classify: (t) => stack.classifier.classify(t),
          provider: stack.classifier.provider,
          model: stack.classifier.model,
          fixturesDir: CLASSIFIER_FIXTURES_DIR,
          ...(limitVal !== undefined ? { limit: limitVal } : {}),
          json: Boolean(opts.json),
          stdout: (s) => { process.stdout.write(s); },
        });
      } finally {
        await stack.storage.close();
      }
      return;
    }
    if (!opts.queries) {
      process.stderr.write("error: required option '--queries <file>' not specified\n");
      process.exitCode = 1;
      return;
    }
    const { readFile } = await import("node:fs/promises");
    const queries = JSON.parse(await readFile(opts.queries, "utf8"));
    const { runEval } = await import("../core/eval/run-eval.js");
    const { storage, recall } = await buildStack();
    try {
      const report = await runEval(
        { recall: { search: (q) => recall.search(DEFAULT_TEAM_ID, q) } },
        queries,
        { mode: opts.mode, k: 5 },
      );
      if (opts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
        return;
      }
      process.stdout.write(
        `mode=${report.mode} n=${report.n} R@1=${(report.rAt1 * 100).toFixed(1)}% ` +
          `R@5=${(report.rAt5 * 100).toFixed(1)}% MRR=${report.mrr.toFixed(3)}\n`,
      );
    } finally {
      await storage.close();
    }
  });

program
  .command("recall-code")
  .description("Semantic search over code exemplars (requires NLM_CODE_EXEMPLARS_ENABLED=1)")
  .argument("<query>", "natural-language description of the task you are about to implement")
  .option("-r, --repo <path>", "filter by repository path")
  .option("-l, --lang <lang>", "filter by language (ts, py, go, ...)")
  .option("-k <n>", "max results", (v) => Number.parseInt(v, 10), 5)
  .option("--no-negatives", "exclude fail/exhausted exemplars from results")
  .option("--json", "emit the raw JSON result")
  .action(async (query, opts) => {
    if (process.env["NLM_CODE_EXEMPLARS_ENABLED"] !== "1") {
      process.stderr.write("recall-code requires NLM_CODE_EXEMPLARS_ENABLED=1\n");
      process.exit(1);
    }
    const { storage, codeEmbedder } = await buildStack();
    const { recallCode } = await import("../core/exemplars/recall-code.js");
    const { installScope: getScope } = await import("../core/signals/install-scope.js");
    try {
      const embedder = codeEmbedder;
      const result = await recallCode(
        DEFAULT_TEAM_ID,
        {
          query,
          installScope: getScope(),
          ...(opts.repo ? { repo: opts.repo } : {}),
          ...(opts.lang ? { lang: opts.lang } : {}),
          k: opts.k ?? 5,
          includeNegatives: opts.negatives !== false,
        },
        storage.exemplars,
        embedder,
        null,
      );
      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        const printHits = (label: string, hits: typeof result.positives) => {
          if (hits.length === 0) return;
          process.stdout.write(`\n── ${label} ──\n`);
          for (const h of hits) {
            process.stdout.write(`[${h.outcome}] ${h.taskContext} (${h.repo}, dist=${h.distance.toFixed(4)})\n`);
            process.stdout.write(h.code.slice(0, 400) + (h.code.length > 400 ? "\n…" : "") + "\n\n");
          }
        };
        printHits("Positives (pass / fix)", result.positives);
        printHits("Negatives (fail / exhausted) — avoid these patterns", result.negatives);
        if (result.positives.length === 0 && result.negatives.length === 0) {
          process.stdout.write("(no exemplars found)\n");
        }
      }
    } finally {
      await storage.close();
    }
  });

program
  .command("code-signal")
  .description("Emit a PATH-(b) code signal for a commit (deterministic pass/fail exemplar). Best-effort: never blocks a commit.")
  .requiredOption("--repo-path <dir>", "path to the git repo whose commit to capture")
  .requiredOption("--sha <sha>", "commit sha to extract the diff from")
  .requiredOption("--test-exit <n>", "test gate exit code (0 -> pass, non-zero -> fail)", (v) => Number.parseInt(v, 10))
  .option("--task <s>", "task description (defaults to the changed funcname/file)")
  .option("--model <s>", "model that produced the change")
  .option("--repo <logical>", "logical repo name (defaults to the repo-path basename)")
  .option("--dry-run", "print the payload and do not POST")
  .action(async (opts) => {
    const { buildCodeSignalPayload, formatCodeSignalResult } = await import("../core/signals/code-signal.js");
    const payload = buildCodeSignalPayload({
      repoPath: opts.repoPath,
      sha: opts.sha,
      testExit: opts.testExit,
      ...(opts.task ? { task: opts.task } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.repo ? { repo: opts.repo } : {}),
    });
    if (opts.dryRun) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      return;
    }
    const url = `http://localhost:${port()}/api/signal`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status !== 202) {
        process.stderr.write(`code-signal: daemon returned ${res.status} (not 202); skipping\n`);
        return;
      }
      const accepted = (await res.json()) as { id?: string };
      process.stdout.write(formatCodeSignalResult(payload.outcome, accepted.id ?? "unknown") + "\n");
    } catch {
      process.stderr.write(`code-signal: daemon unreachable at ${url}; skipping\n`);
    }
  });

program
  .command("misses")
  .description("Show sessions the agent explicitly fetched but the hook never surfaced (recall miss log)")
  .option("-d, --days <n>", "lookback window", (v) => Number.parseInt(v, 10), 7)
  .option("--json", "emit JSON instead of a human-readable table")
  .action(async (opts) => {
    const { missStats } = await import("../core/recall/miss-log.js");
    const stats = await missStats(DEFAULT_TEAM_ID, opts.days);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
      return;
    }
    if (!stats.logPresent) {
      console.error(`No miss log at ${process.env["NLM_MISS_LOG"] ?? "~/.nlm/miss-log.jsonl"}.`);
      console.error("Misses are recorded by the Stop hook when the agent explicitly fetches or cites a session NLM didn't surface.");
      return;
    }
    console.log(`Recall misses — last ${stats.days} day(s)`);
    console.log(`  Total miss events: ${stats.total}`);
    console.log(`  Distinct missed session IDs: ${stats.distinctIds}`);
    if (stats.topIds.length === 0) {
      console.log("  (no misses in this window)");
      return;
    }
    console.log("");
    console.log("  Top missed session IDs:");
    for (const row of stats.topIds) {
      console.log(`    ${row.id}  ×${row.count}  (in ${row.conversations} conv${row.conversations === 1 ? "" : "s"})`);
    }
  });

program
  .command("precision")
  .description(
    "Compute real-world recall precision: fraction of surfaced sessions that were later cited.",
  )
  .option("--days <n>", "lookback window in days", (v) => Number.parseInt(v, 10), 30)
  .option("--json", "emit JSON instead of human-readable output")
  .option("--verbose", "show per-conversation breakdown")
  .action(async (opts) => {
    const { computePrecision, computePerSourcePrecision, formatPrecisionReport } = await import(
      "../core/recall/precision.js"
    );
    const { readHookRecallLog } = await import("../core/recall/hook-recall-log.js");
    const { readQueryLog } = await import("../core/recall/query-log.js");
    const { readCitationLog } = await import("../core/recall/citation-log.js");

    const [recallEntries, queryEntries, citationEntries] = await Promise.all([
      readHookRecallLog(DEFAULT_TEAM_ID, opts.days),
      readQueryLog(DEFAULT_TEAM_ID, opts.days),
      readCitationLog(DEFAULT_TEAM_ID, opts.days),
    ]);

    const result = computePrecision(recallEntries, citationEntries);
    const { perSource, unmeasurable } = computePerSourcePrecision(
      queryEntries,
      citationEntries,
    );

    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ ...result, perSource, unmeasurableSources: unmeasurable }, null, 2)}\n`,
      );
      return;
    }

    for (const line of formatPrecisionReport(
      opts.days,
      result,
      perSource,
      unmeasurable,
      citationEntries.length === 0,
    )) {
      console.log(line);
    }

    if (opts.verbose && result.perConversation.length > 0) {
      console.log("\nPer-conversation breakdown (worst first):");
      for (const row of result.perConversation) {
        const p = (row.precision * 100).toFixed(0).padStart(3);
        console.log(`  ${p}%  surfaced=${row.surfaced}  cited=${row.cited}  ${row.conversationId}`);
      }
    }
  });

program
  .command("metrics")
  .description("Read-only retrieval-quality metrics")
  .argument("<name>", "metric name: re-derivation")
  .option("--window <days>", "lookback window in days", (v) => Number.parseInt(v, 10), 90)
  .option("--sample <n>", "emit up to n below-floor candidate pairs for hand labeling (Stage A calibration)", (v) => Number.parseInt(v, 10))
  .option("--json", "emit JSON instead of human-readable output")
  .action(async (name, opts) => {
    if (name !== "re-derivation") {
      console.error(`unknown metric '${name}' (available: re-derivation)`);
      process.exitCode = 1;
      return;
    }
    const { computeReDerivationRate, sampleReDerivationCandidates, sqliteReDerivationDeps } = await import(
      "../core/metrics/re-derivation.js"
    );
    const { storage, store } = await buildStack();
    try {
      if (typeof (store as { rawDb?: unknown }).rawDb !== "function") {
        console.error("re-derivation metric requires the SQLite backend");
        process.exitCode = 1;
        return;
      }
      const deps = sqliteReDerivationDeps(
        (store as unknown as { rawDb(): unknown }).rawDb() as never,
        DEFAULT_TEAM_ID,
      );
      if (opts.sample !== undefined) {
        if (!Number.isFinite(opts.sample) || opts.sample < 1) {
          console.error("--sample must be a positive integer");
          process.exitCode = 1;
          return;
        }
        const candidates = await sampleReDerivationCandidates(deps, opts.window, { maxSamples: opts.sample });
        if (opts.json) {
          process.stdout.write(JSON.stringify(candidates, null, 2) + "\n");
        } else {
          console.log(`${candidates.length} below-floor candidate pair(s) (jaccard 0.10-0.49); re-run with --json to label`);
        }
        return;
      }
      const report = await computeReDerivationRate(deps, opts.window);
      if (opts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
        return;
      }
      const pct = (report.sessionRate * 100).toFixed(2);
      console.log(
        `re_derivation_session_rate (last ${opts.window} day(s)): ${pct}%  ` +
          `(${report.reDerivingSessions} re-deriving session${report.reDerivingSessions === 1 ? "" : "s"} ` +
          `of ${report.decisionBearingSessions} decision-bearing, ${report.pairs.length} pairs)`,
      );
      for (const p of report.pairs) {
        console.log(
          `  ${p.a} <-> ${p.b}  jaccard=${p.jaccard}  shared=${p.sharedEntities.join(", ")}`,
        );
      }
    } finally {
      await storage.close();
    }
  });

program
  .command("stalls")
  .description("Print event-loop stalls since a timestamp with attribution (checks the 250ms target from logs)")
  .requiredOption("--since <ts>", "only stalls at/after this ISO timestamp or epoch ms")
  .option("--max-load <n>", "only stalls with recorded load below n")
  .option("--log <path>", "daemon log(s) to scan (default: every one that exists of <state root>/logs/daemon-err.log and <state root>/daemon.err)")
  .action(async (opts) => {
    const { formatStallReport, parseSinceMs, resolveStallLogs, stallsSince } = await import("./stalls.js");
    const sinceMs = parseSinceMs(opts.since);
    if (sinceMs === null) {
      console.error(`nlm stalls: cannot parse --since '${opts.since}' (ISO timestamp or epoch ms)`);
      process.exitCode = 1;
      return;
    }
    const maxLoad = opts.maxLoad === undefined ? undefined : Number(opts.maxLoad);
    if (maxLoad !== undefined && (opts.maxLoad.trim() === "" || !Number.isFinite(maxLoad) || maxLoad < 0)) {
      console.error("nlm stalls: --max-load must be a non-negative number");
      process.exitCode = 1;
      return;
    }
    const stateRoot = process.env["NLM_STATE_ROOT"] ?? join(homedir(), ".nlm");
    const resolved = resolveStallLogs(opts.log, stateRoot, existsSync);
    if ("error" in resolved) {
      console.error(`nlm stalls: ${resolved.error}`);
      process.exitCode = 1;
      return;
    }
    const parts: string[] = [];
    for (const logPath of resolved.paths) {
      try {
        parts.push(readFileSync(logPath, "utf8"));
      } catch {
        console.error(`nlm stalls: cannot read log '${logPath}'`);
        process.exitCode = 1;
        return;
      }
    }
    console.log(`logs: ${resolved.paths.join(", ")}`);
    console.log(formatStallReport(stallsSince(parts.join("\n"), sinceMs), sinceMs, maxLoad));
  });

program
  .command("supersede")
  .description("Retroactively mark a session as superseded by a newer one")
  .argument("[predecessor]", "predecessor session id (omit for interactive search)")
  .argument("[successor]", "successor session id (omit for interactive search)")
  .option("-r, --reason <text>", "optional rationale (logged to ~/.nlm/supersedence-log.jsonl)")
  .option("-y, --yes", "skip confirmation")
  .action(async (predecessorArg, successorArg, opts) => {
    await runSupersedeCommand({
      predecessor: predecessorArg,
      successor: successorArg,
      reason: opts.reason,
      yes: Boolean(opts.yes),
    });
  });

program
  .command("reconcile-facts")
  .description("Find live facts that contradict an authorities file (dry run unless --apply)")
  .requiredOption("--authorities <file>", "JSON file of authoritative values and deleted files")
  .option("--apply", "retire the findings (backs up the DB first)")
  .option("--override-guard", "allow the sweep past the share/floor guard")
  .option("-l, --limit <n>", "max facts changed per run", (v) => Number.parseInt(v, 10), 100)
  .option("--json", "emit the report as JSON")
  .action(async (opts) => {
    if (process.env["NLM_PG_URL"]) {
      console.error("nlm reconcile-facts: the Postgres backend is not supported yet");
      process.exit(1);
    }
    const storage = SqliteStorage.create({ dbPath: dbPath(), migrationsDir: MIGRATIONS_DIR });
    try {
      const db = storage.rawDb();
      const findings = findContradictions(db, loadAuthorities(opts.authorities as string));
      const limit = opts.limit as number;
      const guardOpts = { override: Boolean(opts.overrideGuard) };
      const applied = opts.apply ? await applyRetirements(db, dbPath(), findings, limit, undefined, guardOpts) : null;
      const decision = applied ? applied.decision : previewRetirements(db, findings, limit, guardOpts);
      if (opts.json) {
        process.stdout.write(
          JSON.stringify(
            {
              applied: Boolean(opts.apply),
              total: findings.length,
              findings,
              retired: applied?.retired.map((f) => f.factId) ?? [],
              backupPath: applied?.backupPath ?? null,
            },
            null,
            2,
          ) + "\n",
        );
        return;
      }
      console.log(formatReport(findings, limit));
      if (decision) console.log(formatDecision(decision));
      if (applied) {
        console.log(`retired ${applied.retired.length} fact(s); backup: ${applied.backupPath ?? "none"}`);
      } else {
        console.log("dry run: nothing written (pass --apply to retire)");
      }
    } finally {
      await storage.close();
    }
  });

program
  .command("classify-parity")
  .description("Run TS classifier against ~/.nlm/canonical.sqlite and diff vs persisted Python output")
  .option("-l, --limit <n>", "sessions to sample", (v) => Number.parseInt(v, 10), 10)
  .option("-p, --provider <name>", "deepseek | ollama", "deepseek")
  .option("-m, --model <name>", "model tag (default: deepseek-v4-flash for deepseek, qwen3.5:4b for ollama)")
  .option("-v, --verbose", "per-session diff lines on stderr")
  .action(async (opts) => {
    const provider = opts.provider === "ollama" ? "ollama" : "deepseek";
    const defaultModel = provider === "deepseek" ? "deepseek-v4-flash" : "qwen3.5:4b";
    const report = await runParity({
      limit: opts.limit,
      dbPath: dbPath(),
      ollamaUrl: ollamaUrl(),
      classifyModel: opts.model ?? defaultModel,
      provider,
      verbose: Boolean(opts.verbose),
    });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  });

program
  .command("embed-backfill")
  .description("Re-embed every session into session_embedding_chunks (chunk + max-pool)")
  .option("-l, --limit <n>", "session cap (default: all)", (v) => Number.parseInt(v, 10))
  .option("--state <path>", "resume state file (default ~/.nlm/embed_reembed.state)")
  .option("--exemplars", "instead: embed code_exemplars rows missing a vector; rebuilds the code vectors when the code embedder changed")
  .option("--facts", "instead: embed active facts missing a vector (repairs dropped ingest embeds)")
  .option("--dry-run", "report dim mismatch and what would be dropped without writing (also with --exemplars)")
  .option("-v, --verbose", "per-session progress on stderr")
  .action(async (opts) => {
    if (opts.facts) {
      const { storage, embedder } = await buildStack();
      try {
        const report = await backfillFactEmbeddings({
          tenantId: DEFAULT_TEAM_ID,
          dbPath: dbPath(),
          embedder,
          store: storage.facts,
          ...(opts.limit ? { limit: opts.limit } : {}),
          ...(opts.verbose
            ? {
                onProgress: (i: number, n: number, id: string, status: string) => {
                  process.stderr.write(`  [${i}/${n}] ${id}  ${status}\n`);
                },
              }
            : {}),
        });
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      } finally {
        await storage.close();
      }
      return;
    }
    if (opts.exemplars) {
      const { storage, codeEmbedder, lanes } = await buildStack();
      try {
        const laneOpts = {
          tenantId: DEFAULT_TEAM_ID,
          embedder: codeEmbedder,
          store: storage.exemplars,
          provider: lanes.code.provider,
          model: lanes.code.model,
          onStale: "rebuild" as const,
          ...(opts.dryRun ? { dryRun: true } : {}),
          ...(opts.limit ? { limit: opts.limit } : {}),
          ...(opts.verbose
            ? {
                onProgress: (i: number, n: number, id: string, status: string) => {
                  process.stderr.write(`  [${i}/${n}] ${id}  ${status}\n`);
                },
              }
            : {}),
        };
        const report = storage instanceof PgStorage
          ? await backfillExemplarEmbeddingsPg({ ...laneOpts, pool: storage.pgPool() })
          : await backfillExemplarEmbeddings({ ...laneOpts, dbPath: dbPath() });
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      } finally {
        await storage.close();
      }
      return;
    }
    // Settings > env, like the daemon and the --facts/--exemplars paths: a model
    // saved in the UI must not be rebuilt back to the env model by a manual run.
    const { storage: settingsStorage, embedder, lanes } = await buildStack();
    await settingsStorage.close();
    const pgUrl = process.env["NLM_PG_URL"];
    const sharedOpts = {
      embedder,
      embedderProvider: lanes.prose.provider,
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.state ? { statePath: opts.state } : {}),
      ...(opts.limit ? { limit: opts.limit } : {}),
      ...(opts.verbose
        ? {
            onProgress: (i: number, n: number, sid: string, status: string) => {
              process.stderr.write(`  [${i}/${n}] ${sid}  ${status}\n`);
            },
          }
        : {}),
    };
    const report = pgUrl
      ? await reembedCorpusPg({ pgUrl, ...sharedOpts })
      : await reembedCorpus({ dbPath: dbPath(), ...sharedOpts });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  });

/**
 * Strict parse for `requeue-chunks --limit` (T2888 pre-review): absent means
 * the core default, junk/0/`1.5` means the operator asked for something the
 * command must not guess at. A truthiness fallback here would quietly turn
 * `--limit 0` into a 50-chunk requeue.
 */
export function parseRequeueLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const n = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : 0;
  if (n < 1) throw new Error(`--limit must be a positive integer, got "${raw}"`);
  return n;
}

/**
 * Strict parse for `requeue-chunks --session` (same T2888 risk as --limit): a
 * value was supplied, so it has to name a session. Treating a blank as absent
 * would widen a run the operator meant to scope to the whole tenant.
 */
export function parseRequeueSession(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim() === "") throw new Error(`--session must name a session id, got "${raw}"`);
  return raw;
}

program
  .command("requeue-chunks")
  .description("Hand session chunks stranded at the chunk-embed attempt cap back to the daemon's retry sweep (a provider outage exhausts them; the sweep refuses them after 5 failures). Dry run unless --apply")
  .option("--apply", "requeue the capped chunks; without it this only reports")
  .option("-l, --limit <n>", `chunks to requeue this run (default ${CHUNK_REQUEUE_DEFAULT_LIMIT})`)
  .option("--session <id>", "restrict to one session id (e.g. when verifying against a copy of a backup)")
  .option("--json", "emit the report as JSON instead of lines")
  .action(async (opts) => {
    let limit: number | undefined;
    let session: string | undefined;
    try {
      limit = parseRequeueLimit(opts.limit);
      session = parseRequeueSession(opts.session);
    } catch (e) {
      console.error(`nlm requeue-chunks: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    const storage = await buildStorage(dbPath());
    let report: ChunkRequeueReport;
    try {
      report = await requeueExhaustedChunks({
        store: storage.sessions,
        tenantId: DEFAULT_TEAM_ID,
        dryRun: !opts.apply,
        ...(limit !== undefined ? { limit } : {}),
        ...(session !== undefined ? { sessionId: session } : {}),
      });
    } finally {
      await storage.close();
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return;
    }
    if (report.candidates === 0) {
      console.log(`No chunks at the ${MAX_CHUNK_EMBED_ATTEMPTS}-attempt cap for tenant ${report.tenantId}${session ? ` in session ${session}` : ""}.`);
      return;
    }
    console.log(`${report.dryRun ? "Dry run" : "Applied"}: found ${report.candidates} capped chunk(s), requeued ${report.queued} (limit ${report.limit}, tenant ${report.tenantId}).`);
    for (const c of report.chunks.slice(0, 10)) {
      console.log(`  ${c.sessionId} chunk ${c.chunkIdx}: ${c.attempts} attempts, ${c.lastError ?? "unknown error"}`);
    }
    if (report.dryRun) {
      // Scoped claim: opening the store may still create or migrate the DB file.
      console.log("→ the chunk-retry queue is untouched (dry run); re-run with --apply to hand these to the retry sweep.");
    } else {
      // Queued and repaired are different numbers on purpose: this writes no
      // vector, so the sweep's later count is the one that proves coverage.
      console.log("Repaired here: 0 — requeue writes no vector; it only reopens the attempt budget. The daemon's chunk-embed-sweep does the embedding (every 2 min, a few per tick).");
      console.log("Confirm with `nlm doctor`: its chunk-embed line clears when the vectors are back.");
    }
    if (report.candidates === report.limit) {
      console.log("The limit was reached, so more may remain — re-run, or raise --limit.");
    }
  });

program
  .command("backfill-facts")
  .description("One-shot: classify historical sessions and populate the FactStore (Phase B.5)")
  .option("-l, --limit <n>", "max sessions to process this run", (v) => Number.parseInt(v, 10))
  .option("--from <session-id>", "skip sessions with id <= this value (operator-resume)")
  .option("--state <path>", "resume state file (default ~/.nlm/backfill_facts.state)")
  .option("--dry-run", "count what would happen without writing facts")
  .option("--reprocess", "re-classify sessions that already have facts")
  .option("--no-embed", "skip per-fact embedding (faster but disables semantic recall)")
  .option("-v, --verbose", "per-session progress on stderr")
  .action(async (opts) => {
    const { storage, store, facts, embedder, classifier } = await buildStack();
    try {
      const report = await backfillFacts({
        store,
        factStore: facts,
        classifier,
        embedder: opts.embed === false ? null : embedder,
        ...(opts.state ? { statePath: opts.state } : {}),
        ...(opts.limit ? { limit: opts.limit } : {}),
        ...(opts.from ? { from: opts.from } : {}),
        dryRun: Boolean(opts.dryRun),
        reprocess: Boolean(opts.reprocess),
        ...(opts.verbose
          ? {
              onProgress: (i, n, sid, status, detail) => {
                const tail = detail ? `  ${detail}` : "";
                process.stderr.write(`  [${i}/${n}] ${sid}  ${status}${tail}\n`);
              },
            }
          : {}),
      }, DEFAULT_TEAM_ID);
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("backfill-exemplar-outcomes")
  .description("Relabel pass exemplars whose commits were later reverted as fail")
  .option("-l, --limit <n>", "exemplar cap (default: all)", (v) => Number.parseInt(v, 10))
  .option("--roots <dirs>", "colon-separated project roots (default NLM_PROJECT_ROOTS or ~/Documents/Coding Projects:~/.projects)")
  .option("--dry-run", "report what would change without writing")
  .action(async (opts) => {
    const { runBackfillExemplarOutcomes } = await import("../core/exemplars/backfill-outcomes.js");
    const { defaultProjectRoots } = await import("../core/exemplars/detect-reverts.js");
    const { storage } = await buildStack();
    try {
      const report = await runBackfillExemplarOutcomes({
        store: storage.exemplars,
        tenantId: DEFAULT_TEAM_ID,
        roots: opts.roots
          ? String(opts.roots).split(":").filter((s) => s.length > 0)
          : defaultProjectRoots(),
        ...(opts.limit ? { limit: opts.limit } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        onProgress: (m: string) => {
          process.stderr.write(`  ${m}\n`);
        },
      });
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } finally {
      await storage.close();
    }
  });

program
  .command("reclassify-oversized")
  .description("One-shot: re-classify large sessions that never ingested (hierarchical classify), recover into the corpus")
  .option("-l, --limit <n>", "max sessions to process", (v) => Number.parseInt(v, 10))
  .option("--dry-run", "count candidates without writing", false)
  .action(async (opts: { limit?: number; dryRun?: boolean }) => {
    const { reclassifyOversized } = await import("../core/ingest/reclassify-oversized.js");
    const stack = await buildStack();
    try {
      if (!(stack.storage instanceof SqliteStorage)) {
        console.error("reclassify-oversized: only supported with SQLite storage (NLM_PG_URL must not be set)");
        await stack.storage.close();
        process.exit(1);
      }
      const adapters = await buildAdapters(stack.sources, DEFAULT_TEAM_ID);
      const r = await reclassifyOversized(
        {
          db: stack.storage.rawDb(),
          store: stack.storage.sessions,
          factStore: stack.storage.facts,
          embedder: stack.embedder,
          classifier: stack.classifier,
          classifierDescriptor: { provider: stack.classifier.provider, model: stack.classifier.model },
          adapters,
        },
        DEFAULT_TEAM_ID,
        { ...(opts.limit ? { limit: opts.limit } : {}), dryRun: Boolean(opts.dryRun) },
      );
      console.log(
        `reclassify-oversized: attempted=${r.attempted} ingested=${r.ingested} ` +
        `lowConfidence=${r.skippedLowConfidence} missingFile=${r.missingFile} failed=${r.failed} ` +
        `| gained entities=${r.entities} decisions=${r.decisions} facts=${r.facts}`,
      );
    } finally {
      await stack.storage.close();
    }
  });

program
  .command("reingest")
  .description("One-shot: re-parse every source of an adapter from disk and re-ingest sessions whose body changed (including sources recorded as empty); safe to re-run")
  .requiredOption("--adapter <name>", "adapter whose sources to re-parse (e.g. codex)")
  .option("-l, --limit <n>", "max sources to visit", (v) => Number.parseInt(v, 10))
  .option("--dry-run", "count sources scanned / would change / unchanged / unreadable without writing", false)
  .action(async (opts: { adapter: string; limit?: number; dryRun?: boolean }) => {
    const { reclassifyOversized, selectAdapterSources } = await import("../core/ingest/reclassify-oversized.js");
    const stack = await buildStack();
    try {
      if (!(stack.storage instanceof SqliteStorage)) {
        console.error("reingest: only supported with SQLite storage (NLM_PG_URL must not be set)");
        await stack.storage.close();
        process.exit(1);
      }
      const adapters = await buildAdapters(stack.sources, DEFAULT_TEAM_ID);
      if (!adapters.some((a) => a.name === opts.adapter)) {
        console.error(`reingest: no enabled adapter "${opts.adapter}" (have: ${adapters.map((a) => a.name).join(", ")})`);
        await stack.storage.close();
        process.exit(1);
      }
      const r = await reclassifyOversized(
        {
          db: stack.storage.rawDb(),
          store: stack.storage.sessions,
          factStore: stack.storage.facts,
          embedder: stack.embedder,
          classifier: stack.classifier,
          classifierDescriptor: { provider: stack.classifier.provider, model: stack.classifier.model },
          adapters,
        },
        DEFAULT_TEAM_ID,
        {
          select: selectAdapterSources(opts.adapter),
          onlyChanged: true,
          classifyTimeoutMs: stack.classifier.timeoutMs,
          ...(opts.limit ? { limit: opts.limit } : {}),
          dryRun: Boolean(opts.dryRun),
        },
      );
      console.log(
        `reingest ${opts.adapter}${opts.dryRun ? " (dry run)" : ""}: scanned=${r.attempted} ` +
        (opts.dryRun ? `wouldChange=${r.wouldChange} ` : `ingested=${r.ingested} lowConfidence=${r.skippedLowConfidence} failed=${r.failed} `) +
        `unchanged=${r.unchanged} unreadable=${r.missingFile}` +
        (opts.dryRun ? "" : ` | gained entities=${r.entities} decisions=${r.decisions} facts=${r.facts}`),
      );
    } finally {
      await stack.storage.close();
    }
  });

program
  .command("reprocess")
  .description(
    "Retroactive: re-classify sessions that lack classification or were classified by a weaker lane.\n" +
    "Workstream binding (workstream_id) is NOT changed by this command.\n" +
    "Below-floor results (<0.4 confidence) update the session row but preserve its prior facts.",
  )
  .option("-l, --limit <n>", "max sessions to process this run", (v) => Number.parseInt(v, 10))
  .option("--min-confidence <f>", "also reprocess same-model sessions below this confidence", (v) => Number.parseFloat(v))
  .option("--only-null", "select only sessions with no classifier stamp yet (safe lane-switch resume: sessions already stamped by a stronger model are left untouched)")
  .option("--exclude-model <tag>", "exclude sessions stamped by this model tag (repeatable; use once per model to preserve corpus quality when switching classifier lanes)", (v: string, prev: string[]) => [...prev, v], [] as string[])
  .option("--state <path>", "resume state file (default ~/.nlm/reprocess.state)")
  .option("--dry-run", "print cohort report without writing")
  .option("-v, --verbose", "per-session progress on stderr")
  .option("--force-embed", "proceed even when the stored prose embedding lane mismatches the runtime embedder")
  .option("--override-guard", "allow the run past the sweep guard (share of sessions / floor)")
  .option("--daemon", "submit to the running daemon's job supervisor instead of running in this process (restarts on OOM/crash, reports stalls)")
  .action(async (opts: { limit?: number; minConfidence?: number; onlyNull?: boolean; excludeModel?: string[]; state?: string; dryRun?: boolean; verbose?: boolean; forceEmbed?: boolean; overrideGuard?: boolean; daemon?: boolean }) => {
    if (opts.daemon) {
      // Same daemon-call auth pattern as `nlm ui`'s bootstrap-nonce POST:
      // autoload ~/.nlm/.env so a fresh shell still has NLM_MCP_TOKEN, then
      // send it as Authorization: Bearer (absent token = local-mode
      // fallback on the daemon side, never a hard requirement).
      autoloadEnv();
      const p = port();
      const token = process.env["NLM_MCP_TOKEN"];
      const args: string[] = [];
      if (opts.limit !== undefined) args.push("--limit", String(opts.limit));
      if (opts.minConfidence !== undefined) args.push("--min-confidence", String(opts.minConfidence));
      if (opts.onlyNull) args.push("--only-null");
      for (const tag of opts.excludeModel ?? []) args.push("--exclude-model", tag);
      if (opts.state) args.push("--state", opts.state);
      if (opts.dryRun) args.push("--dry-run");
      if (opts.forceEmbed) args.push("--force-embed");
      if (opts.overrideGuard) args.push("--override-guard");
      // -v is always added by the daemon's spawn adapter (job-supervisor.ts
      // parses reprocess's [i/n] progress lines from it) — a local
      // --verbose here would only affect this short-lived CLI invocation's
      // own stdout, which prints nothing itself, so it's not forwarded.
      try {
        const res = await fetch(`http://localhost:${p}/api/jobs/reprocess`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ args }),
        });
        const body = await res.json().catch(() => ({}) as Record<string, unknown>);
        if (res.status === 202) {
          console.log(`reprocess --daemon: submitted (${JSON.stringify(body)})`);
          process.exit(0);
        }
        console.error(`reprocess --daemon: daemon returned ${res.status}: ${JSON.stringify(body)}`);
        process.exit(1);
      } catch (e) {
        console.error(`reprocess --daemon: could not reach the daemon at localhost:${p}. Is it running?`);
        console.error(`  ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
      return;
    }
    const { reprocess: runReprocess } = await import("../core/ingest/reprocess.js");
    const stack = await buildStack();
    try {
      if (!(stack.storage instanceof SqliteStorage)) {
        console.error("reprocess: only supported with SQLite storage (NLM_PG_URL must not be set)");
        await stack.storage.close();
        process.exit(1);
      }
      const embedderInfo = stack.lanes.prose;
      const report = await runReprocess(
        {
          db: stack.storage.rawDb(),
          store: stack.storage.sessions,
          factStore: stack.storage.facts,
          embedder: stack.embedder,
          classifier: stack.classifier,
          classifierDescriptor: { provider: stack.classifier.provider, model: stack.classifier.model },
          embeddingConfig: stack.storage.embeddingConfig,
          embedderDescriptor: { provider: embedderInfo.provider, model: embedderInfo.model },
        },
        DEFAULT_TEAM_ID,
        {
          ...(opts.limit ? { limit: opts.limit } : {}),
          ...(opts.minConfidence !== undefined ? { minConfidence: opts.minConfidence } : {}),
          ...(opts.onlyNull ? { onlyNull: true } : {}),
          ...(opts.excludeModel && opts.excludeModel.length > 0 ? { excludeModels: opts.excludeModel } : {}),
          ...(opts.state ? { statePath: opts.state } : {}),
          dryRun: Boolean(opts.dryRun),
          verbose: Boolean(opts.verbose),
          forceEmbed: Boolean(opts.forceEmbed),
          overrideGuard: Boolean(opts.overrideGuard),
          ...(opts.verbose
            ? {
                onProgress: (i: number, n: number, sid: string, status: string) => {
                  process.stderr.write(`  [${i}/${n}] ${sid}  ${status}\n`);
                },
              }
            : {}),
        },
      );
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } finally {
      await stack.storage.close();
    }
  });

program
  .command("backfill-derivables")
  .description(
    "Retroactive: stamp agent_persona + parent_session_id (#352 phase 2) onto sessions ingested\n" +
    "before the scheduler started stamping them at classify time. Idempotent (WHERE agent_persona IS NULL).",
  )
  .option("--dry-run", "report counts without writing")
  .option(
    "--with-transcript-scan",
    "also scan each candidate's transcript for primary_model/total_tokens/skill (slower)",
  )
  .action(async (opts: { dryRun?: boolean; withTranscriptScan?: boolean }) => {
    const { backfillDerivables } = await import("../core/ingest/backfill-derivables.js");
    const stack = await buildStack();
    try {
      if (!(stack.storage instanceof SqliteStorage)) {
        console.error("backfill-derivables: only supported with SQLite storage (NLM_PG_URL must not be set)");
        await stack.storage.close();
        process.exit(1);
      }
      const report = await backfillDerivables(stack.storage.rawDb(), {
        dryRun: Boolean(opts.dryRun),
        withTranscriptScan: Boolean(opts.withTranscriptScan),
      });
      console.log(
        `backfill-derivables${opts.dryRun ? " (dry-run)" : ""}: ` +
        `updated=${report.updated} skipped(already-stamped)=${report.skippedAlreadyStamped} ` +
        `skipped(no-op)=${report.skippedNoop} subagent-candidates=${report.subagentCandidates} ` +
        `unknown-parent=${report.unknownParent} transcript-scanned=${report.transcriptScanned} total=${report.total}`,
      );
    } finally {
      await stack.storage.close();
    }
  });

export async function runMcpStdio(
  storage: { close(): Promise<void> },
  createServer: (workTracker: WorkTracker) => ReturnType<typeof createMcpServer>,
  transport = new StdioServerTransport(),
): Promise<void> {
  const workTracker = new WorkTracker();
  let server: ReturnType<typeof createMcpServer> | undefined;
  let previousClose: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  let finish!: () => void;
  const stopped = new Promise<void>((resolve) => { finish = resolve; });
  const drain = createShutdown({
    stopAdmission: () => { process.stdin.pause(); workTracker.stopAdmission(); },
    cancelTimers: () => {},
    closeServer: async () => { await server?.close(); },
    stopWorkers: () => {},
    drain: () => workTracker.drain(),
    closeStorage: () => storage.close(),
  }, 30_000);
  const shutdown = () => closing ??= Promise.resolve().then(drain).finally(() => {
    for (const event of ["end", "close", "error"] as const) process.stdin.off(event, onStop);
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    if (server) {
      if (previousClose) server.server.onclose = previousClose;
      else delete server.server.onclose;
    }
    finish();
  });
  // Event callbacks notify the owner; its finally awaits and propagates cleanup failures.
  const onStop = () => { void shutdown().then(finish, finish); };
  for (const event of ["end", "close", "error"] as const) process.stdin.on(event, onStop);
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);
  try {
    server = createServer(workTracker);
    previousClose = server.server.onclose;
    server.server.onclose = () => {
      try { previousClose?.(); }
      finally { onStop(); }
    };
    if (process.stdin.readableEnded || process.stdin.destroyed) onStop();
    else await server.connect(transport);
    await stopped;
  } finally {
    await shutdown();
  }
}

program
  .command("mcp")
  .description("Run as an MCP stdio server (for ~/.mcp.json)")
  .action(async () => {
    const { recall, store, facts, factRecall, storage, scope, signals, codeEmbedder } = await buildStack();
    await runMcpStdio(storage, (workTracker) => createMcpServer(
      {
        workTracker,
        recall,
        store,
        factStore: facts,
        factRecall,
        exemplarStore: storage.exemplars,
        codeEmbedder,
        writingSamples: storage.writingSamples,
        installScope: scope,
        signalStore: signals,
        sessionScopeReader: store,
        workDigest: { store, topicProvider: loadTopicProvider(), workstreams: storage.workstreams, ...workDigestEnv() },
        properties: storage.properties,
        workstreams: { store: storage.workstreams, sessions: store, facts: facts, exemplars: storage.exemplars },
        learners: { store: storage.learners, workstreams: storage.workstreams, sessions: store },
        // Tier-B outcome rollup (#352 phase 2) only has a SQLite adapter today;
        // PgStorage deployments skip get_session's `outcome` field until parity lands.
        ...(storage instanceof SqliteStorage ? { outcomeDb: storage.rawDb() } : {}),
      },
      // stdio MCP transport carries no bearer token — it is local-mode only
      // by construction (program spec §3), bound to the default team.
      DEFAULT_TEAM_ID,
    ));
  });

const LAUNCH_AGENT_LABEL = "com.github.pbmagnet4.nlm-memory";
const LAUNCH_AGENT_PLIST = join(
  homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`,
);

const LINUX_SYSTEMD_UNIT_NAME = "nlm.service";
const LINUX_SYSTEMD_UNIT_PATH = join(
  homedir(), ".config", "systemd", "user", LINUX_SYSTEMD_UNIT_NAME,
);

function buildSystemdUnit(nodeExec: string, nlmJs: string): string {
  const logDir = join(homedir(), ".nlm", "logs");
  return `[Unit]
Description=NLM Memory — local AI session memory daemon
After=network.target

[Service]
Type=simple
ExecStart=${nodeExec} ${nlmJs} start
WorkingDirectory=${homedir()}
Restart=on-failure
RestartSec=10
StandardOutput=append:${logDir}/daemon-out.log
StandardError=append:${logDir}/daemon-err.log

[Install]
WantedBy=default.target
`;
}

// systemd user instance needs XDG_RUNTIME_DIR (a real user session) and
// systemctl --user to respond. Both are missing on headless servers without
// loginctl enable-linger and in many minimal containers.
function linuxSystemdUserAvailable(): boolean {
  if (process.platform !== "linux") return false;
  if (!process.env["XDG_RUNTIME_DIR"]) return false;
  return spawnSync("systemctl", ["--user", "--version"], { encoding: "utf8" }).status === 0;
}

function buildPlist(nodeExec: string, nlmJs: string): string {
  const logDir = join(homedir(), ".nlm", "logs");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeExec}</string>
    <string>${nlmJs}</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${homedir()}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>Crashed</key>
    <true/>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${logDir}/daemon-out.log</string>
  <key>StandardErrorPath</key>
  <string>${logDir}/daemon-err.log</string>
</dict>
</plist>
`;
}

program
  .command("install")
  .description("Install the auto-start daemon (LaunchAgent on macOS, systemd user unit on Linux)")
  .action(() => {
    // Harden before installing the daemon so the persisted unit owner-
    // checks succeed against locked-down ~/.nlm logs.
    hardenNlmDirPermissions();
    if (process.platform === "darwin") {
      const uid = process.getuid?.();
      if (uid === undefined) {
        console.error("nlm install: could not determine UID");
        process.exit(1);
      }
      mkdirSync(join(homedir(), ".nlm", "logs"), { recursive: true });
      writeFileSync(LAUNCH_AGENT_PLIST, buildPlist(process.execPath, __filename), "utf8");
      console.error(`nlm: wrote ${LAUNCH_AGENT_PLIST}`);
      try {
        execFileSync("launchctl", ["bootout", `gui/${uid}`, LAUNCH_AGENT_LABEL], { stdio: "ignore" });
      } catch {
        // not loaded yet — expected on first install
      }
      execFileSync("launchctl", ["bootstrap", `gui/${uid}`, LAUNCH_AGENT_PLIST]);
      console.error("nlm: daemon installed and started.");
      console.error(`  UI:       http://localhost:${port()}/ui`);
      console.error(`  To stop:  launchctl stop ${LAUNCH_AGENT_LABEL}`);
      console.error("  To remove: nlm uninstall");
      return;
    }

    if (process.platform === "linux") {
      if (!linuxSystemdUserAvailable()) {
        console.error("nlm install: systemd user instance not available.");
        console.error("  XDG_RUNTIME_DIR missing or `systemctl --user` did not respond.");
        console.error("  Common on headless servers without an active user session.");
        console.error("  Start manually with: nlm start &");
        console.error("  Or enable lingering so user units run without login:");
        console.error("    sudo loginctl enable-linger $USER");
        console.error("  Then re-run: nlm install");
        process.exit(1);
      }
      mkdirSync(dirname(LINUX_SYSTEMD_UNIT_PATH), { recursive: true });
      mkdirSync(join(homedir(), ".nlm", "logs"), { recursive: true });
      writeFileSync(LINUX_SYSTEMD_UNIT_PATH, buildSystemdUnit(process.execPath, __filename), "utf8");
      console.error(`nlm: wrote ${LINUX_SYSTEMD_UNIT_PATH}`);
      execFileSync("systemctl", ["--user", "daemon-reload"]);
      execFileSync("systemctl", ["--user", "enable", "--now", LINUX_SYSTEMD_UNIT_NAME]);
      console.error("nlm: daemon installed and started.");
      console.error(`  UI:        http://localhost:${port()}/ui`);
      console.error(`  Status:    systemctl --user status ${LINUX_SYSTEMD_UNIT_NAME}`);
      console.error(`  To stop:   systemctl --user stop ${LINUX_SYSTEMD_UNIT_NAME}`);
      console.error("  To remove: nlm uninstall");
      console.error("  Headless? Run `sudo loginctl enable-linger $USER` so the daemon survives logout.");
      return;
    }

    console.error("nlm install: only macOS and Linux (systemd) are supported.");
    console.error("  On Windows, run `nlm start` manually or via Task Scheduler.");
    process.exit(1);
  });

program
  .command("uninstall")
  .description("Remove the auto-start daemon (LaunchAgent on macOS, systemd user unit on Linux)")
  .action(() => {
    if (process.platform === "linux") {
      // Stop + disable, then remove the unit. Idempotent: ignore "not loaded"
      // errors so re-running uninstall on a half-removed state still finishes.
      try {
        execFileSync("systemctl", ["--user", "disable", "--now", LINUX_SYSTEMD_UNIT_NAME], { stdio: "pipe" });
        console.error(`nlm: stopped and disabled ${LINUX_SYSTEMD_UNIT_NAME}`);
      } catch {
        // Unit wasn't loaded — fine, proceed to file cleanup.
      }
      if (existsSync(LINUX_SYSTEMD_UNIT_PATH)) {
        rmSync(LINUX_SYSTEMD_UNIT_PATH);
        console.error(`nlm: removed ${LINUX_SYSTEMD_UNIT_PATH}`);
      }
      try {
        execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
      } catch {
        // systemd unavailable — file already removed, nothing more to do.
      }
      console.error("nlm: uninstalled. Run `nlm install` to reinstall.");
      return;
    }

    if (process.platform !== "darwin") {
      console.error("nlm uninstall: only macOS and Linux (systemd) are supported.");
      process.exit(1);
    }
    const uid = process.getuid?.();
    if (uid === undefined) {
      console.error("nlm uninstall: could not determine UID");
      process.exit(1);
    }

    let bootoutFailed = false;
    let bootoutStderr = "";
    try {
      execFileSync("launchctl", ["bootout", `gui/${uid}`, LAUNCH_AGENT_LABEL], { stdio: "pipe" });
      console.error("nlm: daemon stopped.");
    } catch (e) {
      const err = e as { stderr?: Buffer | string };
      bootoutStderr = err.stderr ? err.stderr.toString() : "";
      if (isBenignBootoutError(bootoutStderr)) {
        // Agent wasn't loaded — fine, proceed to plist cleanup.
      } else {
        bootoutFailed = true;
      }
    }

    // Source of truth: did launchd actually unload the agent? Same shape
    // of bug as #161 — silent partial success is worse than loud failure.
    if (isAgentLoaded(LAUNCH_AGENT_LABEL)) {
      console.error("nlm: uninstall FAILED — agent is still loaded after bootout.");
      if (bootoutStderr.trim()) {
        console.error(`  launchctl stderr: ${bootoutStderr.trim()}`);
      }
      console.error("  Recovery options:");
      console.error(`    1. launchctl bootout gui/${uid}/${LAUNCH_AGENT_LABEL}`);
      console.error("    2. If a stale process is holding the port, find it:");
      console.error("       ps aux | grep 'nlm.js start' | grep -v grep");
      console.error("       Then: kill <pid>  (or  kill -9 <pid>  if it ignores TERM)");
      console.error("  Plist NOT removed — re-run `nlm uninstall` after the agent is gone.");
      process.exit(1);
    }

    if (bootoutFailed) {
      // launchctl errored AND the agent isn't loaded — odd but recoverable.
      // Flag it so the user knows something off-script happened.
      console.error(`nlm: bootout reported an error but agent is unloaded: ${bootoutStderr.trim()}`);
    }

    if (existsSync(LAUNCH_AGENT_PLIST)) {
      rmSync(LAUNCH_AGENT_PLIST);
      console.error(`nlm: removed ${LAUNCH_AGENT_PLIST}`);
    }
    console.error("nlm: uninstalled. Run `nlm install` to reinstall.");
  });

program
  .command("restart")
  .description("Restart the running daemon so a freshly-installed binary actually takes effect")
  .action(() => {
    const plan = planRestart({
      platform: process.platform,
      uid: process.getuid?.(),
      agentLoaded: process.platform === "darwin" && isAgentLoaded(LAUNCH_AGENT_LABEL),
      plistExists: existsSync(LAUNCH_AGENT_PLIST),
      systemdAvailable: linuxSystemdUserAvailable(),
      unitFileExists: existsSync(LINUX_SYSTEMD_UNIT_PATH),
      label: LAUNCH_AGENT_LABEL,
      plistPath: LAUNCH_AGENT_PLIST,
      unitName: LINUX_SYSTEMD_UNIT_NAME,
    });

    executeRestartPlan(plan, {
      successMessage: "daemon restarted with new code.",
      execFileSync,
      spawn: spawn as unknown as ExecuteRestartPlanDeps["spawn"],
      execPath: process.execPath,
      filename: __filename,
      pkillPattern: DAEMON_PKILL_PATTERN,
    });
  });

program
  .command("upgrade")
  .description("Install the latest nlm-memory from npm and restart the daemon")
  .action(() => {
    if (isDevBuild(__filename)) {
      console.error("nlm upgrade: you're running a dev build - run `npm run build` to pick up changes.");
      return;
    }

    console.error("nlm: upgrading nlm-memory…");
    try {
      execFileSync("npm", ["install", "-g", "nlm-memory@latest"], { stdio: "inherit" });
    } catch {
      // npm already printed its own error to stderr via stdio: "inherit"
      process.exit(1);
    }

    rmSync(updateCheckCachePath(), { force: true });

    const plan = planRestart({
      platform: process.platform,
      uid: process.getuid?.(),
      agentLoaded: process.platform === "darwin" && isAgentLoaded(LAUNCH_AGENT_LABEL),
      plistExists: existsSync(LAUNCH_AGENT_PLIST),
      systemdAvailable: linuxSystemdUserAvailable(),
      unitFileExists: existsSync(LINUX_SYSTEMD_UNIT_PATH),
      label: LAUNCH_AGENT_LABEL,
      plistPath: LAUNCH_AGENT_PLIST,
      unitName: LINUX_SYSTEMD_UNIT_NAME,
    });

    executeRestartPlan(plan, {
      successMessage: "upgraded and restarted.",
      execFileSync,
      spawn: spawn as unknown as ExecuteRestartPlanDeps["spawn"],
      execPath: process.execPath,
      filename: __filename,
      pkillPattern: DAEMON_PKILL_PATTERN,
    });
  });

const config = program
  .command("config")
  .description("Read and write nlm-memory settings in ~/.nlm/.env");

config
  .command("ui-auth [state]")
  .description("Show or set the WebUI auth mode (on = cookie, off = no auth)")
  .action((state?: string) => {
    autoloadEnv();
    const envPath = join(homedir(), ".nlm", ".env");
    if (state === undefined) {
      const current = process.env["NLM_UI_AUTH"] === "cookie" ? "on" : "off";
      console.error(`nlm config ui-auth: currently ${current}`);
      console.error("  on  → /ui/* and /api/* require a session cookie minted by `nlm ui`");
      console.error("  off → loopback bind is the only check (default)");
      return;
    }
    const normalized = state.toLowerCase();
    let value: string | null;
    if (normalized === "on" || normalized === "cookie") {
      value = "cookie";
    } else if (normalized === "off" || normalized === "none") {
      value = null;
    } else {
      console.error(`nlm config ui-auth: unknown state "${state}". Use "on" or "off".`);
      process.exit(1);
    }
    mkdirSync(dirname(envPath), { recursive: true });
    const before = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
    const after = applyEnvAssignment(before, "NLM_UI_AUTH", value);
    writeFileSync(envPath, after, { mode: 0o600 });
    console.error(`nlm config ui-auth: set to ${value === null ? "off" : "on"} in ${envPath}`);
    console.error("  Restart the daemon to pick up the change: nlm restart");
  });

config
  .command("get <key>")
  .description("Read a configuration key from ~/.nlm/.env")
  .action((key: string) => {
    autoloadEnv();
    const value = process.env[key];
    if (value === undefined) {
      console.error(`nlm config get: ${key} is not set`);
      process.exit(1);
    }
    process.stdout.write(value);
  });

program
  .command("ui")
  .description("Open the WebUI, bootstrapping a session cookie via single-use nonce")
  .option("--print", "Print the bootstrap URL to stdout instead of opening a browser (use over SSH when the daemon host is headless or you're accessing via Tailscale)")
  .action(async (opts: { print?: boolean }) => {
    // The daemon autoloads .env at startup, but a fresh shell invoking
    // `nlm ui` won't have NLM_MCP_TOKEN exported unless the user sourced
    // it manually. Mirror the daemon's lookup so this command works from
    // any shell on the same machine.
    autoloadEnv();
    const p = port();
    const token = process.env["NLM_MCP_TOKEN"];
    let target = `http://localhost:${p}/ui/`;
    if (token) {
      // Mint a single-use nonce server-side and put THAT in the URL,
      // not the long-lived token. Browser history retains the nonce
      // but the nonce dies on first use or after ~60 seconds. Replay
      // from any leaked URL fails.
      try {
        const res = await fetch(`http://localhost:${p}/api/ui-bootstrap-nonce`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          console.error(`nlm ui: daemon rejected nonce request (HTTP ${res.status}). Is NLM_MCP_TOKEN current?`);
          process.exit(1);
        }
        const { nonce } = (await res.json()) as { nonce: string };
        target = `http://localhost:${p}/ui/auth?nonce=${encodeURIComponent(nonce)}`;
      } catch (e) {
        console.error(`nlm ui: could not reach the daemon at localhost:${p}. Is it running?`);
        console.error(`  ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
    }
    if (opts.print) {
      // stdout (not stderr) so the URL can be piped or captured cleanly.
      // The accompanying status line goes to stderr.
      if (token) {
        console.error(`nlm ui: paste this URL into your browser within ~60s (nonce expires):`);
      } else {
        console.error("nlm ui: visit this URL in your browser:");
      }
      process.stdout.write(`${target}\n`);
      return;
    }
    const opener = process.platform === "darwin"
      ? "open"
      : process.platform === "linux"
      ? "xdg-open"
      : null;
    if (opener) {
      try {
        execFileSync(opener, [target], { stdio: "ignore" });
        console.error(`nlm: opened the WebUI${token ? " (bootstrapping session cookie)" : ""}.`);
        return;
      } catch {
        // Fall through to print-only.
      }
    }
    console.error("nlm: could not auto-open a browser. Visit:");
    console.error(`  ${target}`);
  });

const HOOK_JS = resolve(__dirname, "../hook/prompt-recall-hook.js");
const SESSION_START_HOOK_JS = resolve(__dirname, "../hook/session-start-hook.js");
const SESSION_END_HOOK_JS = resolve(__dirname, "../hook/session-end-hook.js");
const STOP_HOOK_JS = resolve(__dirname, "../hook/stop-hook.js");
const PRE_COMPACT_HOOK_JS = resolve(__dirname, "../hook/pre-compact-hook.js");

interface HookSpec {
  readonly event: "UserPromptSubmit" | "SessionStart" | "SessionEnd" | "Stop" | "PreCompact";
  readonly script: string;
  readonly label: string;
}

const ALL_HOOKS: ReadonlyArray<HookSpec> = [
  { event: "UserPromptSubmit", script: HOOK_JS, label: "recall" },
  { event: "SessionStart", script: SESSION_START_HOOK_JS, label: "session-start" },
  { event: "SessionEnd", script: SESSION_END_HOOK_JS, label: "session-end" },
  { event: "Stop", script: STOP_HOOK_JS, label: "stop" },
  { event: "PreCompact", script: PRE_COMPACT_HOOK_JS, label: "pre-compact" },
];

function claudeSettingsPath(): string {
  return process.env["NLM_CLAUDE_SETTINGS"] ?? join(homedir(), ".claude", "settings.json");
}

const hook = program
  .command("hook")
  .description("Manage the Claude Code NLM hooks");

hook
  .command("install")
  .description("Add the NLM hooks (recall + session-start + session-end + stop + pre-compact) to ~/.claude/settings.json (live mode)")
  .action(() => {
    const path = claudeSettingsPath();
    const installed: HookSpec[] = [];
    for (const spec of ALL_HOOKS) {
      const command = buildHookCommand(process.execPath, spec.script, "live");
      try {
        addHook(path, command, spec.event);
        installed.push(spec);
      } catch (e) {
        for (const prior of installed) removeHook(path, prior.event);
        console.error(`nlm: ${spec.label} hook (${spec.event}) install failed — all NLM hooks reverted.`);
        console.error(`  reason: ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
    }

    console.error(`nlm: NLM hooks installed in ${path} (live mode):`);
    for (const spec of installed) {
      console.error(`  - ${spec.event} → ${spec.label}-hook`);
    }
    console.error("  Recall hooks inject prior-session context on UserPromptSubmit and log to ~/.nlm/hook-log.jsonl.");
    console.error("  Session-end hook cleans up ~/.nlm/hook-state/<session>.json on session close.");
    console.error("  To run silently for calibration (no injection): set NLM_HOOK_MODE=shadow in the command.");
    console.error("  To remove: nlm hook uninstall");
    const nvmWarning = nvmPinnedHookWarning(process.execPath, homedir());
    if (nvmWarning) console.error(`nlm: ${nvmWarning}`);
  });

hook
  .command("uninstall")
  .description("Remove all NLM hooks from ~/.claude/settings.json")
  .action(() => {
    const path = claudeSettingsPath();
    removeHook(path, "*");
    console.error(`nlm: all NLM hooks removed from ${path}.`);
  });

// Repo root resolves to <pkg>/dist/cli/nlm.js → <pkg>/. The plugin tree is
// shipped alongside dist/ so plugin/scripts/ is reachable from both local
// dev and the globally-installed package.
const REPO_ROOT = resolve(__dirname, "../..");

const connect = program
  .command("connect")
  .description("Connect nlm-memory to an AI coding runtime");

connect
  .command("codex")
  .description("Install nlm-memory as a Codex CLI plugin (marketplace + plugin add)")
  .option("--source <source>", "marketplace source (owner/repo, git URL, or local path)", "pbmagnet4/nlm-memory")
  .option("--local", "shortcut for --source <repo-root>; use during dev")
  .option("--with-hooks", "additionally write absolute paths to ~/.codex/hooks.json (Codex Desktop fallback for openai/codex#16430)")
  .option("--repair", "first strip a stale pre-rename nlm-memory-ts install (config block + plugin + marketplace), then connect")
  .option("--dry-run", "print what would happen without invoking codex")
  .option("--stdio", "use the stdio transport instead of the shared HTTP endpoint (works with the daemon stopped)")
  .action((opts) => {
    if (!opts.dryRun && !codexBinaryAvailable()) {
      console.error("nlm connect codex: `codex` binary not on PATH. Install via `npm i -g @openai/codex` or `brew install codex`.");
      process.exit(1);
    }
    const source = opts.local ? REPO_ROOT : opts.source;
    const connectOpts = {
      source,
      withHooks: Boolean(opts.withHooks),
      dryRun: Boolean(opts.dryRun),
      transport: opts.stdio ? "stdio" as const : "http" as const,
    };
    const repair = opts.repair
      ? repairCodex(connectOpts, pluginScriptsDir(REPO_ROOT))
      : null;
    const report = repair ? repair.connect : connectCodex(connectOpts, pluginScriptsDir(REPO_ROOT));

    if (repair && !repair.dryRun) {
      console.error(
        repair.staleMcpRemovedFromConfig
          ? "nlm connect codex --repair: stripped stale nlm-memory-ts MCP block from config.toml"
          : "nlm connect codex --repair: no stale nlm-memory-ts MCP block found",
      );
    }

    if (report.dryRun) {
      if (repair) console.error("  --repair: would strip any stale nlm-memory-ts block, then:");
      console.error("nlm connect codex (dry run):");
      console.error(`  codex plugin marketplace add ${report.source}`);
      console.error(`  codex plugin add ${report.pluginName}@${report.marketplaceName}`);
      console.error(`  write [mcp_servers.nlm-memory] block to ${report.mcpServerWritten}`);
      if (report.legacyHooksWritten) {
        console.error(`  write legacy fallback to ${report.legacyHooksWritten}`);
      }
      return;
    }

    if (report.marketplaceAdd && report.marketplaceAdd.status !== 0) {
      const stderr = report.marketplaceAdd.stderr.trim();
      console.error(`nlm connect codex: marketplace add failed (exit ${report.marketplaceAdd.status}).`);
      if (stderr) console.error(`  codex stderr: ${stderr}`);
      process.exit(1);
    }
    if (report.pluginAdd && report.pluginAdd.status !== 0) {
      const stderr = report.pluginAdd.stderr.trim();
      console.error(`nlm connect codex: plugin add failed (exit ${report.pluginAdd.status}).`);
      if (stderr) console.error(`  codex stderr: ${stderr}`);
      process.exit(1);
    }

    console.error(`nlm: connected to Codex via marketplace ${report.marketplaceName}, plugin ${report.pluginName}.`);
    if (report.mcpServerWritten) {
      console.error(`  Wrote [mcp_servers.nlm-memory] to ${report.mcpServerWritten}`);
    } else if (report.mcpServerAlreadyPresent) {
      console.error("  Left your existing [mcp_servers.nlm-memory] block in place (not overwriting it)");
    }
    if (report.legacyHooksWritten) {
      console.error(`  Wrote hooks.json fallback to ${report.legacyHooksWritten}`);
    }
    console.error("  Next: run `codex` interactively and approve the hook trust prompts. Then prompt — recall should fire.");
  });

connect
  .command("claude-code")
  .description("Write the nlm-memory MCP server block into ~/.mcp.json")
  .option("--with-hooks", "also install Claude Code session hooks")
  .option("--dry-run", "print what would happen without changing files")
  .option("--stdio", "use the stdio transport instead of the shared HTTP endpoint (works with the daemon stopped)")
  .action((opts) => {
    // A fresh shell has no NLM_MCP_TOKEN exported even though ~/.nlm/.env
    // holds one; the HTTP block needs it. Mirror `nlm ui`'s lookup.
    autoloadEnv();
    const transport = opts.stdio ? "stdio" as const : "http" as const;
    if (opts.dryRun) {
      console.error("nlm connect claude-code (dry run):");
      console.error(`  write [mcpServers.nlm-memory] (${transport}) to ${mcpConfigPath()}`);
      if (opts.withHooks) console.error("  install 6 Claude Code hooks");
      return;
    }
    const report = connectClaudeCode({ nlmBinPath: __filename, nodeExecPath: process.execPath, transport });
    const action = report.alreadyPresent ? "updated" : "written";
    console.error(`nlm: [mcpServers.nlm-memory] ${action} (${report.transport}) → ${report.mcpConfigPath}`);
    if (report.migratedFromStdio) {
      console.error("  migrated from stdio → shared HTTP endpoint (one daemon-backed server for every session).");
    }
    console.error("  Restart Claude Code to activate the MCP server.");
    if (opts.withHooks) {
      const path = claudeSettingsPath();
      const result = installClaudeCodeHooks({
        nodeExecPath: process.execPath,
        hooks: ALL_HOOKS,
        settingsPath: path,
        addHook,
        removeHook,
        buildHookCommand,
      });
      if (!result.ok) {
        console.error(`nlm: ${result.failedLabel ?? "hook"} install failed — all hooks reverted. Run \`nlm hook install\` manually.`);
        process.exit(1);
      }
      console.error(`nlm: ${result.count} hooks installed → ${path}`);
      const nvmWarning = nvmPinnedHookWarning(process.execPath, homedir());
      if (nvmWarning) console.error(`nlm: ${nvmWarning}`);
    }
  });

connect
  .command("hermes")
  .description("Write the nlm-memory MCP server entry into ~/.hermes/config.yaml")
  .option("--dry-run", "print what would happen without changing files")
  .option("--stdio", "use the stdio transport instead of the shared HTTP endpoint (works with the daemon stopped)")
  .action((opts) => {
    // A fresh shell has no NLM_MCP_TOKEN exported even though ~/.nlm/.env
    // holds one; the HTTP block needs it. Mirror `nlm ui`'s lookup.
    autoloadEnv();
    const transport = opts.stdio ? "stdio" as const : "http" as const;
    if (opts.dryRun) {
      console.error(`nlm connect hermes (dry run): write [mcp_servers.nlm-memory] (${transport}) to ${hermesConfigPath()}`);
      return;
    }
    const report = connectHermes({ nlmBinPath: __filename, nodeExecPath: process.execPath, dryRun: false, transport });
    const action = report.alreadyPresent ? "updated" : "written";
    console.error(`nlm: [mcp_servers.nlm-memory] ${action} (${report.transport}) → ${report.configPath}`);
    if (report.migratedFromStdio) {
      console.error("  migrated from stdio → shared HTTP endpoint (one daemon-backed server for every session).");
    }
    console.error("  Restart Hermes to activate the MCP server.");
  });

connect
  .command("hermes-agent")
  .description("Install the nlm-memory plugin into NousResearch Hermes Agent (~/.hermes/plugins/nlm-memory/)")
  .option("--dry-run", "print what would happen without changing files")
  .action((opts) => {
    const pluginSrcDir = join(REPO_ROOT, "plugin-hermes-agent");
    if (opts.dryRun) {
      console.error(`nlm connect hermes-agent (dry run): copy ${pluginSrcDir} → ${hermesAgentPluginDir()}`);
      console.error("  then: hermes plugins enable nlm-memory");
      return;
    }
    const report = connectHermesAgent({ pluginSrcDir, dryRun: false });
    const action = report.alreadyPresent ? "updated" : "installed";
    console.error(`nlm: nlm-memory plugin ${action} → ${report.destDir}`);
    if (report.enabledViaCli) {
      console.error("  Enabled via: hermes plugins enable nlm-memory");
    } else {
      console.error("  Run: hermes plugins enable nlm-memory (if hermes binary is on PATH)");
    }
    console.error("  Also run: nlm connect hermes  (to wire the MCP server)");
  });

connect
  .command("cursor")
  .description("Register Cursor as an nlm source (reads state.vscdb directly — no files installed)")
  .option("--db-path <path>", "override path to globalStorage/state.vscdb")
  .option("--with-rules", "also install workspace rules nudge at .cursor/rules/nlm-recall.mdc")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    const storage = SqliteStorage.create({ dbPath: dbPath(), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const report = await connectCursor(storage.sources, DEFAULT_TEAM_ID, {
        ...(opts.dbPath ? { dbPath: opts.dbPath as string } : {}),
        dryRun: Boolean(opts.dryRun),
      });
      if (opts.dryRun) {
        console.error(`nlm connect cursor (dry run): register source at ${report.adapterDbPath}${report.adapterExists ? "" : " (not found yet)"}`);
        if (opts.withRules) console.error("  also install workspace rules nudge at ./.cursor/rules/nlm-recall.mdc");
        return;
      }
      const suffix = report.adapterExists ? "" : " (DB not found — will activate when Cursor is installed)";
      console.error(`nlm: Cursor source ${report.action} → ${report.adapterDbPath}${suffix}`);
      if (opts.withRules) {
        const rules = installCursorRules();
        console.error(`  ${describeUpsert("Cursor", rules)}`);
        console.error("  Note: workspace-scoped. Re-run inside each project where you want the nudge.");
      }
    } finally {
      await storage.close();
    }
  });

connect
  .command("windsurf")
  .description("Register Windsurf as an nlm source (reads state.vscdb files directly — no files installed)")
  .option("--user-dir <path>", "override path to Windsurf User directory")
  .option("--with-rules", "also install global rules nudge at ~/.codeium/windsurf/memories/global_rules.md")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    const storage = SqliteStorage.create({ dbPath: dbPath(), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const report = await connectWindsurf(storage.sources, DEFAULT_TEAM_ID, {
        ...(opts.userDir ? { userDir: opts.userDir as string } : {}),
        dryRun: Boolean(opts.dryRun),
      });
      if (opts.dryRun) {
        console.error(`nlm connect windsurf (dry run): register source at ${report.userDir}${report.dirExists ? "" : " (not found yet)"}`);
        if (opts.withRules) console.error("  also install global rules nudge at ~/.codeium/windsurf/memories/global_rules.md");
        return;
      }
      const suffix = report.dirExists ? "" : " (User dir not found — will activate when Windsurf is installed)";
      console.error(`nlm: Windsurf source ${report.action} → ${report.userDir}${suffix}`);
      if (opts.withRules) {
        const rules = installWindsurfRules();
        console.error(`  ${describeUpsert("Windsurf", rules)}`);
      }
    } finally {
      await storage.close();
    }
  });

connect
  .command("opencode")
  .description("Register OpenCode as an nlm source (reads opencode.db directly) and optionally install rules nudge")
  .option("--db-path <path>", "override path to opencode.db")
  .option("--with-rules", "also install global rules nudge at ~/.config/opencode/AGENTS.md")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    const spec = {
      kind: "opencode" as const,
      name: "OpenCode",
      runtimeLabel: "opencode/1.0",
      path: (opts.dbPath as string | undefined) ?? openCodeDefaultDbPath(),
    };
    await connectLocalSourceCommand(spec, Boolean(opts.dryRun));
    if (opts.dryRun) {
      if (opts.withRules) console.error("  also install global rules nudge at ~/.config/opencode/AGENTS.md");
      return;
    }
    if (opts.withRules) {
      const rules = installOpencodeRules();
      console.error(`  ${describeUpsert("OpenCode", rules)}`);
    }
  });

connect
  .command("muse")
  .description("Register Muse as an nlm source and wire MCP + lifecycle hooks in ~/.config/muse/settings.json")
  .option("--sessions-path <path>", "override path to the Muse sessions directory")
  .option("--no-hooks", "skip SessionStart/UserPromptSubmit/Stop hooks in ~/.config/muse/settings.json")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    autoloadEnv();
    await connectLocalSourceCommand({
      kind: "muse",
      name: "Muse",
      runtimeLabel: "muse/1.0",
      path: (opts.sessionsPath as string | undefined) ?? museDefaultSessionsPath(),
    }, Boolean(opts.dryRun));
    const token = process.env["NLM_MCP_TOKEN"] ?? ensureMcpToken();
    const pluginScriptsDir = join(REPO_ROOT, "plugin", "scripts");
    const report = connectMuse({
      pluginScriptsDir,
      token,
      withHooks: Boolean(opts.hooks),
      dryRun: Boolean(opts.dryRun),
    });
    if (opts.dryRun) {
      console.error(`nlm connect muse (dry run): mcpAdded=${report.mcpAdded} hooksAdded=${report.hooksAdded} → ${report.settingsPath}`);
      return;
    }
    console.error(
      report.written
        ? `nlm: Muse connected (mcpAdded=${report.mcpAdded}, hooksAdded=${report.hooksAdded}) → ${report.settingsPath}`
        : `nlm: Muse already connected → ${report.settingsPath}`,
    );
  });

const NXT_SOURCE_NAME = "Nxt";

connect
  .command("nxt")
  .description("Register Nxt as an nlm source (reads its native chats directly — no files installed)")
  .option("--state-path <path>", "override path to the Nxt state directory")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    await connectLocalSourceCommand({
      kind: "nxt",
      name: NXT_SOURCE_NAME,
      runtimeLabel: "nxt/1.0",
      path: (opts.statePath as string | undefined) ?? defaultNxtStatePath(),
    }, Boolean(opts.dryRun));
  });

async function connectLocalSourceCommand(spec: LocalSourceSpec, dryRun: boolean): Promise<void> {
  const storage = SqliteStorage.create({ dbPath: dbPath(), migrationsDir: MIGRATIONS_DIR });
  await storage.init();
  try {
    const report = await connectLocalSource(storage.sources, DEFAULT_TEAM_ID, spec, { dryRun });
    const missing = report.exists ? "" : " (not found yet)";
    if (dryRun) {
      console.error(`nlm connect ${spec.kind} (dry run): register source at ${report.path}${missing}`);
      return;
    }
    console.error(`nlm: ${spec.name} source ${report.action} → ${report.path}${missing}`);
    console.error("  restart the daemon to start scanning it");
  } finally {
    await storage.close();
  }
}

connect
  .command("pi")
  .description("Register the nlm-memory prompt-recall extension + MCP server for pi")
  .option("--dry-run", "print what would happen without changing files")
  .option("--stdio", "use the stdio transport instead of the shared HTTP endpoint (works with the daemon stopped)")
  .action((opts) => {
    // The HTTP block needs NLM_MCP_TOKEN, which a fresh shell has not exported.
    autoloadEnv();
    const transport = opts.stdio ? "stdio" as const : "http" as const;
    const pluginDir = join(REPO_ROOT, "nlm");
    const report = connectPi({ pluginDir, dryRun: Boolean(opts.dryRun) });
    if (opts.dryRun) {
      const verb = report.alreadyPresent && report.evicted.length === 0 ? "already present in" : "append to";
      console.error(`nlm connect pi (dry run): ${verb} packages[] in ${report.settingsPath} → ${report.pluginDir}`);
      for (const e of report.evicted) console.error(`  would remove stale entry: ${e}`);
      return;
    }
    if (report.alreadyPresent && report.evicted.length === 0) {
      console.error(`nlm: pi extension already registered → ${report.pluginDir}`);
    } else {
      console.error(`nlm: pi extension registered → ${report.settingsPath}`);
      console.error(`  Packages entry: ${report.pluginDir}`);
      for (const e of report.evicted) console.error(`  removed stale entry: ${e}`);
    }
    // Two different files: the extension supplies the hook, mcp.json supplies
    // the callable tools. pi core has no MCP concept; pi-mcp-adapter reads it.
    const mcp = connectPiMcp({
      transport,
      nlmBinPath: __filename,
      nodeExecPath: process.execPath,
      dryRun: Boolean(opts.dryRun),
    });
    const mcpVerb = opts.dryRun ? "would write" : (mcp.alreadyPresent ? "updated" : "written");
    console.error(`nlm: [mcpServers.nlm-memory] ${mcpVerb} (${mcp.transport}) → ${mcp.mcpConfigPath}`);
    if (mcp.migratedFromStdio) {
      console.error("  migrated from stdio → shared HTTP endpoint (one daemon-backed server for every session).");
    }
    console.error("  Restart pi to activate the prompt-recall hook.");
    console.error("  Set NLM_HOOK_MODE=live in ~/.nlm/.env to flip from shadow → live.");
  });

const disconnect = program
  .command("disconnect")
  .description("Disconnect nlm-memory from an AI coding runtime");

disconnect
  .command("codex")
  .description("Remove the nlm-memory plugin + marketplace from Codex")
  .option("--with-hooks", "also strip our entries from ~/.codex/hooks.json")
  .option("--dry-run", "print what would happen without invoking codex")
  .option("--stdio", "use the stdio transport instead of the shared HTTP endpoint (works with the daemon stopped)")
  .action((opts) => {
    if (!opts.dryRun && !codexBinaryAvailable()) {
      console.error("nlm disconnect codex: `codex` binary not on PATH.");
      process.exit(1);
    }
    const report = disconnectCodex({
      withHooks: Boolean(opts.withHooks),
      dryRun: Boolean(opts.dryRun),
    });

    if (report.dryRun) {
      console.error("nlm disconnect codex (dry run):");
      console.error(`  codex plugin remove ${report.pluginName}@${report.marketplaceName}`);
      console.error(`  codex plugin marketplace remove ${report.marketplaceName}`);
      console.error("  strip [mcp_servers.nlm-memory] block from ~/.codex/config.toml");
      if (opts.withHooks) console.error("  strip our entries from ~/.codex/hooks.json");
      return;
    }

    // Best-effort removal — non-zero exits from codex are reported but
    // don't abort, because partial cleanup (plugin removed, marketplace
    // already gone) is the common case for repeat invocations.
    const pluginStderr = (report.pluginRemove?.stderr ?? "").trim();
    const marketStderr = (report.marketplaceRemove?.stderr ?? "").trim();
    if (report.pluginRemove?.status !== 0 && pluginStderr) {
      console.error(`  plugin remove: ${pluginStderr}`);
    }
    if (report.marketplaceRemove?.status !== 0 && marketStderr) {
      console.error(`  marketplace remove: ${marketStderr}`);
    }
    console.error("nlm: disconnected from Codex.");
    console.error(report.mcpServerRemoved
      ? "  Stripped [mcp_servers.nlm-memory] block from ~/.codex/config.toml"
      : "  No [mcp_servers.nlm-memory] block to remove from ~/.codex/config.toml");
    if (opts.withHooks) {
      console.error(report.legacyHooksRemoved
        ? "  Stripped our entries from ~/.codex/hooks.json"
        : "  No legacy hooks to remove from ~/.codex/hooks.json");
    }
  });

disconnect
  .command("claude-code")
  .description("Remove the nlm-memory MCP server block from ~/.mcp.json")
  .option("--dry-run", "print what would happen without changing files")
  .action((opts) => {
    const report = disconnectClaudeCode({ dryRun: Boolean(opts.dryRun) });
    if (opts.dryRun) {
      console.error(`nlm disconnect claude-code (dry run): strip [mcpServers.nlm-memory] from ${report.mcpConfigPath}`);
      return;
    }
    console.error(report.removed
      ? `nlm: removed [mcpServers.nlm-memory] from ${report.mcpConfigPath}`
      : `nlm: no [mcpServers.nlm-memory] entry found in ${report.mcpConfigPath}`);
  });

disconnect
  .command("hermes")
  .description("Remove the nlm-memory MCP server entry from ~/.hermes/config.yaml")
  .option("--dry-run", "print what would happen without changing files")
  .action((opts) => {
    const report = disconnectHermes({ dryRun: Boolean(opts.dryRun) });
    if (opts.dryRun) {
      console.error(`nlm disconnect hermes (dry run): strip [mcp_servers.nlm-memory] from ${report.configPath}`);
      return;
    }
    console.error(report.removed
      ? `nlm: removed [mcp_servers.nlm-memory] from ${report.configPath}`
      : `nlm: no [mcp_servers.nlm-memory] entry found in ${report.configPath}`);
  });

disconnect
  .command("hermes-agent")
  .description("Remove the nlm-memory plugin from ~/.hermes/plugins/nlm-memory/")
  .option("--dry-run", "print what would happen without changing files")
  .action((opts) => {
    const report = disconnectHermesAgent({ dryRun: Boolean(opts.dryRun) });
    if (opts.dryRun) {
      console.error(`nlm disconnect hermes-agent (dry run): remove ${hermesAgentPluginDir()}`);
      return;
    }
    console.error(report.removed
      ? `nlm: removed plugin directory ${report.destDir}`
      : `nlm: no plugin directory found at ${report.destDir}`);
  });

disconnect
  .command("cursor")
  .description("Disable the Cursor source in the nlm registry (leaves Cursor untouched)")
  .option("--with-rules", "also remove workspace rules nudge at .cursor/rules/nlm-recall.mdc")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    const storage = SqliteStorage.create({ dbPath: dbPath(), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const report = await disconnectCursor(storage.sources, DEFAULT_TEAM_ID, { dryRun: Boolean(opts.dryRun) });
      if (opts.dryRun) {
        console.error("nlm disconnect cursor (dry run): disable Cursor source in registry");
        if (opts.withRules) console.error("  also remove ./.cursor/rules/nlm-recall.mdc");
        return;
      }
      console.error(report.action === "disabled"
        ? "nlm: Cursor source disabled"
        : "nlm: no Cursor source found in registry");
      if (opts.withRules) {
        const rules = uninstallCursorRules();
        console.error(`  ${describeRemove("Cursor", rules)}`);
      }
    } finally {
      await storage.close();
    }
  });

disconnect
  .command("windsurf")
  .description("Disable the Windsurf source in the nlm registry (leaves Windsurf untouched)")
  .option("--with-rules", "also remove global rules nudge at ~/.codeium/windsurf/memories/global_rules.md")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    const storage = SqliteStorage.create({ dbPath: dbPath(), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const report = await disconnectWindsurf(storage.sources, DEFAULT_TEAM_ID, { dryRun: Boolean(opts.dryRun) });
      if (opts.dryRun) {
        console.error("nlm disconnect windsurf (dry run): disable Windsurf source in registry");
        if (opts.withRules) console.error("  also strip rules nudge from ~/.codeium/windsurf/memories/global_rules.md");
        return;
      }
      console.error(report.action === "disabled"
        ? "nlm: Windsurf source disabled"
        : "nlm: no Windsurf source found in registry");
      if (opts.withRules) {
        const rules = uninstallWindsurfRules();
        console.error(`  ${describeRemove("Windsurf", rules)}`);
      }
    } finally {
      await storage.close();
    }
  });

disconnect
  .command("opencode")
  .description("Strip the rules nudge from ~/.config/opencode/AGENTS.md (leaves OpenCode source registered)")
  .option("--with-rules", "remove rules nudge (default behavior — flag is for symmetry with connect)")
  .option("--dry-run", "print what would happen without changing files")
  .action((opts) => {
    if (opts.dryRun) {
      console.error("nlm disconnect opencode (dry run): strip rules nudge from ~/.config/opencode/AGENTS.md");
      return;
    }
    const rules = uninstallOpencodeRules();
    console.error(`nlm: ${describeRemove("OpenCode", rules)}`);
  });

disconnect
  .command("nxt")
  .description("Stop reading Nxt chats (memories already saved are kept)")
  .option("--dry-run", "print what would happen without changing files")
  .action(async (opts) => {
    const storage = SqliteStorage.create({ dbPath: dbPath(), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    try {
      const existing = await storage.sources.getByName(DEFAULT_TEAM_ID, NXT_SOURCE_NAME);
      if (!existing?.enabled) {
        console.error("nlm: Nxt is not connected.");
        return;
      }
      if (opts.dryRun) {
        console.error("nlm disconnect nxt (dry run): disable the Nxt source in registry");
        return;
      }
      await storage.sources.update(DEFAULT_TEAM_ID, existing.id, { enabled: false });
      console.error("nlm: Nxt source disabled.");
      console.error("  restart the daemon to stop scanning it");
    } finally {
      await storage.close();
    }
  });

disconnect
  .command("pi")
  .description("Remove the nlm-memory pi extension from ~/.pi/agent/settings.json")
  .option("--dry-run", "print what would happen without changing files")
  .action((opts) => {
    const report = disconnectPi({ dryRun: Boolean(opts.dryRun) });
    if (opts.dryRun) {
      console.error(`nlm disconnect pi (dry run): strip nlm (and legacy plugin-pi) from packages[] in ${piSettingsPath()}`);
      return;
    }
    console.error(report.removed
      ? `nlm: pi extension removed → ${report.settingsPath}`
      : `nlm: no nlm pi extension found in ${report.settingsPath}`);
  });

disconnect
  .command("muse")
  .description("Remove nlm-memory MCP server and hooks from ~/.config/muse/settings.json")
  .option("--dry-run", "print what would happen without changing files")
  .action((opts) => {
    const report = disconnectMuse({ dryRun: Boolean(opts.dryRun) });
    if (opts.dryRun) {
      console.error(`nlm disconnect muse (dry run): remove nlm-memory from ${museSettingsPath()}`);
      return;
    }
    console.error(report.written
      ? `nlm: Muse disconnected (mcpRemoved=${report.mcpRemoved}, hooksRemoved=${report.hooksRemoved}) → ${report.settingsPath}`
      : `nlm: no nlm-memory entries found in ${report.settingsPath}`);
  });

program
  .command("setup")
  .description("Interactive first-run setup: detect runtimes, wire MCP + hooks, start daemon")
  .action(async () => {
    await runSetup({
      nlmBinPath: __filename,
      nodeExecPath: process.execPath,
      migrationsDir: MIGRATIONS_DIR,
      repoRoot: REPO_ROOT,
      dbPath: dbPath(),
      launchAgentLabel: LAUNCH_AGENT_LABEL,
      launchAgentPlist: LAUNCH_AGENT_PLIST,
      buildPlist,
      linuxSystemdUnitName: LINUX_SYSTEMD_UNIT_NAME,
      linuxSystemdUnitPath: LINUX_SYSTEMD_UNIT_PATH,
      buildSystemdUnit,
      linuxSystemdUserAvailable,
      claudeSettingsPath: claudeSettingsPath(),
      allHooks: ALL_HOOKS,
      addHook,
      removeHook,
      buildHookCommand,
    });
  });

program
  .command("improve")
  .description("Report known failure modes + recommended actions from captured signals")
  .option("--days <n>", "trailing window in days (default 14)", (v) => Number.parseInt(v, 10), 14)
  .action(async (opts) => {
    const storage = await buildStorage(dbPath());
    const scope = installScope();
    const sinceTs = new Date(Date.now() - opts.days * 86_400_000).toISOString();
    const rows = await storage.signals.listForAggregation(DEFAULT_TEAM_ID, { installScope: scope, sinceTs });
    const { aggregateFailureModes } = await import("../core/signals/aggregate.js");
    const { recommendActions } = await import("../core/signals/recommend.js");
    const modes = aggregateFailureModes(rows);
    if (modes.length === 0) {
      console.error(`nlm improve: no failure modes above threshold in the last ${opts.days}d (${rows.length} signals).`);
      await storage.close();
      return;
    }
    console.error(`Failure modes (last ${opts.days}d, ${rows.length} signals):`);
    for (const m of modes) {
      console.error(`  ${m.model} ${m.repo} ${m.kind}/${m.step ?? "-"}: ${Math.round(m.failRate * 100)}% of ${m.total}`);
    }
    console.error("\nRecommendations:");
    for (const r of recommendActions(modes)) console.error(`  [${r.kind}] ${r.text}`);
    await storage.close();
  });

program
  .command("digest")
  .description("Compose a daily-activity digest from the running daemon (optionally post to Telegram)")
  .option("-p, --port <n>", "daemon port", (v) => {
    const n = Number.parseInt(v, 10);
    if (!Number.isFinite(n) || n < 1 || n > 65_535) throw new InvalidArgumentError("expected a port from 1 to 65535");
    return n;
  })
  .option("--telegram", "post to Telegram instead of printing to stdout (requires TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)")
  .action(async (opts) => {
    autoloadEnv();
    try {
      const result = await runDigest({
        port: (opts.port as number | undefined) ?? port(),
        telegram: opts.telegram === true,
      });
      if (!result.daemonReachable) {
        process.exit(1);
      }
    } catch (e) {
      console.error("nlm digest:", e instanceof Error ? e.message : e);
      process.exit(1);
    }
  });

program
  .command("work-digest")
  .description("Print the operator's agent-assisted work recap for a day")
  .option("-d, --date <date>", "day to summarize, YYYY-MM-DD (default: today)")
  .action(async (opts) => {
    const date = resolveDigestDate(opts.date as string | undefined);
    const { storage, store } = await buildStack();
    try {
      const digest = await buildWorkDigest(
        { store, topicProvider: loadTopicProvider(), workstreams: storage.workstreams, ...workDigestEnv() },
        DEFAULT_TEAM_ID,
        date,
      );
      console.log(composeWorkDigest(digest));
    } finally {
      await storage.close();
    }
  });

async function gatherInstallProbe(): Promise<InstallProbe> {
  autoloadEnv();

  let reachable = false;
  let version: string | null = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1_500);
    const res = await fetch(`http://localhost:${port()}/api/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const body = (await res.json()) as { version?: string };
      reachable = true;
      version = typeof body.version === "string" ? body.version : null;
    }
  } catch {
    // unreachable — reported as a FAIL by the evaluator
  }

  const mcpPath = mcpConfigPath();
  const claudeMcp = hasNlmMcpServer([mcpPath, claudeUserConfigPath(), ...projectMcpPaths()]);

  const codexPath = codexConfigPath();
  let codexPresent = false;
  let codexMcp = false;
  let codexStale = false;
  if (existsSync(codexPath)) {
    codexPresent = true;
    const txt = readFileSync(codexPath, "utf8");
    // Recognize the MCP table whether it's our managed (sentineled) block or a
    // hand-authored bare one — both wire the server.
    codexMcp = txt.split("\n").some((l) => l.trim() === "[mcp_servers.nlm-memory]");
    // Match the marketplace suffix, not the bare name: a [projects."…/nlm-memory-ts"]
    // trust entry is Codex's registry (not nlm's), so it must not trip this check.
    codexStale = txt.includes("@nlm-memory-ts");
  }
  // Codex plugins contribute MCP servers to the effective configuration
  // without writing a table into config.toml. Prefer Codex's own resolved
  // view so `nlm verify` does not report a healthy plugin install as unwired.
  if (!codexMcp && codexBinaryAvailable()) {
    codexPresent = true;
    codexMcp = codexHasEffectiveMcpServer("nlm-memory");
  }

  const envPath = join(homedir(), ".nlm", ".env");
  return {
    daemon: { reachable, version, expectedVersion: pkg.version },
    env: {
      path: envPath,
      exists: existsSync(envPath),
      hasMcpToken: Boolean(process.env["NLM_MCP_TOKEN"]),
    },
    claudeCode: { configPath: mcpPath, mcpConfigured: claudeMcp },
    codex: {
      configPath: codexPath,
      configPresent: codexPresent,
      mcpConfigured: codexMcp,
      staleNlmMemoryTs: codexStale,
    },
  };
}

program
  .command("doctor")
  .description("Check database integrity invariants and install/runtime health, optionally repair safe violations")
  .option("--fix", "repair mechanically safe violations: delete self-loop edges (I1), restore orphaned superseded/replaced sessions to closed (I2), delete ghost fact embeddings (I7), delete map-less chunk vectors (I7b-1), collapse unattributed conflicting facts under the newest (I5a), re-evaluate facts whose superseding fact no longer exists (I5b); without --fix the I5a collapses are listed, not applied")
  .option("--override-guard", "allow the ghost-embedding repair past the sweep guard")
  .option("--prune-stale-all", "allow the stale adapter_state prune past the 50%-per-source cap")
  .action(async (opts) => {
    const storage = await buildStorage(dbPath());
    // Enabled registry roots for the stale prune: a state row is only
    // prunable when its source root exists and is readable. The registry
    // read stays outside the diagnostics try/finally, so fall back to an
    // empty source list (everything root-guarded as orphan) rather than
    // aborting the whole command when the sources table is unreadable.
    let staleSources: StalePruneSource[] = [];
    let staleSourcesAvailable = true;
    try {
      staleSources = stalePruneSources(await storage.sources.list(DEFAULT_TEAM_ID));
    } catch (e) {
      staleSourcesAvailable = false;
      console.log(`WARN stale prune skipped: sources unavailable, not pruned (registry unreadable: ${e instanceof Error ? e.message : String(e)})`);
    }
    const pruneStaleAll = Boolean(opts.pruneStaleAll);
    let violations;
    let fixReport;
    let stuckChunks: StuckChunk[];
    try {
      if (opts.fix) {
        if (storage instanceof PgStorage) {
          fixReport = await applyFixOnPg(storage.pgPool(), { overrideGuard: Boolean(opts.overrideGuard), staleSources, staleSourcesAvailable, pruneStaleAll });
        } else {
          fixReport = applyFixOnSqlite((storage as SqliteStorage).rawDb(), { overrideGuard: Boolean(opts.overrideGuard), staleSources, staleSourcesAvailable, pruneStaleAll });
        }
        for (const line of fixReportLines(fixReport)) console.log(line);
      } else {
        const plan = storage instanceof PgStorage ? await planConflictRepairsOnPg(storage.pgPool()) : planConflictRepairsOnSqlite((storage as SqliteStorage).rawDb());
        for (const r of plan) console.log(conflictRepairLine("would fix I5a (--fix): supersede", r));
        const dangling = storage instanceof PgStorage ? await planDanglingRepairsOnPg(storage.pgPool()) : planDanglingRepairsOnSqlite((storage as SqliteStorage).rawDb());
        for (const r of dangling) console.log(danglingRepairLine("would fix I5b (--fix):", r));
        const stale = storage instanceof PgStorage
          ? await planStaleAdapterStatePruneOnPg(storage.pgPool(), { sources: staleSources, sourcesAvailable: staleSourcesAvailable, pruneStaleAll })
          : planStaleAdapterStatePrune((storage as SqliteStorage).rawDb(), { sources: staleSources, sourcesAvailable: staleSourcesAvailable, pruneStaleAll });
        if (stale.prunable.length > 0) {
          console.log(`would prune ${stale.prunable.length} stale adapter_state row(s) (--fix): source whose file and directory are both gone`);
          for (const r of stale.prunable.slice(0, 5)) console.log(`  ${r.adapterName} ${r.sourcePath}`);
        }
        for (const s of stale.skipped) console.log(`would skip stale prune: ${s.detail}`);
      }
      if (storage instanceof PgStorage) {
        violations = await runChecksOnPg(storage.pgPool());
      } else {
        violations = runChecksOnSqlite((storage as SqliteStorage).rawDb());
      }
      stuckChunks = storage instanceof PgStorage
        ? await stuckChunksOnPg(storage.pgPool())
        : stuckChunksOnSqlite((storage as SqliteStorage).rawDb());
    } finally {
      await storage.close();
    }

    const ALL_CHECKS = ["I1", "I2", "I3", "I4", "I5a", "I5b", "I6", "I7", ...(storage instanceof PgStorage ? [] : ["I8"])];
    const byId = new Map(violations.map((v) => [v.id, v]));
    let anyFail = false;
    console.log("Database integrity:");
    for (const id of ALL_CHECKS) {
      const v = byId.get(id);
      if (v) {
        anyFail = true;
        const samples = v.sampleIds.length > 0 ? `  samples: ${v.sampleIds.slice(0, 5).join(", ")}` : "";
        console.log(`FAIL ${id}  count=${v.count}  ${v.description}${samples ? "\n" + samples : ""}`);
      } else {
        console.log(`PASS ${id}`);
      }
    }
    if (stuckChunks.length > 0) {
      anyFail = true;
      console.log(`FAIL chunk-embed  ${stuckChunks.length} chunk(s) failed ${MAX_CHUNK_EMBED_ATTEMPTS} embed attempts and are no longer retried`);
      for (const c of stuckChunks.slice(0, 10)) {
        console.log(`  ${c.sessionId} chunk ${c.chunkIdx}: ${c.lastError ?? "unknown error"}`);
      }
      console.log("  → fix: nlm requeue-chunks --apply (hands them back to the retry sweep; dry run without --apply)");
    }
    // I5a-mv is informational: multi-valued predicate groups legitimately exempt
    // from I5a. Not a violation; printed separately so the count is visible.
    const i5aMv = byId.get("I5a-mv");
    if (i5aMv) {
      console.log(`INFO I5a-mv  count=${i5aMv.count}  ${i5aMv.description}`);
    }

    console.log("\nInstall & runtime health:");
    if (printHealthChecks(evaluateInstallHealth(await gatherInstallProbe()))) anyFail = true;

    if (anyFail) process.exit(1);
  });

function printHealthChecks(checks: ReadonlyArray<HealthCheck>): boolean {
  let anyFail = false;
  for (const c of checks) {
    if (c.status === "fail") anyFail = true;
    const label = c.status === "ok" ? "PASS" : c.status === "warn" ? "WARN" : "FAIL";
    const fix = c.fix ? `\n  → fix: ${c.fix}` : "";
    console.log(`${label} ${c.id}  ${c.detail}${fix}`);
  }
  return anyFail;
}

async function dbIntegrityCheck(): Promise<HealthCheck> {
  const storage = await buildStorage(dbPath());
  try {
    const all =
      storage instanceof PgStorage
        ? await runChecksOnPg(storage.pgPool())
        : runChecksOnSqlite((storage as SqliteStorage).rawDb());
    // I5a-mv is informational (exempted multi-valued groups), not a true violation.
    const violations = all.filter((v) => v.id !== "I5a-mv");
    if (violations.length === 0) return { id: "db-integrity", status: "ok", detail: "all invariants hold" };
    return {
      id: "db-integrity",
      status: "fail",
      detail: `violations: ${violations.map((v) => v.id).join(", ")}`,
      fix: "nlm doctor --fix",
    };
  } finally {
    await storage.close();
  }
}

async function recallSmokeCheck(): Promise<HealthCheck> {
  let reachable = false;
  let status: number | null = null;
  let wellFormed = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3_000);
    const res = await fetch(`http://localhost:${port()}/api/recall?q=verify&limit=1`, { signal: ctrl.signal });
    clearTimeout(timer);
    reachable = true;
    status = res.status;
    const body = (await res.json().catch(() => null)) as { results?: unknown } | null;
    wellFormed = Boolean(body && Array.isArray(body.results));
  } catch {
    // unreachable — evaluateRecallSmoke reports the fail
  }
  return evaluateRecallSmoke(reachable, status, wellFormed);
}

program
  .command("verify")
  .description("Release-gate: verify the install is wired and recall works end-to-end. Exit 1 on any failure.")
  .action(async () => {
    const provider = (process.env["NLM_CLASSIFIER"] ?? "ollama").toLowerCase();
    const classifierModel =
      process.env["NLM_CLASSIFIER_MODEL"] ?? (provider === "ollama" ? "qwen3.5:4b" : "deepseek-v4-flash");
    const classifierPresent = provider === "ollama" ? ollamaModelPresent(classifierModel) : true;

    const checks: HealthCheck[] = [
      ...evaluateInstallHealth(await gatherInstallProbe()),
      evaluateModelHealth(embeddingModelPresent(), classifierModel, classifierPresent),
      await dbIntegrityCheck(),
      await recallSmokeCheck(),
    ];

    const anyFail = printHealthChecks(checks);
    const warns = checks.filter((c) => c.status === "warn").length;
    console.log(anyFail ? "\nVERIFY: FAIL" : warns > 0 ? `\nVERIFY: PASS (${warns} warning(s))` : "\nVERIFY: PASS");
    if (anyFail) process.exit(1);
  });

program
  .command("health")
  .description("Print corpus monitoring snapshot from the running daemon (null before first 24h run)")
  .action(async () => {
    type CorpusField = { state: string; dbBytes: number; sessions: number; entities: number; lastComputedAt: string };
    let corpus: CorpusField | null = null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1_500);
      const res = await fetch(`http://localhost:${port()}/api/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const body = (await res.json()) as { corpus?: CorpusField | null };
        corpus = body.corpus ?? null;
      }
    } catch {
      // daemon not reachable
    }
    if (corpus) {
      console.log(`corpus.state:          ${corpus.state}`);
      console.log(`corpus.dbBytes:        ${corpus.dbBytes}`);
      console.log(`corpus.sessions:       ${corpus.sessions}`);
      console.log(`corpus.entities:       ${corpus.entities}`);
      console.log(`corpus.lastComputedAt: ${corpus.lastComputedAt}`);
    } else {
      console.log("corpus: (not yet available; daemon runs the first check ~60s after start)");
    }
  });

const backupCommand = program
  .command("backup")
  .description("Write a dated snapshot to ~/.nlm/backups/ and enforce retention (nightly + pre-deploy copies)")
  .option("--retention <days>", "keep snapshots from the last N days", "3")
  .action(async (opts) => {
    const retention = Number.parseInt(opts.retention, 10);
    if (!Number.isFinite(retention) || retention < 1) {
      console.error("nlm backup: --retention must be a positive integer");
      process.exit(1);
    }
    const today = new Date().toISOString().slice(0, 10);
    const storage = await buildStorage(dbPath());
    try {
      if (storage instanceof PgStorage) {
        console.error("nlm backup: only the SQLite backend is supported (Postgres: use pg_dump)");
        process.exit(1);
      }
      const result = runRollingBackup((storage as SqliteStorage).rawDb(), dbPath(), today, retention);
      console.log(`Wrote ${result.written} (${(result.bytes / 1_048_576).toFixed(1)} MiB)`);
      if (result.pruned.length > 0) console.log(`Pruned ${result.pruned.length} snapshot(s) older than ${retention}d`);
      // T3201: the backup job enforces the pre-deploy policy itself —
      // expired bak-* groups go, the newest always stays, and anything but
      // a verified ok:true integrity record refuses everything. Retention
      // is best-effort here: a failure logs WARN and the written snapshot
      // still stands. Then the weekly off-disk copy when
      // NLM_BACKUP_WEEKLY_DIR is configured.
      const preKeepDays = predeployKeepDays(process.env);
      try {
        const pre = await runPredeployRetention(dirname(dbPath()), { keepDays: preKeepDays });
        if (pre.pruned.length > 0) console.log(`Pruned ${pre.pruned.length} pre-deploy ${pre.pruned.length === 1 ? "copy" : "copies"} older than ${preKeepDays}d (newest kept)`);
        if (pre.refused) console.log(pre.refused);
      } catch (e) {
        console.error(`nlm backup: WARN pre-deploy retention skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
      const weeklyDir = offdiskDir(process.env);
      if (weeklyDir !== null) {
        try {
          const weekly = await runWeeklyOffdiskCopy({
            backupsDir: backupDir(dbPath()),
            targetDir: weeklyDir,
            dataDir: dirname(dbPath()),
            keep: weeklyKeep(process.env),
          });
          if (weekly.copied) console.log(`Weekly off-disk copy: ${weekly.copied} → ${weeklyDir}`);
          else console.log(`Weekly off-disk copy skipped: ${weekly.skipped}`);
          if (weekly.pruned.length > 0) {
            console.log(`Pruned ${weekly.pruned.length} off-disk ${weekly.pruned.length === 1 ? "copy" : "copies"} (keeping newest ${weeklyKeep(process.env)})`);
          }
          if (weekly.refused) console.log(weekly.refused);
        } catch (e) {
          console.error(`nlm backup: WARN weekly off-disk copy skipped: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      await storage.close();
    }
  });

// T1772: the restore drill. Proves a snapshot can still serve reads without
// touching the live DB — copy to a temp dir, open read-only, integrity_check
// plus three representative queries. Non-zero exit on failure so cron/CI can
// gate on it. See core/storage/restore-drill.ts.
backupCommand
  .command("restore-drill")
  .description("Verify a backup restores and serves reads (never touches the live DB)")
  .option("--backup <file>", "snapshot file to drill (default: newest in the backups dir)")
  .action((opts: { backup?: string }) => {
    const file = opts.backup
      ? resolve(String(opts.backup))
      : pickNewestBackup(backupDir(dbPath()));
    if (!file || !existsSync(file)) {
      console.error(`nlm backup restore-drill: no backup ${opts.backup ? `at ${opts.backup}` : `in ${backupDir(dbPath())}`}. Run \`nlm backup\` first.`);
      process.exit(1);
    }
    const report = runRestoreDrill({ backupFile: file });
    console.log(`restore-drill: ${file}`);
    for (const check of report.checks) {
      console.log(`  ${check.ok ? "PASS" : "FAIL"}  ${check.name} — ${check.detail}`);
    }
    console.log(`restore-drill: ${report.ok ? "PASS" : "FAIL"}`);
    if (!report.ok) process.exit(1);
  });

program
  .command("restore")
  .description("Stage a dated backup for restore on next daemon start (does not overwrite the live DB in place)")
  .option("--from <date>", "backup date to restore (YYYY-MM-DD)")
  .option("--list", "list available backup dates")
  .action((opts) => {
    if (opts.list || !opts.from) {
      const dates = listBackupDates(dbPath());
      if (dates.length === 0) {
        console.log("No backups found. Run `nlm backup` (or wait for the daily job).");
        return;
      }
      console.log("Available backups:");
      for (const d of dates) console.log(`  ${d}`);
      if (!opts.from) console.log("\nRestore one with: nlm restore --from <date>");
      return;
    }

    const backup = resolveBackup(dbPath(), opts.from);
    if (!backup) {
      console.error(`nlm restore: no backup for ${opts.from}. Run \`nlm restore --list\` to see options.`);
      process.exit(1);
    }

    // Copy (not move) the snapshot to a scratch candidate so the backup is
    // preserved; stageRestore renames the candidate into the pending slot.
    const candidate = `${dbPath()}.restore-candidate`;
    copyFileSync(backup, candidate);
    const validation = stageRestore(dbPath(), candidate);
    if (!validation.ok) {
      console.error(`nlm restore: ${opts.from} is not a usable backup: ${validation.error}`);
      process.exit(1);
    }
    console.log(`Staged ${opts.from} (${validation.sessions} sessions, schema v${validation.schemaVersion}).`);
    console.log("Run `nlm restart` to apply — the current DB is archived aside, not deleted.");
  });

program
  .command("init")
  .description("Print (or write) the agent recall contract snippet")
  .requiredOption("--agent <name>", "agent variant: claude-code or generic")
  .option("--write <path>", "append the contract to this file instead of printing to stdout")
  .option("--force", "when --write: replace the existing block instead of refusing")
  .action((opts) => {
    runInitCommand({
      agent: opts.agent as string,
      write: opts.write as string | undefined,
      force: Boolean(opts.force),
      stdout: (s) => { process.stdout.write(s); },
      stderr: (s) => { process.stderr.write(s); },
    });
  });

const entitiesCmd = program.command("entities").description("Entity table operations");

entitiesCmd
  .command("dedup")
  .description(
    "Suggest (or apply) conservative entity merge pairs. Default: dry run.",
  )
  .option("--apply-safe", "execute safe-class merges via the merge primitive", false)
  .option("--interactive", "step through likely-class pairs with y/n on stdin", false)
  .option("--override-guard", "allow --apply-safe past the sweep guard")
  .action(async (opts: { applySafe?: boolean; interactive?: boolean; overrideGuard?: boolean }) => {
    const storage = await buildStorage(dbPath());

    type EntityQueryRow = { canonical: string; session_count: number; status: string };
    let rows: EntityQueryRow[];
    try {
      if (storage instanceof SqliteStorage) {
        rows = storage
          .rawDb()
          .prepare<[], EntityQueryRow>(
            "SELECT canonical, session_count, status FROM entities ORDER BY canonical",
          )
          .all();
      } else {
        const res = await (storage as PgStorage)
          .pgPool()
          .query<EntityQueryRow>(
            "SELECT canonical, session_count, status FROM entities ORDER BY canonical",
          );
        rows = res.rows;
      }
    } catch (err) {
      await storage.close();
      console.error("nlm entities dedup: failed to enumerate entities:", err);
      process.exit(1);
    }

    const inputs = rows.map((r) => ({
      canonical: r.canonical,
      sessionCount: r.session_count,
      status: r.status,
    }));
    const suggestions = suggestMerges(inputs);

    const safe = suggestions.filter((s) => s.cls === "safe");
    const likely = suggestions.filter((s) => s.cls === "likely");

    let merged = 0;
    let failed = 0;
    let skipped = 0;

    const liveEntities = rows.filter((r) => r.status !== "retired").length;
    const dedupGuard = guardSweep({
      sweep: "entities-dedup",
      actor: "cli:entities dedup",
      targetTotal: liveEntities,
      touching: safe.length,
      dryRun: !opts.applySafe,
      override: Boolean(opts.overrideGuard),
    });
    if (opts.applySafe && dedupGuard.mode === "refused") {
      console.error(`nlm entities dedup: refused by sweep guard: ${dedupGuard.reason}`);
      await storage.close();
      process.exit(1);
    }

    if (!opts.applySafe && !opts.interactive) {
      console.log(`safe (${safe.length}):`);
      for (const s of safe) console.log(`  ${s.source}  ->  ${s.target}`);
      console.log(`likely (${likely.length}):`);
      for (const s of likely) console.log(`  ${s.source}  ->  ${s.target}`);
      console.log(`\ntotal: safe=${safe.length} likely=${likely.length} (dry run)`);
      console.log(`${formatDecision(dedupGuard)} for --apply-safe`);
      await storage.close();
      return;
    }

    if (opts.applySafe) {
      for (const s of safe) {
        try {
          await storage.entities.merge(DEFAULT_TEAM_ID, s.source, s.target);
          console.log(`merged: ${s.source} -> ${s.target}`);
          merged++;
        } catch (err) {
          console.error(`failed: ${s.source} -> ${s.target}: ${err}`);
          failed++;
        }
      }
    } else {
      for (const s of safe) {
        console.log(`safe (skipped): ${s.source}  ->  ${s.target}`);
        skipped++;
      }
    }

    if (opts.interactive && likely.length > 0) {
      const { createInterface } = await import("node:readline");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const ask = (prompt: string): Promise<string> =>
        new Promise((resolve) => rl.question(prompt, resolve));

      for (const s of likely) {
        const answer = await ask(`merge ${s.source} -> ${s.target}? [y/N] `);
        if (answer.trim().toLowerCase() === "y") {
          try {
            await storage.entities.merge(DEFAULT_TEAM_ID, s.source, s.target);
            console.log(`merged: ${s.source} -> ${s.target}`);
            merged++;
          } catch (err) {
            console.error(`failed: ${s.source} -> ${s.target}: ${err}`);
            failed++;
          }
        } else {
          skipped++;
        }
      }
      rl.close();
    } else {
      skipped += likely.length;
    }

    await storage.close();

    const remaining = suggestions.length - merged - failed;
    console.log(`\nsummary: merged=${merged} failed=${failed} suggested-remaining=${remaining}`);
    if (failed > 0) process.exit(1);
  });

const scopeCmd = program
  .command("scope")
  .description("Scope management commands");

scopeCmd
  .command("backfill")
  .description(
    "Derive and stamp scope on legacy sessions/facts/exemplars/signals/workstreams from stored transcript evidence",
  )
  .option("--apply", "write changes (default: dry run, no writes)")
  .option("--db <path>", "SQLite DB file to backfill (default: canonical NLM DB)")
  .option("--json", "emit machine-readable JSON summary instead of human-readable output")
  .action(async (opts) => {
    const targetPath = (opts.db as string | undefined) ?? dbPath();
    const storage = SqliteStorage.create({ dbPath: targetPath, migrationsDir: MIGRATIONS_DIR });
    const aliasMap = loadAliasMap();
    try {
      const result = await runScopeBackfill({
        db: storage.rawDb(),
        apply: Boolean(opts.apply),
        aliasMap,
      });
      if (opts.json) {
        const out = {
          dryRun: result.dryRun,
          sessions: { total: result.sessions.total, byScope: result.sessions.byScope },
          facts: { total: result.facts.total, byScope: result.facts.byScope },
          exemplars: { total: result.exemplars.total, byScope: result.exemplars.byScope },
          signals: { total: result.signals.total, byScope: result.signals.byScope },
          workstreams: { total: result.workstreams.total, byScope: result.workstreams.byScope },
          skipped: result.skipped,
        };
        process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      } else {
        formatBackfillResult(result, (s) => process.stdout.write(s));
      }
    } finally {
      await storage.close();
    }
  });

scopeCmd
  .command("coverage")
  .description("Report per-table and recall-weighted scope coverage fractions")
  .option("--db <path>", "SQLite DB file (default: canonical NLM DB)")
  .option("--query-log <path>", "query log path for recall-weighted coverage")
  .option(
    "--window <n>",
    "last N log entries for recall-weighted coverage (default 200)",
    (v) => Number.parseInt(v, 10),
    200,
  )
  .option("--json", "emit machine-readable JSON instead of human-readable output")
  .action(async (opts) => {
    const targetPath = (opts.db as string | undefined) ?? dbPath();
    const result = await runScopeCoverage({
      dbPath: targetPath,
      ...(opts.queryLog ? { queryLogPath: opts.queryLog as string } : {}),
      window: opts.window as number,
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else {
      formatCoverageResult(result, (s) => process.stdout.write(s));
    }
  });

// Voice lane (T2438, NLM_VOICE_ENABLED=1). `voice-signal` is the producer an
// agent or a publish step calls with the text it just shipped; `voice backfill`
// imports a folder of already-published files. Both talk to the daemon over
// loopback rather than the store, so tenancy, install scope and the prose
// embedder stay the daemon's alone.
program
  .command("voice-signal")
  .description("Store one piece of the person's own writing as a voice sample")
  .requiredOption("--voice <v>", "voice this writing is an example of")
  .requiredOption("--channel <c>", "channel it was written for (linkedin, email-professional, …)")
  .option("--text <s>", "the text itself (prefer --text-file)")
  .option("--text-file <path>", "read the text from this file instead")
  .option("--url <url>", "where it was published (provenance, never embedded)")
  .option("--outcome <o>", "published | approved | rejected | pending_review", "published")
  .option("--draft-id <id>", "draft this text came from")
  .option("--dry-run", "print the payload and do not POST")
  .action(async (opts) => {
    const { buildVoiceSignalPayload, formatVoiceSignalResult, parseVoiceOutcome } = await import("../core/voice/voice-signal.js");
    if (opts.textFile !== undefined && opts.text !== undefined) {
      process.stderr.write("voice-signal: pass --text or --text-file, not both\n");
      process.exit(1);
      return;
    }
    const source = (opts.textFile ?? opts.text) as string | undefined;
    if (source === undefined) {
      process.stderr.write("voice-signal: pass --text or --text-file\n");
      process.exit(1);
      return;
    }
    const outcome = parseVoiceOutcome(opts.outcome as string);
    if (outcome === undefined) {
      process.stderr.write("voice-signal: --outcome must be published, approved, rejected or pending_review\n");
      process.exit(1);
      return;
    }
    let text: string;
    try {
      text = opts.textFile !== undefined ? readFileSync(source, "utf8") : source;
    } catch (e) {
      process.stderr.write(`voice-signal: cannot read ${source}: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
      return;
    }
    const payload = buildVoiceSignalPayload({
      voice: opts.voice as string,
      channel: opts.channel as string,
      text,
      outcome,
      ...(opts.url ? { url: opts.url as string } : {}),
      ...(opts.draftId ? { draftId: opts.draftId as string } : {}),
    });
    if (opts.dryRun) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      return;
    }
    const url = `http://127.0.0.1:${port()}/api/voice/sample`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status !== 201 && res.status !== 200) {
        // A daemon that answers is up: its own reason is the useful half of the
        // line, and 404 usually means the voice flag is off on this install.
        // Anything on the other end of that port could answer, so the reason
        // stays one bounded line rather than a body.
        const reason = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
        process.stderr.write(`voice-signal: daemon returned ${res.status} ${reason}; skipping\n`);
        return;
      }
      const accepted = (await res.json()) as { id?: string; skipped?: boolean };
      process.stdout.write(formatVoiceSignalResult({ id: accepted.id ?? "unknown", skipped: accepted.skipped === true }) + "\n");
    } catch {
      process.stderr.write(`voice-signal: daemon not listening on 127.0.0.1:${port()}; skipping\n`);
    }
  });

const voiceCmd = program
  .command("voice")
  .description("Voice memory corpus commands");

voiceCmd
  .command("backfill <format> <path>")
  .description("Import published writing into the voice corpus through the daemon. Prints counts only — never the text.")
  .requiredOption("--voice <v>", "voice these files are examples of")
  .option("--channel <c>", "channel for every row (required for markdown-dir)")
  .option("--dry-run", "read and count only: no POST, nothing stored")
  .action(async (format: string, path: string, opts) => {
    const { formatVoiceBackfillCounts, runVoiceBackfill } = await import("../core/voice/backfill.js");
    const url = `http://127.0.0.1:${port()}/api/voice/sample`;
    let unreachable = 0;
    try {
      const counts = await runVoiceBackfill({
        format,
        path,
        voice: opts.voice as string,
        ...(opts.channel ? { channel: opts.channel as string } : {}),
        dryRun: Boolean(opts.dryRun),
        // A refused row and a daemon that never answered are both rejections:
        // the import has to finish and report, not die at row one. The one
        // thing `rejected` cannot say on its own is *why*, so the rows that
        // never reached a socket get their own line — counts and a reason,
        // still nothing of the text.
        post: async (payload) => {
          try {
            const res = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            });
            return { status: res.status };
          } catch {
            unreachable += 1;
            return { status: 0 };
          }
        },
      });
      process.stdout.write(formatVoiceBackfillCounts(counts) + "\n");
      if (unreachable > 0) {
        process.stderr.write(`voice backfill: ${unreachable} row(s) never reached the daemon at ${url}\n`);
      }
    } catch (e) {
      process.stderr.write(`voice backfill: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    }
  });

// `voice retire` deletes by source_ref through the daemon, in batches of 500
// (core/voice/retire.ts). Unlike the producers above, an unreachable or
// refusing daemon here is a hard error, not a shrug: this is a deliberate
// operator action, so it says one line and exits 1.
voiceCmd
  .command("retire")
  .description("Delete voice samples by source_ref through the daemon. Prints counts only — never the text.")
  .option("--ref <ref...>", "source_ref to retire; several may follow the flag or repeat it")
  .option("--refs-file <path>", "file of source_refs, one per line")
  .option("--dry-run", "count the refs read and post nothing")
  .action(async (opts) => {
    const { formatVoiceRetireCounts, readVoiceRefsFile, runVoiceRetire } = await import("../core/voice/retire.js");
    const fromArgs = ((opts.ref ?? []) as string[]).map((ref) => ref.trim()).filter((ref) => ref !== "");
    if (fromArgs.length > 0 && opts.refsFile !== undefined) {
      process.stderr.write("voice retire: pass --ref or --refs-file, not both\n");
      process.exit(1);
      return;
    }
    let refs: string[];
    if (opts.refsFile !== undefined) {
      try {
        refs = readVoiceRefsFile(opts.refsFile as string);
      } catch (e) {
        process.stderr.write(`voice retire: cannot read ${opts.refsFile}: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exit(1);
        return;
      }
    } else {
      refs = fromArgs;
    }
    if (refs.length === 0) {
      process.stderr.write("voice retire: no refs given (--ref <ref>... or --refs-file <path>)\n");
      process.exit(1);
      return;
    }
    const url = `http://127.0.0.1:${port()}/api/voice/retire`;
    try {
      const counts = await runVoiceRetire({
        refs,
        dryRun: Boolean(opts.dryRun),
        post: async (batch) => {
          try {
            const res = await fetch(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ refs: batch }),
            });
            if (res.status !== 200) {
              // One bounded line, as in voice-signal: the daemon's reason, no body.
              const reason = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 200);
              return { status: res.status, reason };
            }
            const accepted = (await res.json()) as { retired?: number };
            return { status: 200, retired: typeof accepted.retired === "number" ? accepted.retired : 0 };
          } catch {
            return { status: 0, reason: `daemon not listening on 127.0.0.1:${port()}` };
          }
        },
      });
      process.stdout.write(formatVoiceRetireCounts(counts) + "\n");
    } catch (e) {
      process.stderr.write(`voice retire: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    }
  });

// Entrypoint guard: only parse argv when this file IS the executed script.
// realpathSync resolves the npm bin symlink so the global `nlm` shim still
// matches; without the guard, importing any helper from this module inside
// vitest ran the CLI against the test runner's argv and exited the worker.
const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(realpathSync(entryPath)).href) {
  registerPropertyCommands(program, async () => { autoloadEnv(); return buildStorage(dbPath()); }, DEFAULT_TEAM_ID);

  program.parseAsync().catch((e) => {
    console.error("nlm: fatal", e);
    process.exit(1);
  });
}
