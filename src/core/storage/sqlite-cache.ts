import type Database from "better-sqlite3";

/** Default SQLite page-cache size in MB (T3330: 8MB was starving a 2.3GB DB). */
export const DEFAULT_SQLITE_CACHE_SIZE_MB = 64;

/** Cache size in KB for `PRAGMA cache_size = -N` (negative = KB). */
export function sqliteCacheSizeKb(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["NLM_SQLITE_CACHE_SIZE_MB"];
  if (raw === undefined) return DEFAULT_SQLITE_CACHE_SIZE_MB * 1024;
  const mb = Number.parseInt(raw, 10);
  if (!Number.isFinite(mb) || mb <= 0) return DEFAULT_SQLITE_CACHE_SIZE_MB * 1024;
  return Math.min(1024, Math.max(1, mb)) * 1024;
}

/** Apply `PRAGMA cache_size` to an open handle. */
export function applySqliteCacheSize(db: Database.Database, env: NodeJS.ProcessEnv = process.env): void {
  db.pragma(`cache_size = -${sqliteCacheSizeKb(env)}`);
}
