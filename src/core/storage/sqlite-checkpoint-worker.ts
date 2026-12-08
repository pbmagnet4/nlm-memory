/**
 * T3358 checkpoint worker: runs one `wal_checkpoint(TRUNCATE)` on a
 * *separate* connection so the 5-minute compactor's fsync burst no longer
 * lands on the daemon's main JS loop (RC12: a 6.7s `wal-checkpoint` sync
 * slice stacked with FTS/embed/predrain slices into a 6.6s stall right after
 * a 43k-row prune).
 *
 * `timeout: 0` at open (not a later pragma): a checkpoint that cannot proceed
 * (pinned old reader, competing writer) reports back instead of ever blocking
 * this thread — `busy: 1` or `checkpointed < log` — and the daemon retries on
 * the next 5-minute turn while the 1000-page auto backstop stays armed. Never
 * called concurrently with the wal-predrain worker: the daemon compactor
 * skips its turn while a predrain round-trip is in flight.
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

interface CheckpointReply {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

let db: Database.Database | null = null;
let reply: CheckpointReply | { readonly error: string };
try {
  // timeout: 0 at open: a checkpoint that cannot proceed reports back
  // instead of ever blocking this thread.
  const opened = new Database(workerData.dbPath, { fileMustExist: true, timeout: 0 });
  db = opened;
  const row = opened.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as CheckpointReply;
  reply = { busy: row.busy, log: row.log, checkpointed: row.checkpointed };
} catch (e) {
  reply = { error: e instanceof Error ? e.message : String(e) };
} finally {
  try {
    db?.close();
  } catch {
    // Close is best-effort: the reply below already carries the outcome.
  }
}
parentPort!.postMessage(reply);
