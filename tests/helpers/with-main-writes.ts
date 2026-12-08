import type { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";

/** Use only for fixture setup, with no concurrent operations on this connection. */
export async function withMainWrites<T>(storage: SqliteStorage, fn: () => T | Promise<T>): Promise<T> {
  const db = storage.rawDb();
  const previous = db.pragma("query_only", { simple: true });
  db.pragma("query_only = OFF");
  try {
    return await fn();
  } finally {
    db.pragma(`query_only = ${previous ? "ON" : "OFF"}`);
  }
}
