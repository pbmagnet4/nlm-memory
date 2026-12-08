/**
 * T1770 opportunistic WAL pre-drain: keeps the write-ahead log below the
 * SQLite auto-checkpoint trip so the inline fsync burst fires less often
 * on the writer path.
 *
 * Design (all bounds explicit, no new knobs):
 *  - The 1000-page auto-checkpoint, durability settings and the 5-minute
 *    TRUNCATE compactor are untouched — this pass only avoids *reaching*
 *    the trip. A missed or deferred pre-drain changes nothing: the auto
 *    backstop still fires exactly as before (the 736 ms root cause stays
 *    under investigation either way).
 *  - Cadence is a stat gate, not a worker timer: every check stats the WAL
 *    asynchronously and spawns a worker only above ~500 frames. A missing
 *    WAL (quiet database) never spawns.
 *  - PASSIVE never shrinks the file, so an idle database sits physically
 *    above the threshold forever. The size+mtime of the last *fully*
 *    drained snapshot (busy=0, checkpointed===log) suppresses repeats;
 *    partial/busy/failed runs record nothing, so a released reader or a
 *    recovered worker is retried on a later pass.
 *  - One worker at a time, two flags: a check flag is set synchronously
 *    on entry (before the async stat) so simultaneous triggers cannot both
 *    start a worker, while the worker flag is set only after the stat gate
 *    passes. The 5-minute compactor reads the worker flag alone, so a
 *    check in progress never suppresses a compaction turn.
 *  - Only the pre-checkpoint snapshot is ever marked drained: a post-run
 *    stat could observe a writer commit that landed during PASSIVE and
 *    wrongly skip that undrained state on the next pass.
 */

import { stat } from "node:fs/promises";
import { timeSyncSlice, type SyncSliceTimingOptions } from "@core/scheduler/loop-monitor.js";
import { runOneShotWorker } from "./one-shot-worker.js";

/** Stat-gate cadence for the pre-drain check (wire with managedTimers). */
export const WAL_PREDRAIN_CHECK_INTERVAL_MS = 5_000;
/** Frame count above which one off-loop PASSIVE is worth its spawn. */
export const WAL_PREDRAIN_FRAME_THRESHOLD = 500;
/** Upper bound for one worker round-trip; the auto backstop covers a miss. */
export const WAL_PREDRAIN_WORKER_TIMEOUT_MS = 30_000;

const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;

/** Outcome of one pre-drain check. Partial/busy/failed runs record no
 *  snapshot, so the next pass retries them (including after an old reader
 *  releases). Nothing here throws: a miss falls back to the auto backstop. */
export type PredrainOutcome =
  | { readonly kind: "skipped"; readonly reason: "missing-wal" | "subthreshold" | "already-drained" | "in-flight" }
  | { readonly kind: "drained"; readonly busy: number; readonly log: number; readonly checkpointed: number }
  | { readonly kind: "partial"; readonly busy: number; readonly log: number; readonly checkpointed: number }
  | { readonly kind: "failed"; readonly error: string };

export interface WalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export interface WalStat {
  readonly size: number;
  readonly mtimeMs: number;
}

export interface WalPredrainDeps {
  /** Absolute path of the database file (`${dbPath}-wal` is gated). */
  readonly dbPath: string;
  /** SQLite page size of the database (frames are page + 24 header bytes). */
  readonly pageSize: number;
  readonly thresholdFrames?: number;
  readonly workerTimeoutMs?: number;
  readonly statWal?: (walPath: string) => Promise<WalStat | null>;
  readonly checkpointOffLoop?: () => Promise<WalCheckpointResult>;
  /** Loop-monitor sink/threshold for the `[loop] sync wal-predrain:gate` line. */
  readonly timing?: SyncSliceTimingOptions;
}

