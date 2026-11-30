# Team NLM Table Census (M1 artifact)

Dispositions per program spec §2: **STAMP** = carries `tenant_id NOT NULL`; **DERIVE** = keyed by a stamped parent's id, only read through it; **NEUTRAL** = tenant-free with rationale.

| Table | Disposition | Rationale / parent |
|---|---|---|
| sessions | STAMP | corpus |
| nxtos_session_starts | STAMP | metadata-only admission receipt; composite PK (tenant_id, session_id) deduplicates within each tenant |
| facts | STAMP | corpus |
| memory_properties | STAMP | canonical property catalog; explicit tenant required |
| property_overrides | STAMP | durable source/assertion corrections |
| session_properties | STAMP | session relevance evidence; source session tenant also checked |
| code_exemplars | STAMP | corpus |
| signals | STAMP | corpus |
| workstreams | STAMP | corpus |
| sources | STAMP | per-tenant registry (spec §2) |
| providers | STAMP | per-tenant registry (spec §2) |
| entities | STAMP | spec §2 — composite PK (tenant_id, canonical), Task 3 |
| entity_variants | STAMP | variant PK collides across tenants; re-keyed with entities (Task 3) |
| session_entities | STAMP | composite FK to re-keyed entities (Task 3); tenant always equals its session's |
| workstream_entities | STAMP | composite FK to re-keyed entities (Task 3) |
| markers | DERIVE | via sessions.id (ON DELETE CASCADE); read only through session joins |
| session_edges | DERIVE | both endpoints are sessions; cross-tenant edges impossible once M2 enforces writes |
| session_chunk_map | DERIVE | via sessions.id |
| session_embeddings | DERIVE | vector-path rule resolves ids against stamped sessions |
| session_embedding_chunks | DERIVE | via sessions.id |
| fact_embeddings | DERIVE | via facts.id |
| code_exemplar_embeddings | DERIVE | via code_exemplars.id |
| code_exemplars_vec | DERIVE | sqlite-vec shadow of code_exemplars |
| facts_fts | DERIVE | FTS shadow of facts; reads join tenant-filtered facts before LIMIT |
| sessions_fts | DERIVE | FTS shadow of sessions |
| sessions_fts_vocab | DERIVE | fts5vocab term counts over sessions_fts (T1770k); term/document counts only, never content, and the caller still applies the tenant filter |
| actions | DERIVE | via target session/entity rows; operator-overlay log |
| adapter_state | NEUTRAL | local ingest cursor state; hosted ingest is webhook-push (spec §8) |
| embedding_config | NEUTRAL | per-database embedder identity, not corpus content |
| classifier_settings | NEUTRAL | daemon-wide classifier tuning (one row), not corpus content |
| dream_settings | NEUTRAL | daemon-wide dreaming lane settings (T1729), one stored JSON document (one row) — the passes are one scheduler lane and POST /api/dreaming is LOCAL-hosted, so there is no per-tenant switch |
| embedder_settings | NEUTRAL | daemon-wide embedder config, one row per lane (holds an API key), not corpus content |
| schema_migrations | NEUTRAL | migration bookkeeping |
| teams | NEUTRAL | the tenancy registry itself (created in Task 2) |
| team_tokens | NEUTRAL | credential registry, keyed by team_id FK (created in Task 2) |
| fact_embed_pending | DERIVE | via facts.id (ON DELETE CASCADE); retry bookkeeping for dropped fact vectors |
| chunk_embed_pending | DERIVE | via sessions.id (ON DELETE CASCADE); retry bookkeeping for dropped session chunk vectors |
| fact_promotions | STAMP | dream-pass nomination set (T1611); tenant-scoped like facts |
| learners | STAMP | learner-evidence corpus (spec 2026-10-06) |
| enrollments | STAMP | learner-evidence corpus (spec 2026-10-06) |
| learning_events | STAMP | learner-evidence corpus (spec 2026-10-06) |
| writing_samples | STAMP | voice corpus (T2438); install_scope stamped server-side, `tenant_id` enforced in every read |
| writing_samples_vec | DERIVE | sqlite-vec shadow of writing_samples; vector-path rule resolves ids against stamped writing_samples |
| writing_sample_embeddings | DERIVE | pgvector mirror of writing_samples_vec, via writing_samples.id (ON DELETE CASCADE) |

Transient `_new` rebuild tables (`sessions_new`, `sources_new`, `actions_new`, `session_edges_new`) are excluded: they exist only inside a single migration's rebuild transaction.
