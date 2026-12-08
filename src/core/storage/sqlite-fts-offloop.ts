/**
 * T3358 FTS keyword search off the event loop: the whole
 * `fts:keyword-search` read (term tokenization, vocab docfreq above the cap,
 * and the sessions_fts MATCH) runs on a one-shot read-only worker over its
 * own connection. Result shapes are identical to
 * SqliteSessionStore.keywordSearch (same SQL, same ranking); `:memory:`/anon
 * handles keep the existing inline path in the store.
 */

import { fileBackedDbPath, runOneShotWorker } from "./one-shot-worker.js";
import type Database from "better-sqlite3";
import type { KeywordNeighbor, SearchOptions } from "@ports/session-store.js";

export interface KeywordSearchOffLoopOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

type KeywordWorkerReply = { readonly neighbors: ReadonlyArray<KeywordNeighbor> } | { readonly error: string };

export interface KeywordSearchWorkerData {
  readonly dbPath: string;
  readonly tenantId: string;
  readonly query: string;
  readonly limit: number;
  readonly workstreamIds?: ReadonlyArray<string>;
  readonly includeSuperseded?: boolean;
  readonly property?: string;
}

export const KEYWORD_SEARCH_OFFLOOP_TIMEOUT_MS = 30_000;

export async function keywordSearchOffLoop(
  db: Database.Database,
  tenantId: string,
  query: string,
  limit: number,
  opts: SearchOptions | undefined,
  o: KeywordSearchOffLoopOptions = {},
): Promise<ReadonlyArray<KeywordNeighbor> | null> {
  const dbPath = fileBackedDbPath(db);
  // Null asks the caller to run its existing inline path (`:memory:`/anon a
  // second connection cannot see).
  if (dbPath === null) return null;
  const data: KeywordSearchWorkerData = {
    dbPath,
    tenantId,
    query,
    limit,
    ...(opts?.workstreamIds !== undefined ? { workstreamIds: [...opts.workstreamIds] } : {}),
    ...(opts?.includeSuperseded !== undefined ? { includeSuperseded: opts.includeSuperseded } : {}),
    ...(opts?.property !== undefined ? { property: opts.property } : {}),
  };
  return runOneShotWorker<KeywordWorkerReply, ReadonlyArray<KeywordNeighbor>>(import.meta.url, {
    entryFile: "./sqlite-fts-worker.js",
    workerData: data,
    label: "fts keyword-search worker",
    timeoutMs: o.timeoutMs ?? KEYWORD_SEARCH_OFFLOOP_TIMEOUT_MS,
    ...(o.signal ? { signal: o.signal } : {}),
    reply: (message) => {
      if ("error" in message) throw new Error(message.error);
      return message.neighbors;
    },
  });
}
