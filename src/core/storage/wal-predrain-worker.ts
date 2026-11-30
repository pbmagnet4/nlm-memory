/**
 * T1770 WAL pre-drain worker: runs one PASSIVE checkpoint on a *separate*
 * connection, so the fsync burst no longer lands on the daemon's main JS
 * loop (profiled at RC8 as a 30-sample `WalDefaultHook` stack under one
 * better-sqlite3 `.run` once the WAL crosses the auto-checkpoint mark).
 *
 * PASSIVE-only with `timeout: 0` at open: a checkpoint that cannot proceed
 * (pinned old reader, competing writer) reports back instead of blocking —
 * `busy: 1` or `checkpointed < log` — and the daemon retries on a later
 * pass while the 1000-page auto backstop stays armed. Never TRUNCATE or
 * RESTART here: shrinking the file stays with the 5-minute compactor on
 * the main thread. Closing before the reply keeps teardown controlled
 * (no terminate-during-syscall), but the checkpoint itself can still hold
 * locks briefly while it runs — which is why the daemon compactor also
 * checkpoints with a zero timeout.
 */

import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";

interface PredrainReply {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

let db: Database.Database | null = null;
let reply: PredrainReply | { readonly error: string };
try {
  // timeout: 0 at open (not a later pragma): a checkpoint that cannot
  // proceed reports back instead of ever blocking this thread.
  const opened = new Database(workerData.dbPath, { fileMustExist: true, timeout: 0 });
  db = opened;
  const row = opened.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as PredrainReply;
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
