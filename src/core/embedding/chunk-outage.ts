/**
 * T3333: outage classification + breaker for the chunk-embed sweep.
 *
 * A gateway 500 storm (Nov 30–Dec 1) burned all 5 per-chunk attempts within
 * the storm window and stranded 8 chunks. Per-chunk 4xx (bad input, auth,
 * not-found, empty reply) means the provider answered and the chunk itself
 * is at fault — those keep spending attempts. Anything that means the
 * provider never answered (5xx, refused, timeout, reset, DNS, fetch failed)
 * is an outage: defer without spending attempts and let one probe decide
 * when the lane is back.
 */

export function isOutageEmbedError(err: unknown): boolean {
  let msg: string;
  if (err instanceof Error) {
    const cause = "cause" in err ? String((err as { cause?: unknown }).cause ?? "") : "";
    msg = err.message + " " + cause + " " + String(err);
  } else {
    msg = String(err);
  }
  // 5xx first: a message can carry both ("status 500 … chunk 400" never
  // happens, but a wrapped 500 under a 400 label must still read outage).
  if (/(status|http)\s*5\d\d/i.test(msg)) return true;
  if (/\b50[0-9]\b/.test(msg) && !/(status|http)\s*4\d\d/i.test(msg)) return true;
  if (/ECONNREFUSED|ETIMEDOUT|UND_ERR|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|ECONNRESET|fetch.?failed|timed.?out|timeout|network/i.test(msg)) {
    // A 4xx status is an answer, not an outage — never let a fuzzy network
    // word (e.g. "timeout" inside a bad-input message) override it.
    if (/(status|http)\s*4\d\d/i.test(msg)) return false;
    return true;
  }
  return false;
}

export interface ChunkOutageBreakerSnapshot {
  readonly state: "closed" | "open" | "half-open";
  readonly retryAt: number | null;
}

export interface ChunkOutageBreaker {
  allow(): boolean;
  success(): void;
  failure(reason: string): void;
  /**
   * Release a consumed half-open probe that reported no outcome (the sweep
   * shed or every due row was gone), so the next tick may probe again.
   * No-op unless a probe is currently held.
   */
  cancelProbe(): void;
  snapshot(): ChunkOutageBreakerSnapshot;
  reset(): void;
}

/**
 * Consecutive-outage breaker for the sweep. Opens after THRESHOLD outage
 * failures in a row; a non-outage failure (4xx) or a success closes it
 * again because the provider demonstrably answered. The sweep consults it
 * before spending any attempt and stops the batch early once the storm is
 * confirmed, so the remaining due chunks are deferred untouched.
 */
export const CHUNK_OUTAGE_THRESHOLD = 3;
export const CHUNK_OUTAGE_COOLDOWN_MS = 5 * 60_000;
export const CHUNK_OUTAGE_MAX_COOLDOWN_MS = 30 * 60_000;

export function createChunkOutageBreaker(now: () => number = () => Date.now()): ChunkOutageBreaker {
  let failures = 0;
  let cooldownMs = CHUNK_OUTAGE_COOLDOWN_MS;
  let openUntil: number | null = null;
  let probing = false;

  const state = (): ChunkOutageBreakerSnapshot["state"] => {
    if (openUntil === null) return "closed";
    return now() >= openUntil ? "half-open" : "open";
  };

  return {
    allow() {
      const s = state();
      if (s === "closed") return true;
      if (s === "half-open" && !probing) {
        probing = true;
        return true;
      }
      return false;
    },
    success() {
      failures = 0;
      cooldownMs = CHUNK_OUTAGE_COOLDOWN_MS;
      openUntil = null;
      probing = false;
    },
    failure(reason: string) {
      void reason;
      failures += 1;
      if (probing) {
        probing = false;
        cooldownMs = Math.min(cooldownMs * 2, CHUNK_OUTAGE_MAX_COOLDOWN_MS);
        openUntil = now() + cooldownMs;
      } else if (openUntil === null && failures >= CHUNK_OUTAGE_THRESHOLD) {
        openUntil = now() + cooldownMs;
      }
    },
    cancelProbe() {
      probing = false;
    },
    snapshot() {
      return { state: state(), retryAt: state() === "open" ? openUntil : null };
    },
    reset() {
      failures = 0;
      cooldownMs = CHUNK_OUTAGE_COOLDOWN_MS;
      openUntil = null;
      probing = false;
    },
  };
}

/** Process-wide chunk-sweep outage breaker: consecutive sweeps share it. */
let shared: ChunkOutageBreaker | null = null;
export function chunkOutageBreaker(): ChunkOutageBreaker {
  if (!shared) shared = createChunkOutageBreaker();
  return shared;
}
