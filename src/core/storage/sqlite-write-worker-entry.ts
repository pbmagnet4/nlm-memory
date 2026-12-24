import { SqliteCodeExemplarStore } from "./sqlite-code-exemplar-store.js";
import { SqliteWritingSampleStore } from "./sqlite-writing-sample-store.js";
import { SqliteEmbeddingConfigStore } from "./sqlite-embedding-config.js";
import { recordClassified, recordFailed, recordSkipped } from "../scheduler/scan-once.js";
import { SourceRegistry } from "../sources/source-registry.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { TeamTokenStore } from "../tenancy/team-token-store.js";
import { SqlitePropertyStore } from "./sqlite-property-store.js";
import { SqliteClassifierSettingsStore } from "./sqlite-classifier-settings.js";
import { SqliteEmbedderSettingsStore } from "./sqlite-embedder-settings.js";
import { SqliteDreamSettingsStore } from "./sqlite-dream-settings.js";
import { parentPort, workerData } from "node:worker_threads";
import { undoAction, writeAction, writeActionsBatch } from "../actions/actions-log.js";
import { SqliteFactStore } from "./sqlite-fact-store.js";
import { SqliteLearnerStore } from "./sqlite-learner-store.js";
import { SqliteNxtosSessionStartStore } from "./sqlite-nxtos-session-start-store.js";
import { SqliteSessionStore } from "./sqlite-session-store.js";
import { SqliteSignalStore } from "./sqlite-signal-store.js";
import { SqliteWorkstreamStore } from "./sqlite-workstream-store.js";

/**
 * T3401 writer worker entry: owns the process's second write connection and
 * executes insertSession's atomic transaction off the loop. Runs the exact
 * same runInsertTxn code as the inline path, on its own connection;
 * SqliteSessionStore's constructor applies the same pragmas (WAL,
 * foreign_keys, 64MB cache, sqlite-vec) as the main thread's store.
 * busy_timeout is set here (and only here): this connection must wait out
 * the main connection's brief writes instead of failing with SQLITE_BUSY,
 * while the main connection stays fail-fast.
 *
 * Follow-up: the same connection also serves user-facing writes via the
 * "call" op (one writer, no contention). Each target instantiates the real
 * store class with NO writer wired, so the call runs the exact same method
 * body as the inline path — whole-method routing, not read/write splitting,
 * so check-then-act atomicity is unchanged. The per-store allowlist keeps
 * this to the routed write methods (no reads, no close/rawDb).
 */
const store = new SqliteSessionStore({
  dbPath: (workerData as { dbPath: string }).dbPath,
  migrationsDir: (workerData as { migrationsDir: string }).migrationsDir,
});
store.rawDb().pragma("busy_timeout = 30000");
const db = store.rawDb();
const factStore = new SqliteFactStore(db);
const signalStore = new SqliteSignalStore(db);
const workstreamStore = new SqliteWorkstreamStore(db);
const learnerStore = new SqliteLearnerStore(db);
const nxtosStarts = new SqliteNxtosSessionStartStore(db);

const sources = new SourceRegistry(db);

const providers = new ProviderRegistry(db);

const teamTokens = new TeamTokenStore(db);

const properties = new SqlitePropertyStore(db);

const classifierSettings = new SqliteClassifierSettingsStore(db);

const embedderSettings = new SqliteEmbedderSettingsStore(db);

const dreamSettings = new SqliteDreamSettingsStore(db);

const embeddingConfig = new SqliteEmbeddingConfigStore(db);

const exemplars = new SqliteCodeExemplarStore(db);
const writingSamples = new SqliteWritingSampleStore(db);

