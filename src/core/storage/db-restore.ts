/**
 * Backup + restore for the canonical SQLite store.
 *
 * Backup is live-safe: `VACUUM INTO` takes a read lock and writes a clean,
 * defragmented, single-file snapshot — no WAL sidecars, consistent even
 * while the daemon is ingesting.
 *
 * Restore cannot swap a file the daemon holds open. Instead the uploaded
 * DB is validated and parked at `<dbPath>.restore-pending`; the next daemon
 * boot calls `applyPendingRestore()` before opening the store, moving the
 * current DB aside to `<dbPath>.pre-restore-<ts>` and promoting the pending
 * file. The desktop shell turns "restart required" into one click.
 */

import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export const PENDING_SUFFIX = ".restore-pending";

export interface RestoreValidation {
  ok: boolean;
  error?: string;
  sessions?: number;
  schemaVersion?: number;
}

/**
 * Validate that `filePath` is a usable canonical store: passes integrity
 * check and carries the `sessions` + `schema_migrations` tables. Opened
 * read-only and without the sqlite-vec extension — we never touch the
 * vec virtual tables here, so the extension isn't needed.
 */
export function validateRestoreCandidate(filePath: string): RestoreValidation {
  let db: Database.Database | null = null;
  try {
    db = new Database(filePath, { readonly: true, fileMustExist: true });
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") {
      return { ok: false, error: `integrity check failed: ${String(integrity)}` };
    }
    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sessions','schema_migrations')",
      )
      .all()
      .map((r) => r.name);
    if (!tables.includes("sessions") || !tables.includes("schema_migrations")) {
      return { ok: false, error: "not an nlm-memory database (missing sessions/schema_migrations)" };
    }
    const sessions = db
      .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM sessions")
      .get();
    const version = db
      .prepare<[], { v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations")
      .get();
    return {
      ok: true,
      sessions: sessions?.n ?? 0,
      schemaVersion: version?.v ?? 0,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    db?.close();
  }
}

/**
 * Park an already-written candidate file as the pending restore for
 * `dbPath`. Validates first; on failure the candidate is removed and the
 * validation error returned. On success the candidate is renamed to
 * `<dbPath>.restore-pending` (same directory, so the rename is atomic).
 */
export function stageRestore(dbPath: string, candidatePath: string): RestoreValidation {
  const validation = validateRestoreCandidate(candidatePath);
  if (!validation.ok) {
    rmSync(candidatePath, { force: true });
    return validation;
  }
  const pending = dbPath + PENDING_SUFFIX;
  rmSync(pending, { force: true });
  renameSync(candidatePath, pending);
  chmodSync(pending, 0o600);
  return validation;
}

export interface PendingRestoreResult {
  applied: boolean;
  archivedTo?: string;
}

/**
 * If a pending restore exists for `dbPath`, promote it: move the current
 * DB (and its WAL/SHM sidecars) aside, then rename the pending file into
 * place. Call once at boot, before the store is opened.
 */
export function applyPendingRestore(dbPath: string): PendingRestoreResult {
  const pending = dbPath + PENDING_SUFFIX;
  if (!existsSync(pending)) return { applied: false };

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archived = `${dbPath}.pre-restore-${stamp}`;

  if (existsSync(dbPath)) {
    renameSync(dbPath, archived);
  }
  // The archived DB's WAL/SHM belong to it — drop the live sidecars so the
  // promoted file isn't paired with a stale WAL.
  for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    rmSync(sidecar, { force: true });
  }
  renameSync(pending, dbPath);

  return existsSync(archived)
    ? { applied: true, archivedTo: archived }
    : { applied: true };
}

/**
 * Write a live-consistent snapshot of `db` to a fresh file via
 * `VACUUM INTO`. The destination must not already exist. Returns the
 * snapshot's size in bytes.
 */
export function vacuumSnapshot(db: Database.Database, destPath: string): number {
  rmSync(destPath, { force: true });
  db.prepare("VACUUM INTO ?").run(destPath);
  chmodSync(destPath, 0o600);
  return statSync(destPath).size;
}

/**
 * Write a live-consistent snapshot of `db` to a fresh file via the online
 * backup API (`db.backup()`), which copies page-by-page and yields to the
 * event loop between steps — unlike the synchronous `VACUUM INTO` above,
 * the loop stays responsive throughout, even on multi-GB stores. Returns
 * the snapshot's size in bytes.
 */
export async function onlineBackupSnapshot(db: Database.Database, destPath: string): Promise<number> {
  rmSync(destPath, { force: true });
  await db.backup(destPath);
  chmodSync(destPath, 0o600);
  return statSync(destPath).size;
}

/** Scratch path for a backup snapshot, alongside the DB so rename stays atomic. */
export function snapshotScratchPath(dbPath: string): string {
  return join(dirname(dbPath), `.backup-${process.pid}-${Date.now()}.sqlite`);
}

/**
 * Create a unique, owner-only scratch directory for a single HTTP backup
 * download, alongside the DB. `mkdtemp` yields a unique name (so concurrent
 * downloads never share it) and creates it mode 0700; the explicit chmod
 * pins that down regardless of platform defaults. The backup file lives
 * *inside* this directory, so even though SQLite creates it with
 * process-umask permissions before our chmod runs, nobody but the owner
 * can traverse the directory at any point — the pre-chmod exposure window
 * is closed. Callers remove the whole directory when done.
 */
export function makeOwnerOnlyBackupScratchDir(dbPath: string): string {
  const dir = mkdtempSync(join(dirname(dbPath), `.backup-${process.pid}-`));
  chmodSync(dir, 0o700);
  return dir;
}
