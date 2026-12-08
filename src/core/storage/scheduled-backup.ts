/**
 * T1772 Part 1+2: the daemon's scheduled online backup.
 *
 * Complements the operator-run `nlm backup` (VACUUM INTO, daily-by-hand) with
 * an unattended job so the RPO is <= 24h even on a machine nobody babysits:
 * every `NLM_BACKUP_INTERVAL_HOURS` (default 24) the daemon snapshots the
 * canonical store with better-sqlite3's *online backup API* — `db.backup()`
 * copies page-by-page and yields to the event loop between steps, so unlike
 * a synchronous VACUUM the loop stays responsive throughout — to
 * `<dataDir>/backups/canonical-<UTC yyyymmddHHMM>.sqlite`, keeping the
 * newest `NLM_BACKUP_KEEP` (default 3, T3201). `NLM_BACKUP=off` disables the job.
 *
 * Guards, in order, before copying:
 *  - fresh-backup skip: a *verified* backup newer than the interval makes
 *    the run a no-op, which is what lets the daemon run a catch-up shortly
 *    after every boot without ever backing up twice a day;
 *  - low-disk skip (WARN): free space must be >= 3x the DB size, because a
 *    backup written onto an almost-full volume is how a stall becomes
 *    corruption (see disk-guard.ts).
 *
 * The copy is written to `<name>.partial` and only promoted to the final
 * `canonical-<stamp>.sqlite` name by rename once PRAGMA quick_check (Part 2,
 * run off-thread on the *backup file*) passes; any error — mid-copy ENOSPC or
 * a failed check — removes the partial and returns status "failed". So the
 * freshness gate and the retention set only ever see verified snapshots: a
 * failed pass leaves nothing that could suppress the next pass for a full
 * interval, and nothing corrupt that an operator might later restore. Old
 * snapshots are pruned only after a promotion, never on a failed pass. The
 * outcome of each check is recorded in `<dataDir>/backup-integrity.json`
 * — the latest drill-down an operator or a future SLO exporter reads; a
 * failure logs ERROR. The live DB is never opened for the check.
 */
import Database from "better-sqlite3";
import { statfs } from "node:fs";
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { timeSyncSlice, type SyncSliceTimingOptions } from "@core/scheduler/loop-monitor.js";
import { backupDir } from "./backup-rotation.js";
import { runQuickCheckOnFile, type BackupCheckResult } from "./backup-check.js";
import { deletePredeployVictims, offdiskDir, planPredeployRetention, predeployKeepDays, removeFilesYielding, removeWithSidecars, runWeeklyOffdiskCopy, weeklyKeep, type PredeployRetentionResult } from "./predeploy-retention.js";

/** This job's own outputs. The older date-stamped canonical-YYYY-MM-DD.sqlite
 *  snapshots from `nlm backup` share the retention window (see
 *  nightlySnapshotsToPrune): both generations count as nightly backups. */
const SCHEDULED_RE = /^canonical-(\d{12})\.sqlite$/;
const LEGACY_RE = /^canonical-(\d{4}-\d{2}-\d{2})\.sqlite$/;
const PARTIAL_RE = /\.partial(-shm|-wal)?$/;

export const BACKUP_KEEP_DEFAULT = 3;
export const BACKUP_INTERVAL_HOURS_DEFAULT = 24;
export const INTEGRITY_STATE_FILENAME = "backup-integrity.json";

export function scheduledBackupEnabled(env: NodeJS.ProcessEnv): boolean {
  return env["NLM_BACKUP"] !== "off";
}

export function backupIntervalMs(env: NodeJS.ProcessEnv): number {
  const h = Number.parseFloat(env["NLM_BACKUP_INTERVAL_HOURS"] ?? "");
  return (Number.isFinite(h) && h > 0 ? h : BACKUP_INTERVAL_HOURS_DEFAULT) * 3_600_000;
}