const CALL_ALLOWLIST: Readonly<Record<string, Readonly<Record<string, (...args: never[]) => unknown>>>> = {
  sources: {
    insert: (...args: Parameters<SourceRegistry["insert"]>) => sources.insert(...args),
    regenerateToken: (...args: Parameters<SourceRegistry["regenerateToken"]>) => sources.regenerateToken(...args),
    update: (...args: Parameters<SourceRegistry["update"]>) => sources.update(...args),
    delete: (...args: Parameters<SourceRegistry["delete"]>) => sources.delete(...args),
    seedDefaults: (...args: Parameters<SourceRegistry["seedDefaults"]>) => sources.seedDefaults(...args),
  },
  providers: {
    insert: (...args: Parameters<ProviderRegistry["insert"]>) => providers.insert(...args),
    update: (...args: Parameters<ProviderRegistry["update"]>) => providers.update(...args),
    delete: (...args: Parameters<ProviderRegistry["delete"]>) => providers.delete(...args),
    seedDefaults: (...args: Parameters<ProviderRegistry["seedDefaults"]>) => providers.seedDefaults(...args),
  },
  teamTokens: {
    insert: (...args: Parameters<TeamTokenStore["insert"]>) => teamTokens.insert(...args),
    revoke: (...args: Parameters<TeamTokenStore["revoke"]>) => teamTokens.revoke(...args),
    ensureActive: (...args: Parameters<TeamTokenStore["ensureActive"]>) => teamTokens.ensureActive(...args),
  },
  properties: {
    import: (...args: Parameters<SqlitePropertyStore["import"]>) => properties.import(...args),
  },
  classifierSettings: {
    update: (...args: Parameters<SqliteClassifierSettingsStore["update"]>) => classifierSettings.update(...args),
  },
  embedderSettings: {
    update: (...args: Parameters<SqliteEmbedderSettingsStore["update"]>) => embedderSettings.update(...args),
  },
  dreamSettings: {
    save: (...args: Parameters<SqliteDreamSettingsStore["save"]>) => dreamSettings.save(...args),
  },
  embeddingConfig: { upsertLane: (...args: Parameters<SqliteEmbeddingConfigStore["upsertLane"]>) => embeddingConfig.upsertLane(...args) },
  adapterState: {
    recordClassified: (adapter: string, path: string, session: string, size: number) => recordClassified(db, adapter, path, session, size),
    recordFailed: (adapter: string, path: string, size: number) => recordFailed(db, adapter, path, size),
    recordSkipped: (adapter: string, path: string, size: number) => recordSkipped(db, adapter, path, size),
    resetFailures: (adapter: string, path: string) => { db.prepare("UPDATE adapter_state SET failure_count = 0 WHERE adapter_name = ? AND source_path = ?").run(adapter, path); },
  },
  exemplars: {
    insert: (...args: Parameters<SqliteCodeExemplarStore["insert"]>) => exemplars.insert(...args),
    insertMany: (...args: Parameters<SqliteCodeExemplarStore["insertMany"]>) => exemplars.insertMany(...args),
    upsertEmbedding: (...args: Parameters<SqliteCodeExemplarStore["upsertEmbedding"]>) => exemplars.upsertEmbedding(...args),
    applyBucketCap: (...args: Parameters<SqliteCodeExemplarStore["applyBucketCap"]>) => exemplars.applyBucketCap(...args),
    pruneReverted: (...args: Parameters<SqliteCodeExemplarStore["pruneReverted"]>) => exemplars.pruneReverted(...args),
    setVerdict: (...args: Parameters<SqliteCodeExemplarStore["setVerdict"]>) => exemplars.setVerdict(...args),
    pruneOlderThan: (...args: Parameters<SqliteCodeExemplarStore["pruneOlderThan"]>) => exemplars.pruneOlderThan(...args),
  },
  writingSamples: {
    insert: (tenantId: string, input: Parameters<SqliteWritingSampleStore["insert"]>[1], scope: string) =>
      new SqliteWritingSampleStore(db, undefined, { installScopeProvider: () => scope }).insert(tenantId, input),
    upsertEmbedding: (...args: Parameters<SqliteWritingSampleStore["upsertEmbedding"]>) => writingSamples.upsertEmbedding(...args),
    retireByRefs: (...args: Parameters<SqliteWritingSampleStore["retireByRefs"]>) => writingSamples.retireByRefs(...args),
  },
  sessions: {
    deleteSessionChunks: (sessionId: string) => store.deleteSessionChunks(sessionId),
    deleteSession: (tenantId: string, id: string) => store.deleteSession(tenantId, id),
    insertChunkEmbedding: (...args: Parameters<SqliteSessionStore["insertChunkEmbedding"]>) => store.insertChunkEmbedding(...args),
    markChunkEmbedPending: (...args: Parameters<SqliteSessionStore["markChunkEmbedPending"]>) => store.markChunkEmbedPending(...args),
    deferChunkEmbedPending: (...args: Parameters<SqliteSessionStore["deferChunkEmbedPending"]>) => store.deferChunkEmbedPending(...args),
    clearChunkEmbedPending: (...args: Parameters<SqliteSessionStore["clearChunkEmbedPending"]>) => store.clearChunkEmbedPending(...args),
    insertFactsForSession: (tenantId: string, sessionId: string, facts: Parameters<SqliteSessionStore["insertFactsTransaction"]>[3]) => store.insertFactsTransaction(tenantId, sessionId, factStore, facts),
    markSuperseded: (tenantId: string, sessionId: string, supersededBy: string) =>
      store.markSuperseded(tenantId, sessionId, supersededBy),
    setWorkstreamBinding: (
      tenantId: string,
      sessionId: string,
      workstreamId: string | null,
      source: Parameters<SqliteSessionStore["setWorkstreamBinding"]>[3],
      confidence: number | null,
    ) => store.setWorkstreamBinding(tenantId, sessionId, workstreamId, source, confidence),
  },
  facts: {
    insert: (...args: Parameters<SqliteFactStore["insert"]>) => factStore.insert(...args),
    insertMany: (...args: Parameters<SqliteFactStore["insertMany"]>) => factStore.insertMany(...args),
    upsertEmbedding: (...args: Parameters<SqliteFactStore["upsertEmbedding"]>) => factStore.upsertEmbedding(...args),
    markSuperseded: (...args: Parameters<SqliteFactStore["markSuperseded"]>) => factStore.markSuperseded(...args),
    retire: (tenantId: string, factId: string) => factStore.retire(tenantId, factId),
  },
  signals: {
    insertMany: (...args: Parameters<SqliteSignalStore["insertMany"]>) => signalStore.insertMany(...args),
    pruneOlderThan: (...args: Parameters<SqliteSignalStore["pruneOlderThan"]>) => signalStore.pruneOlderThan(...args),
    insert: (tenantId: string, signal: Parameters<SqliteSignalStore["insert"]>[1]) =>
      signalStore.insert(tenantId, signal),
  },
  workstreams: {
    create: (...args: Parameters<SqliteWorkstreamStore["create"]>) => workstreamStore.create(...args),
    touchLastSession: (...args: Parameters<SqliteWorkstreamStore["touchLastSession"]>) => workstreamStore.touchLastSession(...args),
    upsertEntities: (...args: Parameters<SqliteWorkstreamStore["upsertEntities"]>) => workstreamStore.upsertEntities(...args),
    setLabel: (tenantId: string, id: string, label: string) => workstreamStore.setLabel(tenantId, id, label),
    setStatus: (tenantId: string, id: string, status: Parameters<SqliteWorkstreamStore["setStatus"]>[2]) =>
      workstreamStore.setStatus(tenantId, id, status),
    merge: (tenantId: string, fromId: string, intoId: string) => workstreamStore.merge(tenantId, fromId, intoId),
  },
  learners: {
    initLearner: (tenantId: string, input: Parameters<SqliteLearnerStore["initLearner"]>[1]) =>
      learnerStore.initLearner(tenantId, input),
    enroll: (tenantId: string, input: Parameters<SqliteLearnerStore["enroll"]>[1]) =>
      learnerStore.enroll(tenantId, input),
    recordEvent: (
      tenantId: string,
      learnerId: string,
      courseId: string,
      event: Parameters<SqliteLearnerStore["recordEvent"]>[3],
    ) => learnerStore.recordEvent(tenantId, learnerId, courseId, event),
    completeCourse: (tenantId: string, learnerId: string, courseId: string) =>
      learnerStore.completeCourse(tenantId, learnerId, courseId),
  },
  nxtosStarts: {
    record: (tenantId: string, sessionId: string) => nxtosStarts.record(tenantId, sessionId),
  },
  actions: {
    writeAction: (tenantId: string, input: Parameters<typeof writeAction>[2]) => writeAction(db, tenantId, input),
    writeActionsBatch: (tenantId: string, inputs: Parameters<typeof writeActionsBatch>[2]) =>
      writeActionsBatch(db, tenantId, inputs),
    undoAction: (tenantId: string, actionId: string) => undoAction(db, tenantId, actionId),
  },
};

