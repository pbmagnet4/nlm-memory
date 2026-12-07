import type Database from "better-sqlite3";
import { fileBackedDbPath, runOneShotWorker } from "@core/storage/one-shot-worker.js";
import { computeFactEmbedStatsChunked, type FactEmbedStats } from "./embed-missing.js";

export type FactEmbedStatsWorkerReply = { stats: FactEmbedStats } | { error: string };

export function computeFactEmbedStatsOffLoop(db: Database.Database): Promise<FactEmbedStats> {
  const dbPath = fileBackedDbPath(db);
  if (dbPath === null) return computeFactEmbedStatsChunked(db);

  return runOneShotWorker<FactEmbedStatsWorkerReply, FactEmbedStats>(import.meta.url, {
    entryFile: "./embed-stats-worker.js",
    workerData: { dbPath },
    label: "fact embedding stats worker",
    timeoutMs: 30_000,
    reply: (message) => {
      if ("error" in message) throw new Error(message.error);
      return message.stats;
    },
  });
}
