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

import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { runQuickCheckOnFile, type BackupCheckResult } from "./backup-check.js";
import { pickNewestBackup } from "./restore-drill.js";

export const PREDEPLOY_KEEP_DAYS_DEFAULT = 7;
export const WEEKLY_COPY_INTERVAL_MS = 7 * 86_400_000;

const DAY_MS = 86_400_000;

const SIDECAR_RE = /-(shm|wal)$/;
const PREDEPLOY_RE = /^canonical\.sqlite\.bak-(\d{8})-(.+)$/;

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
 * Pure and fail-closed: the newest group is never listed, and anything
 * but a verified ok:true integrity record refuses everything — a missing
 * or unreadable state deletes nothing.
 */
export function predeployBackupsToPrune(
  filenames: ReadonlyArray<string>,
  opts: PredeployPruneOpts,
): string[] {
  if (!opts.integrity || !opts.integrity.ok) return [];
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
 * canonical.sqlite), logging every deletion. Fail-closed: a missing,
 * unreadable, or failed integrity record deletes nothing.
 */
export function runPredeployRetention(
  dataDir: string,
  opts: { nowMs?: number; keepDays?: number; logger?: (msg: string) => void } = {},
): PredeployRetentionResult {
  const log = opts.logger ?? ((m: string) => console.error(m));
  const nowMs = opts.nowMs ?? Date.now();
  const integrity = readIntegrity(dataDir);
  if (!integrity) {
    const reason =
      "pre-deploy retention refused: no verified integrity record (backup-integrity.json missing or unreadable) — keeping everything";
    log(`[backup] ${reason}`);
    return { pruned: [], keptNewest: null, refused: reason };
  }
  if (!integrity.ok) {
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
  return { pruned, keptNewest: groups.length > 0 ? groups[groups.length - 1]!.base : null };
}

/** Off-disk weekly target dir, or null when none is configured. */
export function offdiskDir(env: NodeJS.ProcessEnv): string | null {
  const raw = (env["NLM_BACKUP_WEEKLY_DIR"] ?? "").trim();
  return raw === "" ? null : raw;
}

export const WEEKLY_KEEP_DEFAULT = 4;

/** How many verified copies to keep in the off-disk target. */
export function weeklyKeep(env: NodeJS.ProcessEnv): number {
  const n = Number.parseInt(env["NLM_BACKUP_WEEKLY_KEEP"] ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : WEEKLY_KEEP_DEFAULT;
}

export interface WeeklyCopyResult {
  readonly copied: string | null;
  readonly skipped: string;
  readonly pruned: ReadonlyArray<string>;
  /** Set when pruning was refused for a reason worth surfacing. */
  readonly refused?: string;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Remove a working file plus the `-shm`/`-wal` sidecars a check or copy
 * may have left next to it. Verified finals are promoted by rename, so a
 * sidecar is never a valid snapshot on its own.
 */
export function removeWithSidecars(p: string): void {
  for (const f of [p, `${p}-shm`, `${p}-wal`]) rmSync(f, { force: true });
}

/** Exact names this job writes off-disk: both nightly snapshot generations. */
const WEEKLY_COPY_RE = /^canonical-(\d{12}|\d{4}-\d{2}-\d{2})\.sqlite$/;

export interface WeeklyDirRoots {
  readonly dataDir: string;
  readonly backupsDir: string;
  readonly home?: string;
}

export type WeeklyDirCheck =
  | { readonly ok: true; readonly dir: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Validate an off-disk target before anything is created or deleted under
 * it. Absolute path required; the filesystem root, $HOME itself, and the
 * NLM data dir (including the backups dir) are refused — an operator typo
 * must never turn the live store into a prune root. Returns the resolved
 * dir so callers log and use one canonical path.
 */
export function resolveWeeklyDir(raw: string, roots: WeeklyDirRoots): WeeklyDirCheck {
  if (!isAbsolute(raw)) {
    return { ok: false, reason: `off-disk target must be an absolute path: ${raw}` };
  }
  const dir = resolve(raw);
  const home = resolve(roots.home ?? homedir());
  const dataDir = resolve(roots.dataDir);
  const backupsDir = resolve(roots.backupsDir);
  const inside = (p: string, root: string): boolean => p === root || p.startsWith(root + sep);
  if (dir === sep) return { ok: false, reason: `refusing off-disk target at the filesystem root: ${dir}` };
  if (dir === home) return { ok: false, reason: `refusing off-disk target at $HOME itself: ${dir}` };
  if (inside(dir, backupsDir)) {
    return { ok: false, reason: `refusing off-disk target inside the NLM backups dir: ${dir}` };
  }
  if (inside(dir, dataDir)) {
    return { ok: false, reason: `refusing off-disk target inside the NLM data dir: ${dir}` };
  }
  return { ok: true, dir };
}

/**
 * Copy the newest snapshot into the off-disk target when it holds nothing
 * fresher than 7 days, then enforce retention: the newest `keep` verified
 * copies survive, older ones are deleted and each deletion is logged.
 *
 * Safety, in order: the target is validated first (absolute, outside the
 * data dir, not `/` or `$HOME`) — a refused target copies and prunes
 * nothing; a missing target parent means the volume is not mounted — fail
 * soft without creating directories on the root volume; the copy lands on
 * a temp name at 0600 and is promoted by rename only after quick_check
 * passes, so a half-written copy is never counted (the temp name matches
 * neither the snapshot pattern nor a future prune); a failed copy or a
 * failed verification discards the temp, keeps every existing copy, and
 * prunes nothing; pruning without a fresh verified copy first re-verifies
 * the newest target copy and refuses when that check fails. Only exact
 * weekly-pattern names are ever counted or pruned. Never throws: callers
 * treat this as best-effort next to the local backup.
 */
export async function runWeeklyOffdiskCopy(opts: {
  readonly backupsDir: string;
  readonly targetDir: string;
  /** Guard root: the NLM data dir. The target must resolve outside it. */
  readonly dataDir: string;
  readonly keep?: number;
  readonly nowMs?: number;
  readonly logger?: (msg: string) => void;
  readonly quickCheck?: (file: string) => Promise<BackupCheckResult>;
  readonly copyFile?: (src: string, dst: string) => void;
}): Promise<WeeklyCopyResult> {
  const log = opts.logger ?? ((m: string) => console.error(m));
  const nowMs = opts.nowMs ?? Date.now();
  const keep = opts.keep ?? WEEKLY_KEEP_DEFAULT;
  const quickCheck = opts.quickCheck ?? runQuickCheckOnFile;
  const copyFile = opts.copyFile ?? copyFileSync;
  const checked = resolveWeeklyDir(opts.targetDir, { dataDir: opts.dataDir, backupsDir: opts.backupsDir });
  if (!checked.ok) {
    log(`[backup] ERROR weekly off-disk copy refused: ${checked.reason} (no copy, no prune)`);
    return { copied: null, skipped: checked.reason, pruned: [], refused: checked.reason };
  }
  const targetDir = checked.dir;
  // The target must already exist as a directory on the mounted volume: the
  // operator creates the path once, and this job never builds trees — that
  // is how snapshots end up on the root volume when a mount goes stale.
  let targetStat: Stats | null = null;
  try {
    targetStat = statSync(targetDir);
  } catch {
    targetStat = null;
  }
  if (targetStat === null) {
    const skipped = existsSync(dirname(targetDir))
      ? `off-disk target does not exist (create it on the mounted volume): ${targetDir}`
      : `off-disk target volume not mounted (parent missing): ${targetDir}`;
    log(`[backup] WARN weekly off-disk copy skipped: ${skipped}`);
    return { copied: null, skipped, pruned: [] };
  }
  if (!targetStat.isDirectory()) {
    const skipped = `off-disk target is not a directory: ${targetDir}`;
    log(`[backup] WARN weekly off-disk copy skipped: ${skipped}`);
    return { copied: null, skipped, pruned: [] };
  }
  // Stale temps from an interrupted pass are never valid copies.
  for (const f of readdirSync(targetDir)) {
    if (/\.partial(-shm|-wal)?$/.test(f)) removeWithSidecars(join(targetDir, f));
  }
  const snapshots = (): { name: string; mtimeMs: number }[] => {
    let names: string[];
    try {
      names = readdirSync(targetDir).filter((f) => WEEKLY_COPY_RE.test(f));
    } catch {
      return [];
    }
    const out: { name: string; mtimeMs: number }[] = [];
    for (const n of names) {
      try {
        out.push({ name: n, mtimeMs: statSync(join(targetDir, n)).mtimeMs });
      } catch {
        // A file that vanished mid-listing is not fresh evidence.
      }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1));
  };
  const newest = pickNewestBackup(opts.backupsDir);
  if (!newest) return { copied: null, skipped: "no snapshots to copy", pruned: [] };
  const existing = snapshots();
  const freshest = existing.length > 0 ? existing[0]!.mtimeMs : 0;
  let copied: string | null = null;
  if (nowMs - freshest >= WEEKLY_COPY_INTERVAL_MS) {
    const name = basename(newest);
    const temp = join(targetDir, `${name}.partial`);
    try {
      copyFile(newest, temp);
      chmodSync(temp, 0o600);
    } catch (e) {
      removeWithSidecars(temp);
      const skipped = `copy failed: ${errText(e)} (existing copies kept, nothing pruned)`;
      log(`[backup] WARN weekly off-disk copy skipped: ${skipped}`);
      return { copied: null, skipped, pruned: [] };
    }
    let check: BackupCheckResult;
    try {
      check = await quickCheck(temp);
    } catch (e) {
      check = { ok: false, error: errText(e) };
    }
    if (!check.ok) {
      removeWithSidecars(temp);
      const skipped =
        `verification FAILED on ${name}: ${check.error ?? "unknown"} (copy discarded, existing copies kept, nothing pruned)`;
      log(`[backup] ERROR weekly off-disk copy ${skipped}`);
      return { copied: null, skipped, pruned: [] };
    }
    renameSync(temp, join(targetDir, name));
    // The check may have left sidecars next to the temp name. Rename
    // preserves the 0600 mode, so the promoted file needs no second chmod.
    removeWithSidecars(temp);
    copied = name;
    log(`[backup] weekly off-disk copy ${name} → ${targetDir}`);
  }
  const after = snapshots();
  if (after.length <= keep) {
    return { copied, skipped: copied ? "" : "off-disk target already fresh (<7d)", pruned: [] };
  }
  if (copied === null) {
    // No fresh verified copy this run (keep was lowered or copies were
    // dropped in by hand): prove the newest target copy is good before
    // shrinking the window.
    let check: BackupCheckResult;
    try {
      check = await quickCheck(join(targetDir, after[0]!.name));
    } catch (e) {
      check = { ok: false, error: errText(e) };
    }
    if (!check.ok) {
      const refused =
        `weekly retention refused: newest off-disk copy failed verification (${check.error ?? "unknown"}) — keeping everything`;
      log(`[backup] ERROR ${refused}`);
      return {
        copied,
        skipped: "off-disk target already fresh (<7d)",
        pruned: [],
        refused,
      };
    }
  }
  log(`[backup] weekly off-disk target ${targetDir}: keeping newest ${keep}`);
  const victims = after.slice(keep).map((s) => s.name).sort();
  for (const v of victims) {
    rmSync(join(targetDir, v), { force: true });
    log(`[backup] pruned off-disk copy ${v}`);
  }
  return { copied, skipped: copied ? "" : "off-disk target already fresh (<7d)", pruned: victims };
}

export { predeployKeepDays };