parentPort!.on("message", async (msg: { id: number; op: string; payload?: any }) => {
  try {
    // Apply the main thread's env snapshot first: workers inherit a copy of
    // process.env at spawn, so without this a toggled lane would diverge.
    // The snapshot rides inside the payload (structured clone preserves it).
    const env = (msg.payload as { env?: Record<string, string | undefined> } | undefined)?.env;
    if (env) {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    if (msg.op === "ping") {
      parentPort!.postMessage({ id: msg.id, ok: true });
      return;
    }
    if (msg.op === "insertSession") {
      const p = msg.payload;
      store.runInsertTxn(
        p.tenantId,
        p.record,
        factStore,
        p.facts ?? null,
        p.supersedes ?? null,
        p.propertyOrigin,
        undefined,
        p.durable === true,
      );
      parentPort!.postMessage({ id: msg.id, ok: true });
      return;
    }
    if (msg.op === "call") {
      const p = msg.payload as { store: string; method: string; args: readonly unknown[] };
      const table = CALL_ALLOWLIST[p.store];
      const fn = table?.[p.method];
      if (!fn) throw new Error(`unknown writer call: ${p.store}.${p.method}`);
      const value = await fn(...(p.args as never[]));
      parentPort!.postMessage({ id: msg.id, ok: true, value });
      return;
    }
    throw new Error(`unknown write op: ${String(msg.op)}`);
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});
