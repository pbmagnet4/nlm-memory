/**
 * Canonical NLM_HOOK_PROMPT_RECALL reading — the single source of truth for
 * whether ambient per-prompt hook recall is enabled.
 *
 * Authority: the hook (`src/hook/prompt-recall-hook.ts`, mirrored in
 * `plugin/scripts/prompt-recall-hook.mjs` and `nlm/index.js`) and
 * `docs/configuration.md` ("unset = off"). Unset or empty means OFF; any set
 * value other than "off" (case-insensitive, surrounding whitespace ignored)
 * means ON — so "0"/"false"/"no" are ON. The hook, the SLO route and the
 * operator digest must all read the flag through this helper, never a
 * separate inline parser.
 */
export function promptRecallEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["NLM_HOOK_PROMPT_RECALL"]?.trim();
  if (raw === undefined || raw === "") return false;
  return raw.toLowerCase() !== "off";
}
