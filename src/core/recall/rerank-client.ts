import { isIPv4 } from "node:net";
import type { RecallHit } from "../../shared/types.js";

interface RerankClientOptions {
  endpoint: string;
  model: string;
  timeoutMs: number;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

interface RerankResult {
  order: number[];
  ms: number;
}

function parseOrder(answer: unknown, documentCount: number): number[] | null {
  if (!answer || typeof answer !== "object" || !("results" in answer) || !Array.isArray(answer.results)) {
    return null;
  }

  const scores = new Map<number, number>();
  for (const row of answer.results as unknown[]) {
    if (!row || typeof row !== "object" || !("index" in row) || !("relevance_score" in row)) {
      return null;
    }
    const { index, relevance_score: score } = row;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 ||
        index >= documentCount || scores.has(index) || typeof score !== "number" ||
        !Number.isFinite(score)) {
      return null;
    }
    scores.set(index, score);
  }

  const order = [...scores.entries()]
    .sort(([leftIndex, leftScore], [rightIndex, rightScore]) => rightScore - leftScore || leftIndex - rightIndex)
    .map(([index]) => index);
  for (let index = 0; index < documentCount; index++) {
    if (!scores.has(index)) order.push(index);
  }
  return order;
}

export function createRerankClient({
  endpoint, model, timeoutMs, apiKey, fetchImpl = fetch,
}: RerankClientOptions) {
  const url = `${endpoint.replace(/\/+$/, "")}/v1/rerank`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  return {
    async rerank(query: string, documents: string[]): Promise<RerankResult | null> {
      const started = performance.now();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const timeout = new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            resolve(null);
            controller.abort();
          }, timeoutMs);
        });
        const request = async () => {
          const response = await fetchImpl(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ model, query, documents }),
            redirect: "error",
            signal: controller.signal,
          });
          if (!response.ok) return null;
          const order = parseOrder(await response.json(), documents.length);
          return order === null ? null : { order, ms: performance.now() - started };
        };
        return await Promise.race([timeout, request()]);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function isLoopbackEndpoint(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === "localhost" || hostname === "[::1]" ||
      (hostname.startsWith("127.") && isIPv4(hostname));
  } catch {
    return false;
  }
}

type RerankDocument = Pick<RecallHit, "label" | "summary" | "decisions"> & { readonly body?: string | null };

export function rerankDocumentText(hit: RerankDocument, mode: "summary" | "body"): string | null {
  const parts = mode === "summary" ? [hit.label, hit.summary, ...hit.decisions] : [hit.label, hit.body];
  const text = parts.map((part) => part?.trim()).filter(Boolean).join("\n");
  return text.slice(0, 2000) || null;
}
