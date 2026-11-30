import { PgPropertyStore } from "./pg-property-store.js";
import { PgNxtosSessionStartStore } from "./pg-nxtos-session-start-store.js";
/**
 * PgStorage — canonical Storage adapter for PostgreSQL + pgvector.
 *
 * Implements the Storage port (init/close). Adapter methods manage atomicity
 * internally via explicit BEGIN/COMMIT on a PoolClient.
 *
 * pgPool() is a deprecated escape hatch for callers not yet ported to the
 * Storage interface. Tracked for removal in #215a (PG branch).
 */

import { Pool, TypeOverrides } from "pg";
import type { Storage } from "@ports/storage.js";
import { runMigrationsPg } from "./pg-migrate.js";
import { PgEntityStore } from "./pg-entity-store.js";
import { PgFactStore } from "./pg-fact-store.js";
import { PgLearnerStore } from "./pg-learner-store.js";
import { PgSessionStore } from "./pg-session-store.js";
import { PgSignalStore } from "./pg-signal-store.js";
import { PgCodeExemplarStore } from "./pg-code-exemplar-store.js";
import { PgWorkstreamStore } from "./pg-workstream-store.js";
import { PgWritingSampleStore } from "./pg-writing-sample-store.js";
import { PgEmbeddingConfigStore } from "./pg-embedding-config.js";
import { PgSourceRegistry } from "@core/sources/source-registry.js";
import { PgClassifierSettingsStore } from "./pg-classifier-settings.js";
import { PgDreamSettingsStore } from "./pg-dream-settings.js";
import { PgEmbedderSettingsStore } from "./pg-embedder-settings.js";
import { PgProviderRegistry } from "@core/providers/provider-registry.js";
import { PgTeamTokenStore } from "@core/tenancy/team-token-store.js";

export interface PgStorageOptions {
  readonly connectionString: string;
  readonly migrationsDir: string;
  /**
   * Overrides `installScope()` for the voice lane, which stamps the scope
   * server-side rather than taking it from a caller. Tests pin it; production
   * leaves it unset (the SQLite adapter has the same seam).
   */
  readonly installScopeProvider?: () => string;
}

export class PgStorage implements Storage {
  nxtosSessionStarts?: PgNxtosSessionStartStore;
  readonly facts: PgFactStore;
  readonly properties: PgPropertyStore;
  readonly sessions: PgSessionStore;
  readonly signals: PgSignalStore;
  readonly exemplars: PgCodeExemplarStore;
  readonly writingSamples: PgWritingSampleStore;
  readonly workstreams: PgWorkstreamStore;
  readonly entities: PgEntityStore;
  readonly learners: PgLearnerStore;
  readonly embeddingConfig: PgEmbeddingConfigStore;
  readonly sources: PgSourceRegistry;
  readonly providers: PgProviderRegistry;
  readonly classifierSettings: PgClassifierSettingsStore;
  /** Daemon-wide dreaming lane settings (T1729), one stored JSON document. */
  readonly dreamSettings: PgDreamSettingsStore;
  readonly embedderSettings: PgEmbedderSettingsStore;
  readonly teamTokens: PgTeamTokenStore;
  private readonly _pool: Pool;
  private readonly _migrationsDir: string;

  private constructor(pool: Pool, migrationsDir: string, installScopeProvider?: () => string) {
    this._pool = pool;
    this._migrationsDir = migrationsDir;
    this.facts = new PgFactStore(pool);
    this.properties = new PgPropertyStore(pool);
    this.sessions = new PgSessionStore(pool);
    this.signals = new PgSignalStore(pool);
    this.exemplars = new PgCodeExemplarStore(pool);
    this.writingSamples = new PgWritingSampleStore(pool, { installScopeProvider });
    this.workstreams = new PgWorkstreamStore(pool);
    this.entities = new PgEntityStore(pool);
    this.learners = new PgLearnerStore(pool);
    this.embeddingConfig = new PgEmbeddingConfigStore(pool);
    this.sources = new PgSourceRegistry(pool);
    this.providers = new PgProviderRegistry(pool);
    this.classifierSettings = new PgClassifierSettingsStore(pool);
    this.dreamSettings = new PgDreamSettingsStore(pool);
    this.embedderSettings = new PgEmbedderSettingsStore(pool);
    this.teamTokens = new PgTeamTokenStore(pool);
  }

  static create(opts: PgStorageOptions): PgStorage {
    const types = new TypeOverrides();
    const isoParser = (val: string) => new Date(val).toISOString();
    types.setTypeParser(1184, isoParser); // TIMESTAMPTZ
    types.setTypeParser(1114, isoParser); // TIMESTAMP
    const pool = new Pool({ connectionString: opts.connectionString, types });
    return new PgStorage(pool, opts.migrationsDir, opts.installScopeProvider);
  }

  async init(): Promise<void> {
    await runMigrationsPg(this._pool, this._migrationsDir);
    const { rows } = await this._pool.query<{ allowed: boolean }>("SELECT has_table_privilege(current_user, 'nxtos_session_starts', 'INSERT') AS allowed");
    if (rows[0]?.allowed) this.nxtosSessionStarts = new PgNxtosSessionStartStore(this._pool);
    await this.embeddingConfig.load();
  }

  async close(): Promise<void> {
    await this._pool.end();
  }

  /**
   * Raw pool accessor. The #215a escape-hatch callers (registries, actions,
   * scheduler, ingest, backfill) have all been ported to the Storage port /
   * adapter methods. The one remaining caller is `nlm check-invariants`, which
   * deliberately runs backend-specific invariant SQL through `runChecksOnPg` /
   * `applyFixOnPg` — a dual-backend diagnostic API, not an un-ported leak.
   */
  pgPool(): Pool {
    return this._pool;
  }
}