export interface WalPredrain {
  /** True while a check or a worker round-trip is outstanding; overlapping
   *  triggers skip. */
  readonly inFlight: boolean;
  /** True only while a worker round-trip is outstanding (set after the
   *  stat gate passes). The 5-minute compactor reads this alone, so a
   *  check still in its stat never suppresses a compaction turn. */
  readonly workerInFlight: boolean;
  maybePredrain(): Promise<PredrainOutcome>;
}

/** WAL frames present for a file length: 32-byte header, then one
 *  (page + 24-byte header) frame each. Short/absent files hold zero. */
export function walFrameCount(walBytes: number, pageSize: number): number {
  if (walBytes <= WAL_HEADER_BYTES) return 0;
  return Math.floor((walBytes - WAL_HEADER_BYTES) / (pageSize + WAL_FRAME_HEADER_BYTES));
}

export function createWalPredrainer(deps: WalPredrainDeps): WalPredrain {
  const walPath = `${deps.dbPath}-wal`;
  const threshold = deps.thresholdFrames ?? WAL_PREDRAIN_FRAME_THRESHOLD;
  const timeoutMs = deps.workerTimeoutMs ?? WAL_PREDRAIN_WORKER_TIMEOUT_MS;
  const statWal =
    deps.statWal ??
    (async (p: string): Promise<WalStat | null> => {
      try {
        const s = await stat(p);
        return { size: s.size, mtimeMs: s.mtimeMs };
      } catch {
        return null;
      }
    });
  const checkpointOffLoop =
    deps.checkpointOffLoop ??
    ((): Promise<WalCheckpointResult> =>
      runOneShotWorker<{ busy: number; log: number; checkpointed: number } | { error: string }, WalCheckpointResult>(
        import.meta.url,
        {
          entryFile: "./wal-predrain-worker.js",
          workerData: { dbPath: deps.dbPath },
          label: "wal-predrain worker",
          timeoutMs,
          reply: (message) => {
            if ("error" in message) throw new Error(message.error);
            return { busy: message.busy, log: message.log, checkpointed: message.checkpointed };
          },
        },
      ));

  let checking = false;
  let workerActive = false;
  let lastDrained: WalStat | null = null;

  return {
    get inFlight(): boolean {
      return checking || workerActive;
    },
    get workerInFlight(): boolean {
      return workerActive;
    },
    async maybePredrain(): Promise<PredrainOutcome> {
      if (checking || workerActive) return { kind: "skipped", reason: "in-flight" };
      checking = true;
      try {
        const current = await statWal(walPath);
        if (current === null) {
          lastDrained = null;
          return { kind: "skipped", reason: "missing-wal" };
        }
        // Sync gate over the already-awaited stat: the only main-thread work
        // in this job (everything else awaits the stat or the worker).
        // Instrumented so a future stall here names the gate.
        const gated = timeSyncSlice(
          "wal-predrain",
          "gate",
          (): "subthreshold" | "already-drained" | null => {
            if (walFrameCount(current.size, deps.pageSize) < threshold) return "subthreshold";
            if (lastDrained !== null && lastDrained.size === current.size && lastDrained.mtimeMs === current.mtimeMs) {
              return "already-drained";
            }
            return null;
          },
          deps.timing ?? {},
        );
        if (gated !== null) {
          if (gated === "subthreshold") lastDrained = null;
          return { kind: "skipped", reason: gated };
        }
        workerActive = true;
        try {
          const result = await checkpointOffLoop();
          // A negative log is the checkpoint error sentinel, never a real
          // drained WAL. Only the pre-checkpoint snapshot is marked: a
          // post-run stat could observe a writer commit that landed during
          // PASSIVE and wrongly skip that undrained state next pass.
          if (result.busy === 0 && result.log >= 0 && result.checkpointed === result.log) {
            lastDrained = current;
            return { kind: "drained", ...result };
          }
          return { kind: "partial", ...result };
        } catch (e) {
          return { kind: "failed", error: e instanceof Error ? e.message : String(e) };
        } finally {
          workerActive = false;
        }
      } finally {
        checking = false;
      }
    },
  };
}
