/**
 * TranscriptAdapter — the port every runtime-specific reader implements.
 *
 * One adapter per AI runtime (claude-code, hermes, pi, codex, gemini, aider).
 * Adapters discover transcript files on disk and parse one into a normalized
 * SessionChunk that the classifier/ingest pipeline can hand off to the
 * SessionStore. Adapters do not touch storage; they convert "files on disk"
 * into "candidate sessions" and stop there.
 *
 * Layering: core/recall consumes Session (already-classified). This port
 * lives between raw transcripts and the classifier — invoked by the
 * Scheduler in Phase D.
 */

export interface DetectionResult {
  readonly adapterName: string;
  readonly enabled: boolean;
  readonly path: string | null;
  readonly hint: string | null;
}

export interface SessionChunk {
  readonly id: string;
  readonly runtime: string;
  readonly runtimeSessionId: string;
  readonly sourcePath: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMin: number;
  readonly turnCount: number;
  readonly byteRange: readonly [number, number];
  readonly projectDir: string;
  readonly gitBranch: string;
  readonly text: string;
  readonly label: string;
  /** Last assistant-turn model string seen in this chunk. Omitted when the transcript carries no model field. */
  readonly model?: string;
  /**
   * Raw `nlm.signal` payloads found in the transcript (Pi custom_message
   * entries). Normalized + persisted by the scheduler, decoupled from session
   * classification. Undefined for adapters that do not emit signals.
   */
  readonly signals?: ReadonlyArray<unknown>;
}

export interface DiscoverOptions {
  readonly since?: Date;
  /**
   * T3331 incremental scan: skip directories whose mtime predates `since`
   * (no entry was created or removed there, so no *new* file can hide
   * inside). Content appends to known files do not bump dir mtime (APFS
   * included), so callers must union the result with their known paths and
   * stat those unconditionally. Adapters that do not implement pruning
   * ignore the flag and keep the file-level `since` filter. Absent/false
   * preserves the exact pre-T3331 behavior (used by ingest-lag).
   */
  readonly pruneUnchangedDirs?: boolean;
}

export interface TranscriptAdapter {
  readonly name: string;
  readonly runtimeVersion: string;
  readonly transcriptKind: string;

  /** Detection: is this adapter usable on this host? */
  detect(): DetectionResult;

  /** List candidate transcript files, optionally filtered by mtime. */
  discover(options?: DiscoverOptions): Promise<ReadonlyArray<string>>;

  /** Parse one transcript into a SessionChunk, or null if it's empty/garbage. */
  parseSession(path: string): Promise<SessionChunk | null>;

  /**
   * Locate the exact source ref for a runtime session ID without a full
   * discover scan. Pinned `transcript current --session-id` uses it first:
   * adapters over multi-GB stores (muse) must not parse every other session
   * to find one. Adapters without this keep the legacy discover+parse-all
   * path. Null means this adapter holds no such session.
   */
  resolveSession?(sessionId: string): Promise<string | null>;

  /**
   * True when the runtime's user deleted this session, so its memory goes too.
   * Only for runtimes that own their session files; the others prune old
   * transcripts themselves and their memory must outlive that. Must be false
   * when the file is merely unreachable.
   */
  sourceDeleted?(source: string): Promise<boolean>;

  /**
   * For adapters whose discovered sources are not files (rows in a runtime's
   * own database). scanOnce uses it in place of statSync: `mtimeMs` drives
   * the idle gate, `size` is a change marker compared against adapter_state.
   * Null means the source is gone.
   */
  stat?(source: string): SourceStat | null;
  /**
   * T3358 batched async variant of `stat`: off-loop round-trips (chunked per
   * adapter) instead of one synchronous open per source. ingest-lag and
   * scanOnce prefer it when present. Missing keys mean gone (null). A plain
   * throw fails the whole pass (UNREADABLE / skip-all); a
   * StatManyPartialFailure reports per-chunk results with only the failed
   * chunk's sources outstanding.
   */
  statMany?(sources: ReadonlyArray<string>): Promise<ReadonlyMap<string, SourceStat | null>>;

  /**
   * Release background resources (pool workers, watchers). Adapters without
   * any hold no resources and omit it; the daemon shutdown calls it after
   * the scheduler stops and before the DB closes, and tests call it in
   * afterEach for adapters that ran a pooled read.
   */
  close?(): void | Promise<void>;
}

/**
 * Chunk-scoped statMany failure: some chunks answered, one chunk's worker
 * round-trip failed. Callers keep the partial stats, skip (and log) only the
 * failed chunk's sources this tick, and retry them next tick. Never a
 * license to stat synchronously on the loop.
 */
export class StatManyPartialFailure extends Error {
  readonly failedSources: ReadonlyArray<string>;
  readonly partial: ReadonlyMap<string, SourceStat | null>;
  constructor(
    failedSources: ReadonlyArray<string>,
    partial: ReadonlyMap<string, SourceStat | null>,
    causeText: string,
  ) {
    super(`statMany failed for ${failedSources.length} source(s) this pass: ${causeText}`);
    this.name = "StatManyPartialFailure";
    this.failedSources = failedSources;
    this.partial = partial;
  }
}

export interface SourceStat {
  readonly mtimeMs: number;
  readonly size: number;
}
