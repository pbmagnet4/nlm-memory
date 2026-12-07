/**
 * T3201: retention for pre-deploy `canonical.sqlite.bak-<yyyymmdd>-<label>`
 * copies plus the weekly off-disk copy target.
 *
 * The pre-deploy copies are written by the deploy script (outside this
 * repo), one full DB copy per release rehearsal — ~2 GB each, 41 of them
 * piled up in Nov 2026. The backup job enforces the policy itself:
 * a group (base file + its `-shm`/`-wal` sidecars) becomes eligible once
 * its date-in-name is more than `NLM_PREDEPLOY_KEEP_DAYS` (default 7) old;
 * the newest group is always kept, so at least one restorable copy
 * survives; and when the last verification failed
 * (`backup-integrity.json` ok:false) nothing is deleted — shrinking the
 * recovery window on top of a failed check is how a bad week becomes data
 * loss. Every deletion is logged by name.
 *
 * The weekly off-disk copy guards against whole-disk loss, which same-disk
 * snapshots cannot. `NLM_BACKUP_WEEKLY_DIR` points at the off-disk target
 * (Promise RAID / NAS mount); no target is configured in the repo — when it
 * is unset no copy is attempted. At most one copy per 7 days: the newest
 * verified snapshot is copied only when the target holds nothing fresher.
 */

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { pickNewestBackup } from "./restore-drill.js";

export const PREDEPLOY_KEEP_DAYS_DEFAULT = 7;
export const WEEKLY_COPY_INTERVAL_MS = 7 * 86_400_000;

const DAY_MS = 86_400_000;

const SIDECAR_RE = /-(shm|wal)$/;
const PREDEPLOY_RE = /^canonical\.sqlite\.bak-(\d{8})-(.+)$/;
const SNAPSHOT_RE = /^canonical-.*\.sqlite$/;

function stampToMs(stamp: string): number {
  return Date.UTC(
    Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)),
  );
}

/** Strip a `-shm`/`-wal` sidecar suffix to the group base name. */
function groupBase(filename: string): string {
  return filename.replace(SIDECAR_RE, "");
}

export interface PredeployGroup {
  readonly base: string;
  readonly files: string[];
  readonly stampMs: number;
}

/** Group pre-deploy filenames by base file; non-predeploy names are ignored. */
export function groupPredeployBackups(filenames: ReadonlyArray<string>): PredeployGroup[] {
  const groups = new Map<string, { files: string[]; stampMs: number }>();
  for (const f of filenames) {
    const m = PREDEPLOY_RE.exec(groupBase(f));
    if (!m) continue;
    // Key on the full base so two labels sharing a date stay separate
    // groups; the stamp orders them.
    const base = groupBase(f);
    const existing = groups.get(base);
    if (existing) {
      existing.files.push(f);
    } else {
      groups.set(base, { files: [f], stampMs: stampToMs(m[1]!) });
    }
  }
  return [...groups.entries()]
    .map(([base, g]) => ({ base, files: g.files.sort(), stampMs: g.stampMs }))
    .sort((a, b) => a.stampMs - b.stampMs || (a.base < b.base ? -1 : 1));
}

export interface IntegrityGate {
  readonly ok: boolean;
  readonly backup: string;
}

export interface PredeployPruneOpts {
  readonly nowMs: number;
  readonly keepDays?: number | undefined;
  /** Latest verification outcome; a failed check refuses all deletions. */
  readonly integrity?: IntegrityGate | null;
}

function predeployKeepDays(env: NodeJS.ProcessEnv): number {
  const n = Number.parseInt(env["NLM_PREDEPLOY_KEEP_DAYS"] ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : PREDEPLOY_KEEP_DAYS_DEFAULT;
}

/**
 * The pre-deploy files to delete (base files and their sidecars).
 * Pure: the newest group is never listed, and a failed verification
 * (integrity present with ok:false) refuses everything.
 */
export function predeployBackupsToPrune(
  filenames: ReadonlyArray<string>,
  opts: PredeployPruneOpts,
): string[] {
  if (opts.integrity && !opts.integrity.ok) return [];
  const keepDays = opts.keepDays ?? PREDEPLOY_KEEP_DAYS_DEFAULT;
  const groups = groupPredeployBackups(filenames);
  if (groups.length === 0) return [];
  const newest = groups[groups.length - 1]!;
  const out: string[] = [];
  for (const g of groups) {
    if (g === newest) continue; // the newest guarded copy always survives
    if (opts.nowMs - g.stampMs > keepDays * DAY_MS) out.push(...g.files);
  }
  return out.sort();
}

function readIntegrity(dataDir: string): IntegrityGate | null {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, "backup-integrity.json"), "utf8")) as {
      ok?: unknown;
      backup?: unknown;
    };
    if (typeof raw.ok !== "boolean" || typeof raw.backup !== "string") return null;
    return { ok: raw.ok, backup: raw.backup };
  } catch {
    return null;
  }
}

