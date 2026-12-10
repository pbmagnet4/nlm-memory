import type Database from "better-sqlite3";
import { fileBackedDbPath, runOneShotWorker } from "../storage/one-shot-worker.js";
import { computeReDerivationRate, sqliteReDerivationDeps, type ReDerivationReport } from "./re-derivation.js";

// File-backed databases use a worker; memory and anonymous databases use the caller’s direct path.
// Worker failures reject without a silent fallback.
export const REDERIVATION_WORKER_TIMEOUT_MS = 300_000;
export type ReDerivationWorkerReply = { report: ReDerivationReport } | { error: string };

export function computeReDerivationOffLoop(db: Parameters<typeof sqliteReDerivationDeps>[0], tenantId: string, windowDays: number, opts?: { timeoutMs?: number }): Promise<ReDerivationReport> {
  const dbPath = fileBackedDbPath(db as Database.Database);
  if (dbPath === null) return computeReDerivationRate(sqliteReDerivationDeps(db, tenantId), windowDays);
  return runOneShotWorker<ReDerivationWorkerReply, ReDerivationReport>(import.meta.url, {
    entryFile: "./re-derivation-worker.js", workerData: { dbPath, tenantId, windowDays },
    label: "re-derivation worker", timeoutMs: opts?.timeoutMs ?? REDERIVATION_WORKER_TIMEOUT_MS,
    reply: (message) => {
      if ("error" in message) throw new Error(message.error);
      return message.report;
    },
  });
}
