import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse as parsePath, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, parseEnv } from "node:util";
import { DEFAULT_TEAM_ID } from "../../src/core/tenancy/default-team.js";
import { createRerankClient, rerankDocumentText } from "../../src/core/recall/rerank-client.js";
import type { RecallHit, RecallResult } from "../../src/shared/types.js";
import { loadDataset, openEmbeddingCache, withInstanceCorpus } from "../longmemeval/run-harness.js";
import { buildCitedRecallPairs } from "./lib/cited-recall-pairs.js";
import { pairedRank, recallAtCutoffs, rerankedIds } from "./lib/rerank-ab-scoring.js";

function options() {
  const { values } = parseArgs({
    options: {
      suite: { type: "string", default: "both" },
      limit: { type: "string" },
      k: { type: "string", default: "10,15,20" },
      "rerank-endpoint": { type: "string", default: "http://127.0.0.1:8349" },
      "rerank-model": { type: "string", default: "Qwen3-Reranker-4B-mxfp8" },
      "timeout-ms": { type: "string", default: "400" },
      burst: { type: "boolean", default: false },
      "burst-model": { type: "string", default: "d3-flash-oQ8e" },
      report: { type: "string" },
    },
  });
  const positiveInt = (value: string, flag: string, max = Number.MAX_SAFE_INTEGER) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`Invalid ${flag}: ${value}`);
    return n;
  };
  const suite = values.suite;
  if (suite !== "longmemeval" && suite !== "cited" && suite !== "both") {
    throw new Error("--suite must be longmemeval, cited, or both");
  }
  const k = [...new Set(values.k.split(",").map((value) => positiveInt(value, "--k", 100)))];
  const endpoint = new URL(values["rerank-endpoint"]);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) {
    throw new Error("--rerank-endpoint must be an HTTP(S) base URL without credentials, query, or fragment");
  }
  return {
    suite, k,
    limit: values.limit === undefined ? undefined : positiveInt(values.limit, "--limit"),
    poolSize: Math.max(...k),
    endpoint: endpoint.href.replace(/\/+$/, ""),
    model: values["rerank-model"],
    timeoutMs: positiveInt(values["timeout-ms"], "--timeout-ms", 2_147_483_647),
    burst: values.burst,
    burstModel: values["burst-model"],
    report: resolve(values.report ?? `reports/recall-experiments/${new Date().toISOString().slice(0, 10)}-rerank-ab.md`),
  };
}

type Options = ReturnType<typeof options>;
type DocumentMode = "summary" | "body" | "chunk";
type Candidate = RecallHit & { body?: string | null };
type Documents = Partial<Record<DocumentMode, readonly (string | null)[]>>;

function measuredReranker(opts: Options, apiKey: string | undefined) {
  let timeoutFired = false;
  const client = createRerankClient({
    ...opts,
    ...(apiKey ? { apiKey } : {}),
    fetchImpl: (url, init) => {
      init?.signal?.addEventListener("abort", () => { timeoutFired = true; }, { once: true });
      return fetch(url, init);
    },
  });
  return async (query: string, documents: string[]) => {
    timeoutFired = false;
    const started = performance.now();
    const result = await client.rerank(query, documents);
    return {
      result,
      ms: result?.ms ?? performance.now() - started,
      status: result ? "ok" as const : timeoutFired ? "timeout" as const : "error" as const,
    };
  };
}

type Rerank = ReturnType<typeof measuredReranker>;
type Score = ReturnType<typeof recallAtCutoffs>;
interface Trial {
  question: number;
  status: "ok" | "timeout" | "error" | "skipped";
  ms: number | null;
  score: Score;
  paired: ReturnType<typeof pairedRank>;
}

