import { appendFileSync } from "node:fs";
import type { ClassifyResult } from "@ports/llm-client.js";
import type { GateModel } from "./gate-model.js";
import { GATE_MODEL } from "./gate-model-params.js";

export type IngestGateMode = "off" | "shadow" | "live";

export interface GateVerdict {
  /** Fitted probability that the classifier would store anything (T644); null when the gate did not run. */
  readonly score: number | null;
  readonly kind: string | null;
  readonly skip: boolean;
  readonly ms: number;
  readonly error?: string;
}

export function parseIngestGateMode(env: NodeJS.ProcessEnv = process.env): IngestGateMode {
  const v = env["NLM_INGEST_GATE"]?.trim();
  return v === "shadow" || v === "live" ? v : "off";
}

/**
 * T3333: Clef is retired, so the Clef-backed ingest gate is retired with it.
 * The factory stays (same signature) so old callers/tests compile, but the
 * judge never places a call: every verdict is fail-open (`skip: false`) with
 * a `retired` error, and the threshold still rides the fitted model params.
 * The daemon no longer constructs this gate at all (see `buildIngestGate`).
 */
export function makeClefIngestGate(_o: {
  baseUrl: string; apiKey: string; model?: GateModel; timeoutMs?: number; fetchImpl?: typeof fetch;
}): (text: string) => Promise<GateVerdict> {
  void GATE_MODEL;
  return async () => ({
    score: null,
    kind: null,
    skip: false,
    ms: 0,
    error: "clef retired",
  });
}

export function gatedClassification(label: string): ClassifyResult {
  return { label, summary: "", entities: [], decisions: [], open: [], confidence: 1, facts: [] };
}

export function appendShadowLine(
  path: string,
  l: { id: string; runtime: string; chars: number; threshold: number } & GateVerdict,
): void {
  appendFileSync(path, JSON.stringify({
    ts: new Date().toISOString(), id: l.id, runtime: l.runtime, chars: l.chars, score: l.score, kind: l.kind,
    wouldSkip: l.skip, threshold: l.threshold, ms: l.ms, ...(l.error ? { error: l.error } : {}),
  }) + "\n");
}
