import type { SqliteReadPool } from "@core/storage/sqlite-read-pool.js";
import { statSync } from "node:fs";
import { yieldToEventLoop } from "@core/util/yield-loop.js";
import { timeSyncSlice, type SyncSliceTimingOptions } from "@core/scheduler/loop-monitor.js";

const CAPPED_BODY_THRESHOLD = 200_000;

export interface CorpusStats {
  readonly dbBytes: number;
  readonly sessions: number;
  readonly bodyBytes: number;
  readonly cappedBodies: number;
  readonly entities: number;
  readonly hapaxEntities: number;
  readonly factsActive: number;
  readonly factsSuperseded: number;
  readonly factsRetired: number;
  readonly markers: number;
  readonly exemplars: number;
}

export interface CorpusStatsDeps {
  getDbBytes(): number;
  getSessions(): number | Promise<number>;
  getBodyStats():
    | { bodyBytes: number; cappedBodies: number }
    | Promise<{ bodyBytes: number; cappedBodies: number }>;
  getEntityStats(): { entities: number; hapaxEntities: number } | Promise<{ entities: number; hapaxEntities: number }>;
  getFactStats(): { factsActive: number; factsSuperseded: number; factsRetired: number } | Promise<{ factsActive: number; factsSuperseded: number; factsRetired: number }>;
  getMarkers(): number | Promise<number>;
  getExemplars(): number | Promise<number>;
}

export async function computeCorpusStats(deps: CorpusStatsDeps): Promise<CorpusStats> {
  const dbBytes = deps.getDbBytes();
  const sessions = await deps.getSessions();
  const { bodyBytes, cappedBodies } = await deps.getBodyStats();
  const { entities, hapaxEntities } = await deps.getEntityStats();
  const { factsActive, factsSuperseded, factsRetired } = await deps.getFactStats();
  const markers = await deps.getMarkers();
  const exemplars = await deps.getExemplars();
  return {
    dbBytes,
    sessions,
    bodyBytes,
    cappedBodies,
    entities,
    hapaxEntities,
    factsActive,
    factsSuperseded,
    factsRetired,
    markers,
    exemplars,
  };
}

interface SqliteLike {
  prepare(sql: string): { get(...params: unknown[]): unknown };
}

