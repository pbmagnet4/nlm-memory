import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";

// Every tenant state file (query_log, hook-log, memo state, ...) resolves under
// NLM_STATE_ROOT, defaulting to ~/.nlm. Without this the suite writes into the
// operator's live store: one run of tests/integration/http.test.ts appended 5
// rows to the real query_log.jsonl. That pollution was diagnosed as a rogue
// overnight health prober (~800/day) and cost weeks, because the fixture query
// strings ("probe", "beacon", "smoke") look exactly like a liveness check.
// Individual tests that set NLM_QUERY_LOG still win; this is the floor.
const TEST_STATE_ROOT = mkdtempSync(join(tmpdir(), "nlm-test-state-"));

// Leave CPU capacity for other work on the shared host so tests do not time out under load.
function maxTestWorkers(): number {
  const override = process.env.VITEST_MAX_WORKERS;
  if (override !== undefined) {
    const n = Number(override);
    if (!Number.isInteger(n) || n < 1) throw new Error(`VITEST_MAX_WORKERS must be a positive integer, got "${override}"`);
    return n;
  }
  const count = cpus().length;
  const spare = count - Math.ceil(loadavg()[0]);
  return Math.min(count, Math.max(1, Math.min(spare, Math.floor(count / 2))));
}

/** Test and hook budget; above the 30s in-code worker deadlines (T3552). */
const TEST_BUDGET_MS = 60_000;

export default defineConfig({
  test: {
    maxWorkers: maxTestWorkers(),
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Imported in every worker before any test module, so an operator shell with
    // live deployment config exported (NLM_FORMAT=toon, NLM_PORT, keys) runs the
    // same suite a clean machine does. T1760.
    setupFiles: ["tests/setup/hermetic-env.ts"],
    // Storage tests boot worker threads (semantic reader T1770, read pool
    // T3358, writer T3401) that compile under tsx: milliseconds alone, 2-8s
    // each when the land gate runs the suite on a loaded host. 5s failed on
    // 2026-11-23; 15s failed five lands on different tests 12-09..12-10 (T3552).
    // One budget for tests and their hooks (warmReadPool in beforeEach boots
    // the same workers), set above the code's own 30s worker deadlines so a
    // stalled worker still fails with its own message, not a test timeout.
    // Teardown keeps vitest's default: a stuck worker teardown should not
    // stall the run longer. Override per suite only above this budget.
    testTimeout: TEST_BUDGET_MS,
    hookTimeout: TEST_BUDGET_MS,
    // Spec C: MCP recall_sessions defaults rewrite=true in production. In
    // tests the LLM stubs throw on rewriteForRecall — disable the default so
    // existing tests don't accidentally trigger the rewrite path. Individual
    // tests that want to exercise rewrite=true flip the env or set the field.
    env: {
      NLM_RECALL_REWRITE_DEFAULT: "false",
      NLM_STATE_ROOT: TEST_STATE_ROOT,
    },
    coverage: {
      provider: "v8",
      include: ["src/core/**", "src/ports/**"],
      reporter: ["text", "html"],
    },
  },
  resolve: {
    alias: {
      "@core": fileURLToPath(new URL("./src/core", import.meta.url)),
      "@ports": fileURLToPath(new URL("./src/ports", import.meta.url)),
      "@shared": fileURLToPath(new URL("./src/shared", import.meta.url)),
    },
  },
});
