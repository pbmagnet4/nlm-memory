/**
 * T3333: one-time warning for retired environment keys. Clef was retired
 * fleet-wide; a stale NLM_CLEF_* key in an old config is ignored. The daemon
 * calls this once at startup so the config keeps booting with a single
 * explanatory line instead of failing or silently dropping the key.
 */

const RETIRED_KEYS = [
  "NLM_INGEST_GATE",
  "NLM_RELEVANCE_JUDGE",
  "NLM_RELEVANCE_JUDGE_BASE_URL",
  "NLM_RELEVANCE_JUDGE_MODEL",
  "NLM_RELEVANCE_SAMPLE",
  "NLM_RELEVANCE_THRESHOLD",
  "NLM_RELEVANCE_PHRASING",
  "NLM_RELEVANCE_CHUNK",
  "NLM_RELEVANCE_STATE",
  "NLM_RELEVANCE_DIR",
  "NLM_CLEF_BASE_URL",
  "NLM_CLEF_PATH",
  "NLM_CLEF_MODEL",
  "NLM_CLEF_API_KEY",
] as const;

let warned = false;

/** Log one warning when any retired key is set. Returns true when it warned. */
export function warnOnRetiredEnvKeysOnce(
  env: NodeJS.ProcessEnv = process.env,
  log: (msg: string) => void = console.error,
): boolean {
  if (warned) return false;
  const set = RETIRED_KEYS.filter((k) => (env[k] ?? "").trim() !== "");
  if (set.length === 0) return false;
  warned = true;
  log(`[nlm] WARN ${set.join(",")} is set but retired and ignored`);
  return true;
}

/** Test isolation: the warning is process-wide. */
export function resetRetiredEnvWarningForTests(): void {
  warned = false;
}
