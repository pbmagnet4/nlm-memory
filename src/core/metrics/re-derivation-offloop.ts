import type Database from "better-sqlite3";
import { fileBackedDbPath, runOneShotWorker } from "../storage/one-shot-worker.js";
import { computeReDerivationRate, sqliteReDerivationDeps, type ReDerivationReport } from "./re-derivation.js";

export function computeReDerivationOffLoop(db: Parameters<typeof sqliteReDerivationDeps>[0], tenantId: string, windowDays: number): Promise<ReDerivationReport> {
  const dbPath = fileBackedDbPath(db as Database.Database);
  if (dbPath === null) return computeReDerivationRate(sqliteReDerivationDeps(db, tenantId), windowDays);
  return runOneShotWorker<{ report?: ReDerivationReport; error?: string }, ReDerivationReport>(import.meta.url, {
    entryFile: "./re-derivation-worker.js", workerData: { dbPath, tenantId, windowDays },
    label: "re-derivation worker", timeoutMs: 300_000,
    reply: (message) => {
      if (message.error !== undefined) throw new Error(message.error);
      if (!message.report) throw new Error("re-derivation worker returned no report");
      return message.report;
    },
  });
}
