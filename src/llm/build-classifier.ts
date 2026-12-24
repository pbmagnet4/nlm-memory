/**
 * Shared classifier factory used by the CLI daemon and backfill scripts.
 * Reads NLM_CLASSIFIER / NLM_CLASSIFIER_MODEL / NLM_CLASSIFIER_BASE_URL /
 * NLM_CLASSIFIER_FALLBACK_URL / NLM_CLASSIFIER_API_KEY / NLM_OLLAMA_URL,
 * plus the tuning env vars resolved by
 * resolveClassifierTuning (NLM_CLASSIFIER_THINKING / _TIMEOUT_MS / _MAX_TOKENS);
 * persisted settings, when passed, take precedence over env.
 *
 * autoloadEnv() runs FIRST (unconditionally) so standalone scripts (backfill)
 * read the configured provider from ~/.nlm/.env before the branch decision.
 * Reading NLM_CLASSIFIER before autoload would default to ollama and silently
 * bind nothing when the real provider lives in .env (matches buildEmbedder).
 *
 * Production model: qwen3.5:4b as of 2026-06-12 (NLM task #320). Scored 74.4%
 * decision-precision vs qwen3:4b-instruct-2507-q4_K_M's 58.7% in the 2026-06-11
 * eval. Thinking defaults to off (the tuning default) to stay within the
 * classify timeout.
 * Ollama is the default to keep the daemon local-first and key-free; DeepSeek
 * is available via NLM_CLASSIFIER=deepseek for users who prioritize speed.
 * The openai provider routes classification at any OpenAI-compatible endpoint
 * (local or cloud) via NLM_CLASSIFIER_BASE_URL (+ optional NLM_CLASSIFIER_API_KEY),
 * so the heavy classify lane can run off-box instead of taxing local Ollama.
 * An optional NLM_CLASSIFIER_FALLBACK_URL names a second base for the same
 * endpoint (e.g. a Tailscale fallback beside a LAN primary); classify retries
 * once against it on network errors and HTTP 5xx from the primary.
 */

import { autoloadEnv } from "./env-autoload.js";
import { NO_STORED_SETTINGS, resolveClassifierTuning } from "@core/classifier/tuning.js";
import type { StoredClassifierSettings } from "@ports/classifier-settings-store.js";
import { ClassifierBox, type ClassifierProvider, type ClassifierResponseFormat } from "./classifier-box.js";

const VALID_RESPONSE_FORMATS = new Set<ClassifierResponseFormat>(["json_object", "json_schema", "none"]);

function parseResponseFormat(raw: string | undefined): ClassifierResponseFormat | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const norm = raw.trim().toLowerCase() as ClassifierResponseFormat;
  if (VALID_RESPONSE_FORMATS.has(norm)) return norm;
  console.error(`nlm: ignoring NLM_CLASSIFIER_RESPONSE_FORMAT=${JSON.stringify(raw)}: expected "json_object", "json_schema", or "none"`);
  return undefined;
}

export function buildClassifier(stored: StoredClassifierSettings = NO_STORED_SETTINGS): ClassifierBox {
  autoloadEnv();
  const provider = ((process.env["NLM_CLASSIFIER"] ?? "ollama").toLowerCase() as ClassifierProvider);
  const modelDefault =
    provider === "ollama" ? "qwen3.5:4b" : provider === "deepseek" ? "deepseek-v4-flash" : undefined;
  const model = process.env["NLM_CLASSIFIER_MODEL"] ?? modelDefault;
  if (!model) {
    throw new Error(
      "NLM_CLASSIFIER=openai requires NLM_CLASSIFIER_MODEL (the model id served by your endpoint), " +
        "e.g. qwen3.5-4b-mlx.",
    );
  }
  const tuning = resolveClassifierTuning(stored, process.env, (msg) => console.error(`nlm: ${msg}`));
  const responseFormat = parseResponseFormat(process.env["NLM_CLASSIFIER_RESPONSE_FORMAT"]);
  return new ClassifierBox({
    provider,
    model,
    ollamaUrl: process.env["NLM_OLLAMA_URL"] ?? "http://localhost:11434",
    ...(process.env["NLM_CLASSIFIER_BASE_URL"] ? { baseUrl: process.env["NLM_CLASSIFIER_BASE_URL"] } : {}),
    ...(process.env["NLM_CLASSIFIER_FALLBACK_URL"] ? { fallbackBaseUrl: process.env["NLM_CLASSIFIER_FALLBACK_URL"] } : {}),
    ...(process.env["NLM_CLASSIFIER_API_KEY"] ? { apiKey: process.env["NLM_CLASSIFIER_API_KEY"] } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    tuning,
  });
}
