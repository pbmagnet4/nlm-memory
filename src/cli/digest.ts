/**
 * `nlm digest` — compose a daily-activity digest from the running daemon and
 * either print it to stdout (default) or POST it to Telegram.
 *
 * Talks to the daemon over HTTP so it works regardless of where the daemon is
 * actually running. If the daemon is unreachable, the Telegram path posts a
 * "daemon unreachable" alert instead of failing silently — the cron user is
 * specifically watching for this telemetry, so silence is worse than noise.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  composeDigest,
  type DigestPrecision,
  type RecallStats,
  type RecentEntry,
} from "@core/digest/compose.js";
import type { JobSnapshot } from "@core/jobs/job-supervisor.js";
import { computePrecision } from "@core/recall/precision.js";
import { readHookRecallLog } from "@core/recall/hook-recall-log.js";
import { readCitationLog } from "@core/recall/citation-log.js";
import { checkHookLiveness, type SessionRow, type HookLogEntry } from "@core/digest/hook-liveness.js";
import { checkHookInjection } from "@core/digest/hook-injection.js";
import { checkHookVersionParity } from "@core/digest/hook-version-parity.js";
import { NLM_VERSION } from "@shared/version.js";
import { promptRecallEnabled } from "@core/hook/prompt-recall-enabled.js";
import { hookAuthHeaders } from "../hook/hook-auth.js";
import { computeOutcomeCoverage, type OutcomeCoverage } from "@core/outcome/coverage.js";
import { loadOutcomeCoverageInput } from "@core/storage/sqlite-outcome-store.js";
import { DEFAULT_TEAM_ID } from "@core/tenancy/default-team.js";

/** Sessions ended in the last N days count toward the Tier-B coverage block. */
const OUTCOME_COVERAGE_WINDOW_DAYS = 30;

function defaultDbPath(): string {
  return process.env["NLM_DB_PATH"] ?? join(homedir(), ".nlm", "canonical.sqlite");
}

/**
 * Best-effort, read-only: opens its own SQLite connection directly rather
 * than round-tripping the daemon (same pattern as the hook-log/citation-log
 * reads below). A failure here must not break the rest of the digest.
 */
async function loadOutcomeCoverage(): Promise<OutcomeCoverage | null> {
  const dbPath = defaultDbPath();
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const sinceIso = new Date(
      Date.now() - OUTCOME_COVERAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    const input = await loadOutcomeCoverageInput(db, DEFAULT_TEAM_ID, { sinceIso });
    return await computeOutcomeCoverage(DEFAULT_TEAM_ID, input);
  } finally {
    db.close();
  }
}

export interface DigestOptions {
  readonly port: number;
  readonly telegram: boolean;
  readonly timeoutMs?: number;
}

export interface DigestResult {
  readonly text: string;
  readonly delivered: "stdout" | "telegram" | "telegram-alert";
  readonly daemonReachable: boolean;
}

/**
 * Whether the operator digest expects ambient per-prompt injection.
 * Delegates to the hook's own reading so the digest, the SLO route and the
 * hook never disagree about the flag. Exported as the test seam for that
 * agreement (T3360 round 3).
 */
export function isAmbientRecallEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return promptRecallEnabled(env);
}

