import { SqlitePropertyStore } from "./sqlite-property-store.js";
import { SqliteNxtosSessionStartStore } from "./sqlite-nxtos-session-start-store.js";
import { SqliteReadPool } from "./sqlite-read-pool.js";
import { SqliteWriteWorker } from "./sqlite-write-worker.js";
import { SqliteSemanticReader } from "./sqlite-semantic-reader.js";
import { fileBackedDbPath } from "./one-shot-worker.js";
/**
 * SqliteStorage — canonical Storage adapter for better-sqlite3 + sqlite-vec.
 *
 * Owns the connection. Builds SqliteSessionStore and SqliteFactStore over
 * that single connection so writes commit on one WAL writer (the SQLite
 * atomicity model).
 *
 * rawDb() is a deprecated escape hatch for callers that still use direct
 * better-sqlite3 — scheduler, http actions endpoints, backfill-facts,
 * source/provider registries. Tracked for removal in #215a.
 */

import type Database from "better-sqlite3";
import type { Storage } from "@ports/storage.js";
import { SqliteCodeExemplarStore } from "./sqlite-code-exemplar-store.js";
import { SqliteEmbeddingConfigStore } from "./sqlite-embedding-config.js";
import { SqliteEntityStore } from "./sqlite-entity-store.js";
import { SqliteFactStore } from "./sqlite-fact-store.js";
import { SqliteLearnerStore } from "./sqlite-learner-store.js";
import { SqliteSessionStore } from "./sqlite-session-store.js";
import { SqliteSignalStore } from "./sqlite-signal-store.js";
import { SqliteWorkstreamStore } from "./sqlite-workstream-store.js";
import { SqliteWritingSampleStore } from "./sqlite-writing-sample-store.js";
import { SourceRegistry } from "@core/sources/source-registry.js";
import { SqliteClassifierSettingsStore } from "./sqlite-classifier-settings.js";
import { SqliteDreamSettingsStore } from "./sqlite-dream-settings.js";
import { SqliteEmbedderSettingsStore } from "./sqlite-embedder-settings.js";
import { ProviderRegistry } from "@core/providers/provider-registry.js";
import { TeamTokenStore } from "@core/tenancy/team-token-store.js";

export interface SqliteStorageOptions {
  readonly dbPath: string;
  readonly migrationsDir: string;
  readonly singleWriterGuard?: boolean;
  /**
   * Overrides `installScope()` for the voice lane, which stamps the scope
   * server-side rather than taking it from a caller. Tests pin it; production
   * leaves it unset so every write carries this install's real scope id.
   */
  readonly installScopeProvider?: () => string;
}

export class SqliteStorage implements Storage {
  readonly nxtosSessionStarts: SqliteNxtosSessionStartStore;
  readonly sessions: SqliteSessionStore;
  readonly facts: SqliteFactStore;
  readonly properties: SqlitePropertyStore;
  readonly signals: SqliteSignalStore;
  readonly exemplars: SqliteCodeExemplarStore;
  readonly writingSamples: SqliteWritingSampleStore;
  readonly workstreams: SqliteWorkstreamStore;
  readonly entities: SqliteEntityStore;
  readonly learners: SqliteLearnerStore;
  readonly embeddingConfig: SqliteEmbeddingConfigStore;
  readonly sources: SourceRegistry;
  readonly providers: ProviderRegistry;
  readonly classifierSettings: SqliteClassifierSettingsStore;
  /** Daemon-wide dreaming lane settings (T1729), one stored JSON document. */
  readonly dreamSettings: SqliteDreamSettingsStore;
  readonly embedderSettings: SqliteEmbedderSettingsStore;
  readonly teamTokens: TeamTokenStore;

  private constructor(
    sessions: SqliteSessionStore,
    facts: SqliteFactStore,
    signals: SqliteSignalStore,
    exemplars: SqliteCodeExemplarStore,
    writingSamples: SqliteWritingSampleStore,
    workstreams: SqliteWorkstreamStore,
    entities: SqliteEntityStore,
    learners: SqliteLearnerStore,
    embeddingConfig: SqliteEmbeddingConfigStore,
    sources: SourceRegistry,
    providers: ProviderRegistry,
    classifierSettings: SqliteClassifierSettingsStore,
    embedderSettings: SqliteEmbedderSettingsStore,
    teamTokens: TeamTokenStore,
  ) {
    this.sessions = sessions;
    this.nxtosSessionStarts = new SqliteNxtosSessionStartStore(sessions.rawDb());
    this.facts = facts;
    this.properties = new SqlitePropertyStore(sessions.rawDb());
    this.signals = signals;
    this.exemplars = exemplars;
    this.writingSamples = writingSamples;
    this.workstreams = workstreams;
    this.entities = entities;
    this.learners = learners;
    this.embeddingConfig = embeddingConfig;
    this.sources = sources;
    this.providers = providers;
    this.classifierSettings = classifierSettings;
    // Same one-row-per-daemon pattern, over the same connection.
    this.dreamSettings = new SqliteDreamSettingsStore(sessions.rawDb());
    this.embedderSettings = embedderSettings;
    this.teamTokens = teamTokens;
  }

