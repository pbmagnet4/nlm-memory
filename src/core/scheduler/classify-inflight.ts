/**
 * In-flight classification tracking (T1769) — actual active age at the
 * scheduler's classifyAdaptive boundary.
 *
 * The backlog/progress proxy answers "work is waiting while nothing
 * completes". This answers the sharper question: "a classification call
 * itself has been running too long". Per-call timeouts default to two
 * minutes, so an active call older than the 15-minute alert target is far
 * past any legitimate call — a genuine stall, even with other work flowing.
 *
 * Token-based and payload-free: `start()` takes no session id, path, or
 * text and returns an opaque op; `end(op)` in a `finally` always clears it.
 * Only start timestamps are stored, so snapshots and alert payloads cannot
 * leak corpus content. Simultaneous operations are robust by construction —
 * each op is an independent set member and the age reads the oldest.
 *
 * Restart semantics: the set is in-process and starts empty, so a restart
 * reports quiet. That is correct — the in-flight call died with the old
 * process. The persisted alert streak in alert-state.json survives, so an
 * armed alert stays armed (unknown, never recovered) until fresh evidence
 * arrives; see check-and-alert.ts.
 *
 * Only the scheduler daemon path is tracked (scheduler.ts wraps its
 * classifyAdaptive call). One-shot jobs that call classifyAdaptive directly
 * (reprocess, reclassify-oversized) are untracked and unchanged.
 */

export interface ClassifyInflightOp {
  readonly startedAt: number;
}

export interface ClassifyInflightSnapshot {
  /** Currently tracked operations. */
  readonly count: number;
  /** Oldest start time, or null when nothing is in flight. */
  readonly oldestStartedAt: number | null;
}

const active = new Set<ClassifyInflightOp>();

/** Track the start of one classifyAdaptive call. No payload is recorded. */
export function classifyInflightStart(nowMs: number = Date.now()): ClassifyInflightOp {
  const op: ClassifyInflightOp = { startedAt: nowMs };
  active.add(op);
  return op;
}

/** Clear one tracked call. Unknown or already-cleared ops are a no-op. */
export function classifyInflightEnd(op: ClassifyInflightOp): void {
  active.delete(op);
}

export function classifyInflightSnapshot(): ClassifyInflightSnapshot {
  if (active.size === 0) return { count: 0, oldestStartedAt: null };
  let oldest = Infinity;
  for (const op of active) {
    if (op.startedAt < oldest) oldest = op.startedAt;
  }
  return { count: active.size, oldestStartedAt: oldest };
}

export function resetClassifyInflightForTests(): void {
  active.clear();
}
