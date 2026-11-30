/**
 * Deterministic timeout fixture for runOneShotWorker deadline coverage.
 *
 * Never replies and never exits on its own: the parent's deadline is the
 * only settlement, so the timeout path is exercised without racing a
 * native module boot or a SQLite close (the 1 ms boot-kill stress it
 * replaces was load-flaky for exactly that reason). No SQL, no imports.
 */

setInterval(() => {}, 30_000);
