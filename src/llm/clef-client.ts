/**
 * Clef is retired fleet-wide (decision model is d3; the classify lane serves
 * `litellm-classifier`). This module is a retired shim: the question/answer
 * shapes stay so persisted calibration pairs and tests keep compiling, but
 * nothing in the daemon may place a Clef call. New code uses the classifier
 * lane (`ClassifierBox.complete`) instead.
 *
 * `clefSettingsFromEnv` is kept tolerant: an old `NLM_CLEF_*` environment is
 * ignored with a one-time warning rather than crashing old configs.
 */

export type ClefQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type ClefAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities: Record<string, number>; legend: Record<string, string> };

/** Retired gateway path default — kept so old configs referencing it parse. */
export const CLEF_PATH_DEFAULT = "/clef/v1/systemone";
export const CLEF_MODEL_DEFAULT = "clef-oQ4e";

export interface ClefOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly path?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/** Clef is retired: every call fails closed with a "retired" error. */
export async function askClef(
  _state: unknown,
  _questions: Record<string, ClefQuestion>,
  _opts: ClefOptions,
): Promise<{ answers: Record<string, ClefAnswer>; ms: number }> {
  throw new Error("clef retired: the fleet decision model is d3, use the classifier lane");
}

export async function askClefOrNull(
  ...args: Parameters<typeof askClef>
): Promise<Awaited<ReturnType<typeof askClef>> | null> {
  try {
    return await askClef(...args);
  } catch {
    return null;
  }
}

export interface ClefSettings extends ClefOptions {
  readonly path: string;
  readonly model: string;
}

let warnedLegacyClef = false;

/**
 * Tolerant reader for a retired key family. Always returns null (Clef is not
 * available anywhere); when an old `NLM_CLEF_*` config is still present it
 * warns exactly once per process instead of failing the caller.
 */
export function clefSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): ClefSettings | null {
  const legacy = env["NLM_CLEF_BASE_URL"]?.trim() ?? env["NLM_CLEF_MODEL"]?.trim() ?? env["NLM_CLEF_API_KEY"]?.trim() ?? env["NLM_CLEF_PATH"]?.trim();
  if (legacy && !warnedLegacyClef) {
    warnedLegacyClef = true;
    console.error("[nlm] WARN NLM_CLEF_* is set but Clef is retired fleet-wide; ignoring it (classifier lane serves litellm-classifier)");
  }
  return null;
}

/** Test isolation: the legacy-key warning is process-wide, like the breaker. */
export function resetClefWarningForTests(): void {
  warnedLegacyClef = false;
}
