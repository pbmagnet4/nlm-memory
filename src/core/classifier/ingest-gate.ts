import { appendFileSync } from "node:fs";
import type { ClassifyResult } from "@ports/llm-client.js";

export type IngestGateMode = "off" | "shadow" | "live";

export interface GateVerdict {
  /** Fitted probability that the classifier would store anything (T644); null when the gate did not run. */
  readonly score: number | null;
  readonly kind: string | null;
  readonly skip: boolean;
  readonly ms: number;
  readonly error?: string;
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