export function backupKeep(env: NodeJS.ProcessEnv): number {
  const n = Number.parseInt(env["NLM_BACKUP_KEEP"] ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : BACKUP_KEEP_DEFAULT;
}

/** canonical-<UTC yyyymmddHHMM>.sqlite — zero-padded, so lexicographic
 *  order == chronological order, which is all the rotation needs. */
export function backupStampUTC(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

function stampToMs(stamp: string): number {
  return Date.UTC(
    Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)),
    Number(stamp.slice(8, 10)), Number(stamp.slice(10, 12)),
  );
}

function legacyToMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

/**
 * T3201: the unified nightly prune set across both filename generations —
 * scheduled `canonical-<yyyymmddHHMM>.sqlite` and legacy day-stamped
 * `canonical-YYYY-MM-DD.sqlite` from `nlm backup`. The newest `keep`
 * snapshots survive regardless of generation; everything else in either
 * generation is listed. Non-snapshot names (sidecars, partials, notes)
 * are never listed here — sidecars are removed with their base, stale
 * partials by the pass itself (see runScheduledBackup). Pure.
 */
export function nightlySnapshotsToPrune(filenames: ReadonlyArray<string>, keep: number): string[] {
  const dated: { name: string; ms: number }[] = [];
  for (const f of filenames) {
    const s = SCHEDULED_RE.exec(f)?.[1];
    if (s !== undefined) {
      dated.push({ name: f, ms: stampToMs(s) });
      continue;
    }
    const d = LEGACY_RE.exec(f)?.[1];
    if (d !== undefined) dated.push({ name: f, ms: legacyToMs(d) });
  }
  dated.sort((a, b) => a.ms - b.ms || (a.name < b.name ? -1 : 1));
  return dated.slice(0, Math.max(0, dated.length - keep)).map((d) => d.name);
}

export interface IntegrityState {
  readonly at: string;
  readonly backup: string;
  readonly ok: boolean;
  readonly checkMs: number;
  readonly error?: string;
}

function writeIntegrityState(dataDir: string, state: IntegrityState): void {
  try {
    writeFileSync(join(dataDir, INTEGRITY_STATE_FILENAME), JSON.stringify(state, null, 2) + "\n", "utf8");
  } catch {
    // The state file is observability, not the backup itself; a failed
    // record must never fail (or retry) an otherwise-good backup.
  }
}

export type BackupRunStatus = "ok" | "skipped-fresh" | "skipped-low-disk" | "failed";

export interface BackupRunResult {
  readonly status: BackupRunStatus;
  readonly file?: string;
  readonly bytes?: number;
  readonly ms?: number;
  readonly pruned?: ReadonlyArray<string>;
  readonly integrityOk?: boolean;
  readonly reason?: string;
}

/** Schedule from the verified snapshot's UTC stamp, even when the boot pass skipped it. */
export function nextScheduledBackupDelayMs(
  intervalMs: number,
  result?: BackupRunResult,
  nowMs: number = Date.now(),
): number {
  const stamp = result?.file ? SCHEDULED_RE.exec(basename(result.file))?.[1] : undefined;
  if (!stamp) return Math.min(intervalMs, 5 * 60_000);
  return Math.max(1_000, Math.min(stampToMs(stamp) + intervalMs - nowMs, 2_147_483_647));
}

export interface BackupRunDeps {
  readonly db: Database.Database;
  readonly dbPath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: (msg: string) => void;
  /** Wall clock for the filename stamp and the freshness gate. */
  readonly now?: () => Date;
  /** Monotonic-ish clock for the duration log. */
  readonly elapsed?: () => number;
  /** Free bytes on the volume holding `path`; injectable for tests. */
  readonly freeBytes?: (path: string) => Promise<number>;
  /** Post-write verify of the backup *file*; injectable for tests. */
  readonly quickCheck?: (file: string) => Promise<BackupCheckResult>;
  /** Loop-monitor sink/threshold for the `[loop] sync db-backup:finalize` line. */
  readonly timing?: SyncSliceTimingOptions;
}