export function sqliteCorpusStatsDeps(
  db: SqliteLike,
  dbPath: string,
  timing?: SyncSliceTimingOptions,
  readPool?: SqliteReadPool,
): CorpusStatsDeps {
  const seg = <R>(label: string, fn: () => R): R => timeSyncSlice("corpus-monitor", label, fn, timing ?? {});
  return {
    getDbBytes() {
      return statSync(dbPath).size;
    },
    getSessions() {
      if (readPool) return readPool.query<{ n: number }>("SELECT COUNT(*) AS n FROM sessions", [], { label: "corpus sessions count" }).then((rows) => rows[0]!.n);
      return seg("sessions-count", () => {
        const row = db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
        return row.n;
      });
    },
    async getBodyStats() {
      if (readPool) return (await readPool.query<{ bodyBytes: number; cappedBodies: number }>(
        `SELECT COALESCE(SUM(LENGTH(body)), 0) AS bodyBytes, COUNT(CASE WHEN LENGTH(body) >= ${CAPPED_BODY_THRESHOLD} THEN 1 END) AS cappedBodies FROM sessions WHERE body IS NOT NULL`, [], { label: "corpus body stats", timeoutMs: 120_000 },
      ))[0]!;
      // better-sqlite3 is synchronous, and one SUM(LENGTH(body)) over the whole
      // table scans every overflow page on the serving event loop. Chunk by
      // rowid windows and yield between chunks so each synchronous slice is a
      // single window's scan; smaller windows bound the worst slice. The
      // statement is prepared once outside the loop.
      const CHUNK_ROWS = 100;
      const maxRow = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM sessions").get() as {
        m: number;
      };
      const windowStmt = db.prepare(
        `SELECT
           COALESCE(SUM(LENGTH(body)), 0) AS bodyBytes,
           COUNT(CASE WHEN LENGTH(body) >= ${CAPPED_BODY_THRESHOLD} THEN 1 END) AS cappedBodies
         FROM sessions
         WHERE rowid > ? AND rowid <= ? AND body IS NOT NULL`,
      );
      let bodyBytes = 0;
      let cappedBodies = 0;
      for (let lo = 0; lo < maxRow.m; lo += CHUNK_ROWS) {
        const row = windowStmt.get(lo, lo + CHUNK_ROWS) as { bodyBytes: number; cappedBodies: number };
        bodyBytes += row.bodyBytes;
        cappedBodies += row.cappedBodies;
        await yieldToEventLoop();
      }
      return { bodyBytes, cappedBodies };
    },
    getEntityStats() {
      if (readPool) return readPool.query<{ entities: number; hapaxEntities: number }>(
        `SELECT COUNT(*) AS entities, COUNT(CASE WHEN session_count = 1 THEN 1 END) AS hapaxEntities FROM entities`,
        [], { label: "corpus entities count" },
      ).then((rows) => rows[0]!);
      return seg("entities-count", () => {
        const row = db
          .prepare(
            `SELECT
               COUNT(*) AS entities,
               COUNT(CASE WHEN session_count = 1 THEN 1 END) AS hapaxEntities
             FROM entities`,
          )
          .get() as { entities: number; hapaxEntities: number };
        return { entities: row.entities, hapaxEntities: row.hapaxEntities };
      });
    },
    getFactStats() {
      if (readPool) return readPool.query<{ factsActive: number; factsSuperseded: number; factsRetired: number }>(
        `SELECT
           COUNT(CASE WHEN retired_at IS NULL AND superseded_by IS NULL THEN 1 END) AS factsActive,
           COUNT(CASE WHEN retired_at IS NULL AND superseded_by IS NOT NULL THEN 1 END) AS factsSuperseded,
           COUNT(CASE WHEN retired_at IS NOT NULL THEN 1 END) AS factsRetired
         FROM facts`, [], { label: "corpus facts count" },
      ).then((rows) => rows[0]!);
      return seg("facts-count", () => {
        const row = db
          .prepare(
            `SELECT
               COUNT(CASE WHEN retired_at IS NULL AND superseded_by IS NULL THEN 1 END) AS factsActive,
               COUNT(CASE WHEN retired_at IS NULL AND superseded_by IS NOT NULL THEN 1 END) AS factsSuperseded,
               COUNT(CASE WHEN retired_at IS NOT NULL THEN 1 END) AS factsRetired
             FROM facts`,
          )
          .get() as { factsActive: number; factsSuperseded: number; factsRetired: number };
        return {
          factsActive: row.factsActive,
          factsSuperseded: row.factsSuperseded,
          factsRetired: row.factsRetired,
        };
      });
    },
    getMarkers() {
      if (readPool) return readPool.query<{ n: number }>("SELECT COUNT(*) AS n FROM markers", [], { label: "corpus markers count" }).then((rows) => rows[0]!.n);
      return seg("markers-count", () => {
        const row = db.prepare("SELECT COUNT(*) AS n FROM markers").get() as { n: number };
        return row.n;
      });
    },
    getExemplars() {
      if (readPool) return readPool.query<{ n: number }>("SELECT COUNT(*) AS n FROM code_exemplars", [], { label: "corpus code_exemplars count" }).then((rows) => rows[0]!.n);
      return seg("exemplars-count", () => {
        const row = db.prepare("SELECT COUNT(*) AS n FROM code_exemplars").get() as { n: number };
        return row.n;
      });
    },
  };
}

export interface CorpusThresholds {
  readonly warnBytes: number;
  readonly alertBytes: number;
}

const WARN_DEFAULT = 1_000_000_000;
const ALERT_DEFAULT = 2_000_000_000;

export function parseCorpusThresholds(env: Record<string, string | undefined>): CorpusThresholds {
  const warnRaw = env["NLM_CORPUS_WARN_BYTES"];
  const alertRaw = env["NLM_CORPUS_ALERT_BYTES"];

  const warnParsed = Number(warnRaw);
  const warnBytes =
    warnRaw === undefined || !Number.isFinite(warnParsed) || warnParsed <= 0
      ? WARN_DEFAULT
      : warnParsed;

  const alertParsed = Number(alertRaw);
  const alertBytes =
    alertRaw === undefined || !Number.isFinite(alertParsed) || alertParsed <= 0
      ? ALERT_DEFAULT
      : alertParsed;

  return { warnBytes, alertBytes };
}

export function thresholdState(
  dbBytes: number,
  thresholds: CorpusThresholds,
): "ok" | "warn" | "alert" {
  if (dbBytes >= thresholds.alertBytes) return "alert";
  if (dbBytes >= thresholds.warnBytes) return "warn";
  return "ok";
}