export interface PredeployRetentionResult {
  readonly pruned: ReadonlyArray<string>;
  readonly keptNewest: string | null;
  /** Set when nothing was deleted for a reason worth surfacing. */
  readonly refused?: string;
}

/**
 * Delete expired pre-deploy groups in `dataDir` (the dir holding
 * canonical.sqlite), logging every deletion. Never throws for missing
 * state; a failed verification refuses all deletions.
 */
export function runPredeployRetention(
  dataDir: string,
  opts: { nowMs?: number; keepDays?: number; logger?: (msg: string) => void } = {},
): PredeployRetentionResult {
  const log = opts.logger ?? ((m: string) => console.error(m));
  const nowMs = opts.nowMs ?? Date.now();
  const integrity = readIntegrity(dataDir);
  if (integrity && !integrity.ok) {
    const reason =
      `pre-deploy retention refused: last verification failed on ${integrity.backup} — keeping everything`;
    log(`[backup] ${reason}`);
    return { pruned: [], keptNewest: null, refused: reason };
  }
  let present: string[];
  try {
    present = readdirSync(dataDir);
  } catch {
    return { pruned: [], keptNewest: null, refused: "data dir unreadable" };
  }
  const groups = groupPredeployBackups(present);
  const pruned = predeployBackupsToPrune(present, {
    nowMs,
    keepDays: opts.keepDays,
    integrity,
  });
  for (const victim of pruned) {
    rmSync(join(dataDir, victim), { force: true });
    log(`[backup] pruned pre-deploy copy ${victim}`);
  }
  if (integrity === null && groups.length > 0) {
    log("[backup] no backup-integrity.json: newest pre-deploy copy kept, the rest past the window pruned");
  }
  return { pruned, keptNewest: groups.length > 0 ? groups[groups.length - 1]!.base : null };
}

/** Off-disk weekly target dir, or null when none is configured. */
export function offdiskDir(env: NodeJS.ProcessEnv): string | null {
  const raw = (env["NLM_BACKUP_WEEKLY_DIR"] ?? "").trim();
  return raw === "" ? null : raw;
}

export interface WeeklyCopyResult {
  readonly copied: string | null;
  readonly skipped: string;
}

/**
 * Copy the newest snapshot into the off-disk target when it holds nothing
 * fresher than 7 days. Creates the target dir. Never throws: callers treat
 * this as best-effort next to the local backup.
 */
export function runWeeklyOffdiskCopy(opts: {
  readonly backupsDir: string;
  readonly targetDir: string;
  readonly nowMs?: number;
  readonly logger?: (msg: string) => void;
}): WeeklyCopyResult {
  const log = opts.logger ?? ((m: string) => console.error(m));
  const nowMs = opts.nowMs ?? Date.now();
  const newest = pickNewestBackup(opts.backupsDir);
  if (!newest) return { copied: null, skipped: "no snapshots to copy" };
  mkdirSync(opts.targetDir, { recursive: true });
  let targetNames: string[];
  try {
    targetNames = readdirSync(opts.targetDir).filter((f) => SNAPSHOT_RE.test(f));
  } catch {
    targetNames = [];
  }
  let freshest = 0;
  for (const f of targetNames) {
    try {
      freshest = Math.max(freshest, statSync(join(opts.targetDir, f)).mtimeMs);
    } catch {
      // A file that vanished mid-listing is not fresh evidence.
    }
  }
  if (nowMs - freshest < WEEKLY_COPY_INTERVAL_MS) {
    return { copied: null, skipped: "off-disk target already fresh (<7d)" };
  }
  const name = basename(newest);
  copyFileSync(newest, join(opts.targetDir, name));
  log(`[backup] weekly off-disk copy ${name} → ${opts.targetDir}`);
  return { copied: name, skipped: "" };
}

export { predeployKeepDays };