function defaultFreeBytes(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    statfs(path, (err, s) => (err ? reject(err) : resolve(s.bavail * s.bsize)));
  });
}

function mib(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MiB`;
}

/** One backup pass. Every branch logs its outcome and returns a structured
 *  result; a backup or verification failure is reported as status "failed"
 *  (partial removed, nothing promoted), and any other unexpected throw
 *  propagates to the caller's timer wrapper, which logs it — same contract
 *  as the other daemon jobs. */
export async function runScheduledBackup(deps: BackupRunDeps): Promise<BackupRunResult> {
  const env = deps.env ?? process.env;
  const log = deps.logger ?? ((m: string) => console.error(m));
  const nowFn = deps.now ?? (() => new Date());
  const elapsed = deps.elapsed ?? (() => Date.now());
  const freeBytes = deps.freeBytes ?? defaultFreeBytes;
  const quickCheck = deps.quickCheck ?? runQuickCheckOnFile;
  const dataDir = dirname(deps.dbPath);
  const dir = backupDir(deps.dbPath);
  mkdirSync(dir, { recursive: true });

  const intervalMs = backupIntervalMs(env);
  // Sweep stale partials from killed passes first: the promotion below
  // removes only the current pass's `.partial`, so sidecars and partials
  // from an interrupted pass would otherwise pile up. A `.partial*` file
  // is never a valid snapshot.
  for (const f of readdirSync(dir)) {
    if (PARTIAL_RE.test(f)) rmSync(join(dir, f), { force: true });
  }
  const present = (): string[] => readdirSync(dir);

  // Freshness gate: newest scheduled snapshot still inside the interval.
  // Only quick_check-verified files ever carry the final name (a failed or
  // interrupted pass leaves at most a .partial, which SCHEDULED_RE does not
  // match), so "fresh" here always means "fresh *and* verified".
  const newest = present().filter((f) => SCHEDULED_RE.test(f)).sort();
  if (newest.length > 0) {
    const newestName = newest[newest.length - 1]!;
    const stamp = SCHEDULED_RE.exec(newestName)![1]!;
    if (nowFn().getTime() - stampToMs(stamp) < intervalMs) {
      log(`[backup] skipped: ${newestName} is newer than the ${Math.round(intervalMs / 3_600_000)}h interval`);
      return { status: "skipped-fresh", file: newestName };
    }
  }

  // Low-disk gate: a partial backup on a full volume is worse than none.
  // 3x the store (main + WAL + snapshot headroom) is the floor.
  let dbBytes = statSync(deps.dbPath).size;
  try {
    dbBytes += statSync(`${deps.dbPath}-wal`).size;
  } catch {
    // no WAL — normal after a checkpoint or with a non-WAL store
  }
  const free = await freeBytes(deps.dbPath);
  const need = dbBytes * 3;
  if (free < need) {
    log(`[backup] WARN skipped: ${mib(free)} free, need ${mib(need)} (3x db size ${mib(dbBytes)})`);
    return { status: "skipped-low-disk", reason: `free ${free} < 3x db ${dbBytes}` };
  }

  const name = `canonical-${backupStampUTC(nowFn())}.sqlite`;
  const dest = join(dir, name);
  const partial = `${dest}.partial`;
  removeWithSidecars(partial); // stale partial from a killed pass; any existing verified final stays until the replacement is verified
  // better-sqlite3's Online Backup API: copies in pages and yields the
  // event loop between steps by default — the whole point of using it here.
  // The copy lands on the .partial name; renameSync replaces a same-minute
  // final atomically once the check passes.
  const t0 = elapsed();
  try {
    await deps.db.backup(partial);
  } catch (e) {
    // Mid-copy failure (ENOSPC is the case this whole feature targets):
    // the half-written file must not outlive the pass, or it reads as a
    // fresh snapshot to the next one.
    removeWithSidecars(partial);
    const reason = e instanceof Error ? e.message : String(e);
    log(`[backup] ERROR ${name}: copy failed: ${reason} (existing snapshots kept)`);
    return { status: "failed", reason };
  }
  const ms = Math.max(0, elapsed() - t0);
  chmodSync(partial, 0o600);
  const bytes = statSync(partial).size;

  const c0 = elapsed();
  let check: BackupCheckResult;
  try {
    check = await quickCheck(partial);
  } catch (e) {
    check = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const checkMs = Math.max(0, elapsed() - c0);
  writeIntegrityState(dataDir, {
    at: nowFn().toISOString(),
    backup: name,
    ok: check.ok,
    checkMs,
    ...(check.error !== undefined ? { error: check.error } : {}),
  });
  if (!check.ok) {
    removeWithSidecars(partial);
    log(`[backup] ERROR quick_check FAILED on ${name}: ${check.error ?? "unknown"}`);
    log(`[backup] ${name} ${mib(bytes)} in ${ms}ms check=FAILED pruned=0 (snapshot discarded, everything kept)`);
    return { status: "failed", bytes, ms, integrityOk: false, reason: check.error ?? "quick_check failed" };
  }
  // Promotion + nightly rotation are the finalize slice: rename the
  // verified snapshot into place and compute the keep window. Victim
  // deletion runs after the slice (below): each unlink costs one ~2 GB
  // APFS delete, so doing them inside the slice is what pushed RC15 to
  // 541.9ms.
  const pruned = timeSyncSlice("db-backup", "finalize", (): ReadonlyArray<string> => {
    renameSync(partial, dest);
    // The check may have left sidecars next to the temp name; the promoted
    // final must stand alone.
    removeWithSidecars(partial);
    // Rotation runs only once the replacement is verified and promoted: a
    // failed pass (above) keeps every existing snapshot rather than trading
    // known-good copies for nothing.
    // T3201: one retention window for both nightly generations — the day the
    // operator runs `nlm backup` by hand must not escape the keep count.
    return [...nightlySnapshotsToPrune(present(), backupKeep(env))];
  }, deps.timing ?? {});
  // T3400 follow-up: victim unlinks run one at a time on the threadpool
  // with a loop turn between files, so a rotation burst never stalls the
  // loop. Sidecars (`-shm`/`-wal`) die with their base.
  await removeFilesYielding(
    pruned.flatMap((victim) => victim === name ? [] : [victim, `${victim}-shm`, `${victim}-wal`].map((f) => join(dir, f))),
  );
  // T3201 pre-deploy bak-* cleanup (newest always kept, fail-closed on a
  // missing/failed verification). Selection stays in its own slice;
  // deletions yield like the nightly ones. Best-effort: a retention
  // failure must not fail a verified backup.
  const prePlan = timeSyncSlice("db-backup", "predeploy", (): PredeployRetentionResult =>
    planPredeployRetention(dataDir, { keepDays: predeployKeepDays(env), logger: log }), deps.timing ?? {});
  if (prePlan.refused) {
    log(`[backup] WARN ${prePlan.refused}`);
  } else {
    try {
      await deletePredeployVictims(dataDir, prePlan.pruned, log);
    } catch (e) {
      log(`[backup] WARN pre-deploy retention skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const weeklyDir = offdiskDir(env);
  if (weeklyDir !== null) {
    try {
      await runWeeklyOffdiskCopy({ backupsDir: dir, targetDir: weeklyDir, dataDir, keep: weeklyKeep(env), logger: log });
    } catch (e) {
      log(`[backup] WARN weekly off-disk copy skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  log(`[backup] ${name} ${mib(bytes)} in ${ms}ms check=ok pruned=${pruned.length}`);
  return { status: "ok", file: dest, bytes, ms, pruned, integrityOk: check.ok };
}