function evaluateSuite(opts: Options, modes: readonly DocumentMode[], rerank: Rerank) {
  const baseline: Score[] = [];
  const arms = opts.k.flatMap((k) => modes.map((mode) => ({ k, mode, trials: [] as Trial[] })));
  return {
    baseline, arms,
    async evaluate(query: string, goldIds: readonly string[], hits: readonly RecallHit[], documents: Documents) {
      const ids = hits.map((hit) => hit.id);
      baseline.push(recallAtCutoffs(ids, goldIds));
      for (const arm of arms) {
        const inputs = documents[arm.mode]?.slice(0, arm.k);
        const measurement = inputs?.length && inputs.every((input) => input !== null)
          ? await rerank(query, inputs)
          : null;
        const ranked = measurement?.result ? rerankedIds(ids, measurement.result.order) : ids;
        arm.trials.push({
          question: baseline.length,
          status: measurement?.status ?? "skipped",
          ms: measurement?.ms ?? null,
          score: recallAtCutoffs(ranked, goldIds),
          paired: pairedRank(ids, ranked, goldIds),
        });
      }
    },
  };
}

async function runLongMemEval(opts: Options, rerank: Rerank) {
  const cacheDir = process.env["LONGMEMEVAL_CACHE_DIR"] ?? join(homedir(), ".cache", "longmemeval");
  const dataset = loadDataset(join(cacheDir, "longmemeval_s_cleaned.json")).slice(0, opts.limit ?? 200);
  if (!dataset.length) throw new Error("LongMemEval dataset is empty");
  const suite = evaluateSuite(opts, ["body", "chunk"], rerank);
  const { model, cache, embedder } = await openEmbeddingCache(cacheDir);
  let embedFailures = 0;
  let matchedChunks = 0;
  try {
    for (const instance of dataset) {
      await withInstanceCorpus(instance, {
        cache, embedder, needsEmbeddings: true, classifierCache: null, inMemory: true,
      }, async (corpus) => {
        embedFailures += corpus.embedFailures;
        const { results } = await corpus.recall.search(DEFAULT_TEAM_ID, {
          query: instance.question, mode: "hybrid", limit: opts.poolSize,
        });
        const body = results.map((hit) => rerankDocumentText(
          { ...hit, body: corpus.bodyById.get(hit.id) ?? null }, "body",
        ));
        const chunk = results.map((hit, index) => {
          const text = hit.chunkIndex === undefined ? undefined : corpus.chunksById.get(hit.id)?.[hit.chunkIndex];
          if (text === undefined) return body[index] ?? null;
          matchedChunks++;
          return rerankDocumentText({ ...hit, body: text }, "body");
        });
        await suite.evaluate(instance.question, instance.answer_session_ids, results, { body, chunk });
      });
    }
  } finally {
    cache.close();
  }
  return {
    name: "longmemeval" as const,
    ...suite,
    notes: [
      `First ${dataset.length} questions, hybrid recall, body-only corpus, embedder ${model}.`,
      `Matched chunk text for ${matchedChunks} candidate hits; other chunk inputs used the body start.`,
      `Chunk embedding failures: ${embedFailures}.`,
    ],
  };
}

function readJsonLines<T>(path: string): T[] {
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });
}