export async function runDigest(opts: DigestOptions): Promise<DigestResult> {
  const base = `http://localhost:${opts.port}`;
  const timeoutMs = opts.timeoutMs ?? 8000;

  let stats: RecallStats | null = null;
  let recent: ReadonlyArray<RecentEntry> = [];
  let sessions: ReadonlyArray<SessionRow> = [];
  let daemonError: string | null = null;

  try {
    const [statsRes, recentRes, datasetRes] = await Promise.all([
      fetchJson(`${base}/api/recall/stats`, timeoutMs),
      // The composer strips probe traffic AFTER this fetch, so the limit has to
      // cover a full day of RAW entries, probes included. At limit=200 a host
      // emitting ~800 probes/day filled the whole window with probes: the 200
      // most recent rows spanned 7h, every one a probe, and the digest reported
      // "0 queries yesterday (none)" on a day with 27 real pull queries
      // (observed 2026-08-13). Sized for a noisy day, not a quiet one.
      fetchJson(`${base}/api/recall/recent?limit=5000`, timeoutMs),
      fetchJson(`${base}/api/dataset`, timeoutMs * 2),
    ]);
    stats = statsRes as RecallStats;
    recent = ((recentRes as { entries?: ReadonlyArray<RecentEntry> }).entries) ?? [];
    sessions = ((datasetRes as { sessions?: ReadonlyArray<SessionRow> }).sessions) ?? [];
  } catch (e) {
    daemonError = e instanceof Error ? e.message : String(e);
  }

  if (daemonError !== null || stats === null) {
    const text =
      `NLM digest — ${todayStr()}\n\n` +
      `Daemon unreachable at ${base}\n${daemonError ?? "no stats returned"}`;
    if (opts.telegram) {
      await postTelegram(text);
      return { text, delivered: "telegram-alert", daemonReachable: false };
    }
    process.stdout.write(`${text}\n`);
    return { text, delivered: "stdout", daemonReachable: false };
  }

  const hookLogPath = process.env["NLM_HOOK_LOG"] ?? join(homedir(), ".nlm", "hook-log.jsonl");
  const hookLogExists = existsSync(hookLogPath);
  const hookLog: HookLogEntry[] = hookLogExists ? readHookLog(hookLogPath) : [];
  const livenessAlert = checkHookLiveness({
    sessions,
    hookLog,
    hookLogPath,
    hookLogExists,
  });
  // Same reading as the hook itself (promptRecallEnabled): unset/empty means
  // the ambient lane is off; any set value other than "off" means on.
  const ambientRecallEnabled = isAmbientRecallEnabled();
  const injectionResult = checkHookInjection(hookLog, undefined, ambientRecallEnabled);
  // Liveness proves hooks fired; parity proves the CURRENT hooks fired. The
  // second is what catches an install still pointing at a stale dist/.
  const versionAlert = checkHookVersionParity(hookLog, NLM_VERSION);
  const hookAlert =
    [livenessAlert, injectionResult.message, versionAlert].filter(Boolean).join("\n") || null;

  // True cited-precision over the 7-day window (the honest "was recall useful"
  // metric). Best-effort: a log-read failure must not break the digest.
  let precision: DigestPrecision | null = null;
  try {
    const [recallEntries, citationEntries] = await Promise.all([
      readHookRecallLog(DEFAULT_TEAM_ID, 7),
      readCitationLog(DEFAULT_TEAM_ID, 7),
    ]);
    const result = computePrecision(recallEntries, citationEntries);
    precision = {
      precisionAtK: result.precisionAtK,
      conversationCount: result.conversationCount,
    };
  } catch {
    precision = null;
  }

  let outcomeCoverage: OutcomeCoverage | null = null;
  try {
    outcomeCoverage = await loadOutcomeCoverage();
  } catch {
    outcomeCoverage = null;
  }

  // Best-effort: a health-fetch failure must not break the rest of the
  // digest — it just falls back to the same "no active job" line an idle
  // supervisor would report.
  let job: JobSnapshot | null = null;
  try {
    const healthRes = await fetchJson(`${base}/api/health`, timeoutMs);
    job = (healthRes as { job?: JobSnapshot | null }).job ?? null;
  } catch {
    job = null;
  }

  const text = composeDigest({
    stats,
    recent,
    port: opts.port,
    hookAlert,
    precision,
    outcomeCoverage,
    job,
  });

  if (opts.telegram) {
    await postTelegram(text);
    return { text, delivered: "telegram", daemonReachable: true };
  }
  process.stdout.write(`${text}\n`);
  return { text, delivered: "stdout", daemonReachable: true };
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: hookAuthHeaders({ "user-agent": "nlm-digest/1.0" }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`${url} → ${res.status} ${res.statusText}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function readHookLog(path: string): HookLogEntry[] {
  const out: HookLogEntry[] = [];
  const raw = readFileSync(path, "utf8");
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as HookLogEntry);
    } catch {
      // Corrupt line — skip silently. The digest is best-effort observability,
      // not a parser test.
    }
  }
  return out;
}

async function postTelegram(text: string): Promise<void> {
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  const chatId = process.env["TELEGRAM_CHAT_ID"];
  if (!token || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set for --telegram");
  }
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const body = new URLSearchParams({
    chat_id: chatId,
    text,
    disable_web_page_preview: "true",
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "nlm-digest/1.0",
      },
      body,
      signal: controller.signal,
    });
    const payload = (await res.json()) as { ok?: boolean; description?: string };
    if (!payload.ok) {
      throw new Error(`telegram api error: ${payload.description ?? "unknown"}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function todayStr(): string {
  const d = new Date();
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]!;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${weekday} ${y}-${m}-${day}`;
}