  static create(opts: SqliteStorageOptions): SqliteStorage {
    const sessions = new SqliteSessionStore(opts);
    const db = sessions.rawDb();
    const reader = new SqliteSemanticReader(db.name);
    sessions.semanticReader = reader;
    // T3358: pooled read-only workers for the recall/health SQL reads. Only
    // file-backed handles get a pool (`:memory:`/anonymous run inline); the
    // pool boots lazily on the first query and is closed with the storage.
    const dbPath = fileBackedDbPath(db);
    const readPool = dbPath === null ? undefined : new SqliteReadPool(dbPath);
    sessions.readPool = readPool;
    // T3401: the insertSession txn runs on a single writer worker thread so
    // the loop never blocks on disk. Lazy boot on the first write; closed
    // with the storage. Only file-backed handles get one.
    const writeWorker = dbPath === null ? undefined : new SqliteWriteWorker(dbPath, opts.migrationsDir);
    sessions.writeWorker = writeWorker;
    const facts = new SqliteFactStore(db, reader);
    facts.readPool = readPool;
    facts.writeWorker = writeWorker;
    const signals = new SqliteSignalStore(db);
    signals.writeWorker = writeWorker;
    const exemplars = new SqliteCodeExemplarStore(db);
    exemplars.writeWorker = writeWorker;
    const writingSamples = new SqliteWritingSampleStore(db, reader, { installScopeProvider: opts.installScopeProvider });
    writingSamples.writeWorker = writeWorker;
    const workstreams = new SqliteWorkstreamStore(db);
    workstreams.writeWorker = writeWorker;
    const entities = new SqliteEntityStore(db);
    const learners = new SqliteLearnerStore(db);
    learners.writeWorker = writeWorker;
    const embeddingConfig = new SqliteEmbeddingConfigStore(db);
    embeddingConfig.writeWorker = writeWorker;
    const sources = new SourceRegistry(db);
    const providers = new ProviderRegistry(db);
    const classifierSettings = new SqliteClassifierSettingsStore(db);
    const embedderSettings = new SqliteEmbedderSettingsStore(db);
    const teamTokens = new TeamTokenStore(db);
    const storage = new SqliteStorage(sessions, facts, signals, exemplars, writingSamples, workstreams, entities, learners, embeddingConfig, sources, providers, classifierSettings, embedderSettings, teamTokens);
    // T3401 follow-up: route the session-start write through the writer too.
    storage.nxtosSessionStarts.writeWorker = writeWorker;
    for (const target of [storage.sources, storage.providers, storage.teamTokens, storage.properties, storage.classifierSettings, storage.embedderSettings, storage.dreamSettings]) target.writeWorker = writeWorker;
    if (writeWorker && opts.singleWriterGuard) db.pragma("query_only = ON");
    return storage;
  }

  async init(): Promise<void> {
    // SqliteSessionStore runs migrations in its constructor today; the init
    // step warms the read pool instead, so the first recall never pays worker
    // startup inside its lane budget. Best-effort: a worker hiccup (spawn
    // error, DB-open failure, timeout on a loaded host) degrades to lazy
    // workers on first recall, never to a failed open. Reserved for backends
    // (Postgres) that need explicit init.
    try {
      await this.sessions.readPool?.warmup();
    } catch (e) {
      console.warn(`[nlm] read pool warmup failed, continuing with lazy workers: ${e instanceof Error ? e.message : String(e)}`);
    }
    // T3401 follow-up: the writer worker boots LAZILY on its first routed
    // write (enqueue spawns on demand), so read-only handles — thousands of
    // test setups, one-shot CLI reads — pay nothing. The serving daemon
    // warms it explicitly in buildStack before accepting traffic, so the
    // first production insert never pays thread startup inside its slice.
  }

  async close(): Promise<void> {
    await this.sessions.semanticReader?.close();
    await this.sessions.readPool?.close();
    await this.sessions.writeWorker?.close();
    this.sessions.close();
  }

  /**
   * @deprecated SQLite-only escape hatch for callers not yet ported to the
   * Storage interface. Tracked for removal in #215a. Do not use in new code.
   */
  rawDb(): Database.Database {
    return this.sessions.rawDb();
  }
}