function daemonReader() {
  const env = parseEnv(readFileSync(join(homedir(), ".nlm", ".env"), "utf8"));
  const token = env["NLM_MCP_TOKEN"];
  if (!token) throw new Error("NLM_MCP_TOKEN is missing from the daemon environment file");
  const port = Number(process.env["NLM_PORT"] || 3940);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid NLM_PORT");
  const base = `http://127.0.0.1:${port}`;
  return async (path: string) => fetch(base + path, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
}

async function runCited(opts: Options, rerank: Rerank) {
  const logDir = join(homedir(), ".nlm");
  const pairs = buildCitedRecallPairs(
    readJsonLines(join(logDir, "citation-log.jsonl")),
    readJsonLines(join(logDir, "query_log.jsonl")),
  );
  if (!pairs.length) throw new Error("No cited recall pairs matched the logs");
  const get = daemonReader();
  const suite = evaluateSuite(opts, ["summary", "body"], rerank);
  const cachedBodies = new Map<string, string>();
  let missingBodies = 0;
  async function candidateBody(hit: Candidate) {
    let body = hit.body?.trim() || cachedBodies.get(hit.id);
    if (!body) {
      try {
        const response = await get(`/api/session/${encodeURIComponent(hit.id)}`);
        if (response.ok) body = (await response.json() as { body?: string | null }).body?.trim().slice(0, 2000);
        else await response.body?.cancel();
      } catch {
        // Session text is optional for the body arm.
      }
    }
    if (!body) {
      missingBodies++;
      return null;
    }
    cachedBodies.set(hit.id, body.slice(0, 2000));
    return rerankDocumentText({ ...hit, body }, "body");
  }

  for (const { query, citedId } of pairs.slice(0, opts.limit)) {
    const params = new URLSearchParams({ q: query, limit: String(opts.poolSize) });
    const response = await get(`/api/recall?${params}`);
    if (!response.ok) throw new Error(`Cited recall returned HTTP ${response.status}`);
    const { results } = await response.json() as RecallResult & { results: readonly Candidate[] };
    const candidates = results.slice(0, Math.max(...opts.k));
    const summary = candidates.map((hit) => rerankDocumentText(hit, "summary"));
    const body = [];
    for (const hit of candidates) body.push(await candidateBody(hit));
    await suite.evaluate(query, [citedId], results, { summary, body });
  }
  return {
    name: "cited" as const,
    ...suite,
    notes: [
      `Matched ${pairs.length} distinct query/session pairs. For each non-backfill citation, the join selects the latest nonempty MCP query that returned the cited session in the 30 minutes through the citation time. Pairs are deduplicated and evaluated in citation order.`,
      "Selection requires the cited session to appear in the historical candidate list. R@1 measures ordering on this selected sample. The suite cannot estimate candidate recall.",
      "Read-only daemon GETs use the default recall mode. Session bodies are fetched only when absent from recall and cached in memory.",
      `Unavailable candidate bodies: ${missingBodies}. A missing body skips the affected body arm for that query.`,
    ],
  };
}

function startBurst(opts: Options, apiKey: string | undefined) {
  const controller = new AbortController();
  const { signal } = controller;
  const stats = { started: 0, completed: 0, failed: 0 };
  const runLane = async () => {
    while (!signal.aborted) {
      stats.started++;
      try {
        const response = await fetch(opts.endpoint + "/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: opts.burstModel,
            messages: [{
              role: "user",
              content: "Extract decisions, open items, and entities from this session. " +
                "The team chose weekly releases, deferred the schema migration, and asked Sam to update the deployment checklist.",
            }],
            max_tokens: 256,
          }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
          redirect: "error",
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Chat returned HTTP ${response.status}`);
        }
        await response.arrayBuffer();
        stats.completed++;
      } catch {
        if (signal.aborted) return;
        stats.failed++;
        await delay(250, undefined, { signal }).catch(() => {});
      }
    }
  };
  const lanes = [runLane(), runLane()];
  return {
    stats,
    async stop() {
      controller.abort();
      await Promise.all(lanes);
    },
  };
}

function meanRecall(scores: readonly Score[]) {
  const mean = (key: keyof Score) => scores.reduce((total, score) => total + score[key], 0) / scores.length;
  return { r1: mean("r1"), r3: mean("r3"), r5: mean("r5") };
}

function summarizeArm(arm: { k: number; mode: DocumentMode; trials: Trial[] }) {
  const timings = arm.trials.flatMap(({ ms }) => ms === null ? [] : [ms]).sort((a, b) => a - b);
  const percentile = (p: number) => timings[Math.ceil(timings.length * p) - 1] ?? null;
  const counts = { ok: 0, timeout: 0, error: 0, skipped: 0, win: 0, loss: 0, tie: 0 };
  for (const trial of arm.trials) {
    counts[trial.status]++;
    counts[trial.paired]++;
  }
  return {
    ...arm,
    recall: meanRecall(arm.trials.map(({ score }) => score)),
    counts,
    attempts: timings.length,
    p50: percentile(0.50),
    p95: percentile(0.95),
  };
}

type Suite = Awaited<ReturnType<typeof runLongMemEval | typeof runCited>>;

function summarizeSuite(suite: Suite) {
  return {
    name: suite.name,
    n: suite.baseline.length,
    notes: suite.notes,
    baseline: meanRecall(suite.baseline),
    arms: suite.arms.map(summarizeArm),
  };
}

function renderReport(opts: Options, suites: ReturnType<typeof summarizeSuite>[], warmupOk: number,
  burst: ReturnType<typeof startBurst>["stats"] | undefined) {
  const load = burst ? "burst" : "idle";
  const lines = [
    `# Recall rerank A/B · ${load}`,
    "",
    `Model: ${opts.model}. Timeout: ${opts.timeoutMs} ms. Warm-ups: ${warmupOk}/3 succeeded, excluded.`,
    `The baseline is the daemon or harness order from one retrieval of up to ${opts.poolSize} hits per query. Each arm reranks the top K and retains the remaining hits in order.`,
    "Latency uses nearest-rank percentiles across attempted reranks, including failed calls. Errors, timeouts and skips retain the baseline order.",
  ];
  if (burst) lines.push(
    `Chat load: two lanes on ${opts.burstModel}; ${burst.started} started, ${burst.completed} completed, ${burst.failed} failed. Outstanding requests were canceled at the end.`,
  );
  const percentage = (rate: number) => `${(rate * 100).toFixed(1)}%`;
  const milliseconds = (ms: number | null) => ms === null ? "—" : ms.toFixed(1);
  for (const suite of suites) {
    const cited = suite.name === "cited";
    const recallCells = ({ r1, r3, r5 }: ReturnType<typeof meanRecall>) =>
      [r1, r3, r5].map(percentage).join(" | ");
    lines.push(
      "", `## ${suite.name} (n=${suite.n})`, "", ...suite.notes, "",
      `| Arm | R@1 | R@3 | R@5 | ${cited ? "Wins / losses / ties | " : ""}p50 ms | p95 ms | Timeouts / attempts | Errors | Skipped |`,
      `| --- | ---: | ---: | ---: | ${cited ? "---: | " : ""}---: | ---: | ---: | ---: | ---: |`,
      `| Baseline | ${recallCells(suite.baseline)} | ${cited ? "— | " : ""}— | — | — | — | — |`,
    );
    for (const arm of suite.arms) {
      const { counts } = arm;
      const pairs = cited ? `${counts.win} / ${counts.loss} / ${counts.tie} | ` : "";
      lines.push(`| K=${arm.k} ${arm.mode} | ${recallCells(arm.recall)} | ${pairs}${milliseconds(arm.p50)} | ${milliseconds(arm.p95)} | ${counts.timeout} / ${arm.attempts} | ${counts.error} | ${counts.skipped} |`);
    }
  }
  return lines.join("\n") + "\n";
}

async function main() {
  const opts = options();
  const apiKey = process.env["NLM_RERANK_API_KEY"];
  const warmup = measuredReranker({ ...opts, timeoutMs: Math.max(opts.timeoutMs, 60_000) }, apiKey);
  let warmupOk = 0;
  for (let i = 0; i < 3; i++) {
    const sample = await warmup("release schedule", ["weekly releases", "database settings"]);
    if (sample.status === "ok") warmupOk++;
  }
  const rerank = measuredReranker(opts, apiKey);
  const burst = opts.burst ? startBurst(opts, apiKey) : undefined;
  const suites: Suite[] = [];
  try {
    if (opts.suite !== "cited") suites.push(await runLongMemEval(opts, rerank));
    if (opts.suite !== "longmemeval") suites.push(await runCited(opts, rerank));
  } finally {
    await burst?.stop();
  }
  const summaries = suites.map(summarizeSuite);
  const reportPath = parsePath(opts.report);
  const sidecar = join(reportPath.dir, `${reportPath.name}.json`);
  if (sidecar === opts.report) throw new Error("--report must have a non-JSON filename");
  mkdirSync(dirname(opts.report), { recursive: true });
  writeFileSync(opts.report, renderReport(opts, summaries, warmupOk, burst?.stats));
  writeFileSync(sidecar, JSON.stringify({
    options: opts,
    load: opts.burst ? "burst" : "idle",
    warmup: { attempted: 3, ok: warmupOk },
    burst: burst?.stats,
    suites: summaries,
  }, null, 2) + "\n");
  const questions = summaries.map(({ name, n }) => `${name}=${n}`).join(", ");
  console.log(`Rerank A/B (${opts.burst ? "burst" : "idle"}), ${questions} → ${opts.report}`);
}

void main().catch((error: unknown) => {
  console.error("rerank-ab:", error instanceof Error ? error.message : "unexpected error");
  process.exitCode = 1;
});
