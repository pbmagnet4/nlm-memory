import type { PropertyStore } from "./property-store.js";
import type { NxtosSessionStartStore } from "./nxtos-session-start-store.js";
/**
 * Storage — top-level handle for NLM's fact + session corpus. Owns lifecycle
 * (init/close). Read and write paths use the bare .facts / .sessions handles;
 * adapters manage atomicity internally via explicit BEGIN/COMMIT on a PoolClient
 * (PG) or a single WAL writer (SQLite).
 *
 * See docs/plans/2026-05-30-factstore-storage-port.md.
 */

import type { ClassifierSettingsStore } from "./classifier-settings-store.js";
import type { DreamSettingsStore } from "./dream-settings-store.js";
import type { EmbedderSettingsStore } from "./embedder-settings-store.js";
import type { CodeExemplarStore } from "./code-exemplar-store.js";
import type { EntityStore } from "./entity-store.js";
import type { FactStore } from "./fact-store.js";
import type { LearnerStore } from "./learner-store.js";
import type { SessionStore } from "./session-store.js";
import type { SignalStore } from "./signal-store.js";
import type { WorkstreamStore } from "./workstream-store.js";
import type { WritingSampleStore } from "./writing-sample-store.js";
// Registry ports are defined alongside their adapters (the SourceRow/ProviderRow
// domain types live there); these are type-only imports.
import type { SourceRegistryPort } from "@core/sources/source-registry.js";
import type { ProviderRegistryPort } from "@core/providers/provider-registry.js";
import type { TeamTokenStorePort } from "@core/tenancy/team-token-store.js";

export interface Storage {
  readonly nxtosSessionStarts?: NxtosSessionStartStore;
  readonly properties: PropertyStore;
  readonly facts: FactStore;
  readonly sessions: SessionStore;
  readonly signals: SignalStore;
  readonly exemplars: CodeExemplarStore;
  /** Voice lane: prose the person published or approved (T2438 phase 1). */
  readonly writingSamples: WritingSampleStore;
  readonly workstreams: WorkstreamStore;
  readonly entities: EntityStore;
  /** Learner evidence (Gnos-style concept tracking; spec 2026-10-06). */
  readonly learners: LearnerStore;
  /** Transcript-source registry (claude-code/hermes/webhook/…). */
  readonly sources: SourceRegistryPort;
  /** LLM-provider registry (ollama/deepseek/openai/…). */
  readonly providers: ProviderRegistryPort;
  /** Daemon-wide classifier tuning (thinking, timeout, max tokens). */
  readonly classifierSettings: ClassifierSettingsStore;
  /** Daemon-wide dreaming lane settings (T1729): one stored JSON document. */
  readonly dreamSettings: DreamSettingsStore;
  readonly embedderSettings: EmbedderSettingsStore;
  /** Bearer-token -> team resolution (the tenancy registry itself). */
  readonly teamTokens: TeamTokenStorePort;

  /** Apply migrations / install extensions. Idempotent. */
  init(): Promise<void>;

  /** Release the underlying connection or pool. */
  close(): Promise<void>;
}
