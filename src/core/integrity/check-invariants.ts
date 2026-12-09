/**
 * check-invariants — pure integrity check definitions.
 *
 * Each check returns a typed violation describing the problem. A clean
 * database returns an empty violations array. The SQL strings are backend-
 * agnostic where possible; per-backend runners at the bottom execute them.
 *
 * Checks:
 *   I1  no self-loop edges in session_edges for any 'kind'
 *   I2  status matches incoming edge kind: status='superseded' has an incoming
 *       'supersedes' edge; status='replaced' has an incoming 'replaces' edge
 *   I3  supersedence graph is acyclic over the union of 'supersedes' and
 *       'replaces' edges (BFS, depth-capped at 100)
 *   I4  every session_edges endpoint exists in sessions
 *   I5  at most one active fact per (subject, predicate); every superseded_by
 *       references an existing facts.id; superseded_by forms no cycle (I5c)
 *   I6  every non-null adapter_state.session_id references a sessions.id
 *   I7  every fact_embeddings row has a live (active, non-retired) parent fact
 *   I7b chunk-level ghost: every session_embedding_chunks row has a map entry
 *       (I7b-1); every session_chunk_map row references an existing session
 *       (I7b-2)
 *   I8  missing-vector share of recall-eligible facts is at most 0.5% (SQLite
 *       only; a dropped embedding leaves a fact keyword-only, T732)
 */

import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import type { Pool } from "pg";
import { guardSweep } from "../util/sweep-guard.js";
import {
  MISSING_SHARE_ALARM,
  computeFactEmbedStats,
  missingFactEmbeddingSamples,
} from "@core/facts/embed-missing.js";
import { EVENT_CLASS_PREDICATES } from "@core/facts/fact-classes.js";
import { collapses, newestFact } from "@core/storage/fact-batch.js";

export interface Violation {
  readonly id: string;
  readonly description: string;
  readonly count: number;
  readonly sampleIds: ReadonlyArray<string>;
}

// Multi-valued predicates legitimately hold parallel active facts (e.g.
// nlm-memory|stack = TypeScript AND SQLite, both simultaneously true).
// Force-superseding one copy would destroy a true fact, which is the
// #351-bug-3 trap. I5a skips subject|predicate groups whose predicate is
// in this set and instead reports them as an informational count under
// the id "I5a-mv". Entries MUST be members of PREDICATE_VOCABULARY
// (src/core/classifier/prompt.ts): predicates are coerced to that closed
// vocab before facts are written, so any other token here is inert. Add
// predicates only when parallelism is a domain invariant, not when the
// classifier merely failed to supersede (#358).
const MULTI_VALUED_PREDICATES: ReadonlySet<string> = new Set([
  "stack",
  "integration",
  "dependency",
  // Live-corpus evidence (T722): a subject legitimately carries many of each.
  "decided-on", // independent decisions per topic, never the same decision twice
  "commit", // distinct SHAs recorded at different points in time
  "branch", // a repo accumulates one branch per task
  "description", // complementary facets of one subject, not competing values
  // Event class (T737): no conflicting group of these was a true replacement.
  ...EVENT_CLASS_PREDICATES,
]);

const MV_IN = [...MULTI_VALUED_PREDICATES].map((p) => `'${p}'`).join(", ");

// ─── SQL strings (portable) ──────────────────────────────────────────────────

const SQL_I1 = `
  SELECT from_session AS bad_id
  FROM session_edges
  WHERE from_session = to_session
  LIMIT 6
`;

const SQL_I2_ORPHANED = `
  SELECT s.id AS bad_id
  FROM sessions s
  WHERE s.status = 'superseded'
    AND NOT EXISTS (
      SELECT 1 FROM session_edges e
      WHERE e.to_session = s.id AND e.kind = 'supersedes'
    )
  LIMIT 6
`;

const SQL_I2_ORPHANED_REPLACED = `
  SELECT s.id AS bad_id
  FROM sessions s
  WHERE s.status = 'replaced'
    AND NOT EXISTS (
      SELECT 1 FROM session_edges e
      WHERE e.to_session = s.id AND e.kind = 'replaces'
    )
  LIMIT 6
`;

const SQL_I4_MISSING_FROM = `
  SELECT e.from_session AS bad_id
  FROM session_edges e
  WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = e.from_session)
  LIMIT 6
`;

const SQL_I4_MISSING_TO = `
  SELECT e.to_session AS bad_id
  FROM session_edges e
  WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = e.to_session)
  LIMIT 6
`;

// One row per conflicting (tenant, subject, predicate) group — the count is the number
// of conflicts to resolve, not the number of facts involved. MIN(id) keeps the
// projection aggregate-only so PostgreSQL's GROUP BY strictness accepts it.
// Multi-valued predicates are excluded here; they are counted by SQL_I5A_MULTI_VALUED.
const SQL_I5_DUPLICATE_FACTS = `
  SELECT MIN(id) AS bad_id
  FROM facts
  WHERE superseded_by IS NULL AND retired_at IS NULL
    AND predicate NOT IN (${MV_IN})
  GROUP BY tenant_id, property_slug, subject, predicate
  HAVING COUNT(*) > 1
  LIMIT 6
`;

// One row per (subject, predicate) group in the multi-valued exemption set that
// holds more than one active fact. Count drives the informational I5a-mv report.
const SQL_I5A_MULTI_VALUED = `
  SELECT MIN(id) AS bad_id
  FROM facts
  WHERE superseded_by IS NULL AND retired_at IS NULL
    AND predicate IN (${MV_IN})
  GROUP BY subject, predicate
  HAVING COUNT(*) > 1
  LIMIT 6
`;

const SQL_I5_DANGLING_SUPERSEDED_BY = `
  SELECT f.id AS bad_id
  FROM facts f
  WHERE f.superseded_by IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM facts f2 WHERE f2.id = f.superseded_by)
  LIMIT 6
`;

const SQL_I6 = `
  SELECT a.session_id AS bad_id
  FROM adapter_state a
  WHERE a.session_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = a.session_id)
  LIMIT 6
`;

// An embedding row must have a live (active, non-retired) parent fact.
// Superseded/retired facts leave the ANN index at write time (ingest collapse,
// markSuperseded, retire, session cascade); a row here means a write path
// skipped cleanup; the NLM #351 orphan class.
//
// SQLite: fact_embeddings is a vec0 virtual table; its shadow rowids table
// (fact_embeddings_rowids, column: id) supports standard LEFT JOIN.
const SQL_I7_GHOST_SQLITE = `
  SELECT r.id AS bad_id
  FROM fact_embeddings_rowids r
  LEFT JOIN facts f ON f.id = r.id
  WHERE f.id IS NULL OR f.superseded_by IS NOT NULL OR f.retired_at IS NOT NULL
  LIMIT 6
`;

// PG: fact_embeddings is a regular table with fact_id as PK; the FK ON DELETE
// CASCADE means f.id IS NULL cannot occur, but the condition is kept symmetric.
const SQL_I7_GHOST_PG = `
  SELECT fe.fact_id AS bad_id
  FROM fact_embeddings fe
  LEFT JOIN facts f ON f.id = fe.fact_id
  WHERE f.id IS NULL OR f.superseded_by IS NOT NULL OR f.retired_at IS NOT NULL
  LIMIT 6
`;

// I7b-1: chunk vectors with no map row (vec0 has no FK; interrupted deletes
// orphan here). Uses the session_embedding_chunks_rowids shadow table for
// full-scan access: vec0 tables do not support unfiltered SELECT without a
// KNN predicate. For INTEGER PK vec0 tables the user id is the shadow rowid;
// the shadow chunk_id column is the storage block number, not the user id.
const SQL_I7B_1_GHOST_SQLITE = `
  SELECT CAST(r.rowid AS TEXT) AS bad_id
  FROM session_embedding_chunks_rowids r
  LEFT JOIN session_chunk_map m ON m.chunk_id = r.rowid
  WHERE m.chunk_id IS NULL
  LIMIT 6
`;

// I7b-2: map rows pointing at missing sessions (SQLite; FK ON DELETE CASCADE
// fires in normal operation but vec0 deletes are not atomic with the map).
const SQL_I7B_2_ORPHAN_MAP_SQLITE = `
  SELECT m.session_id AS bad_id
  FROM session_chunk_map m
  LEFT JOIN sessions s ON s.id = m.session_id
  WHERE s.id IS NULL
  LIMIT 6
`;

// PG: session_embedding_chunks.session_id and session_chunk_map both carry
// FK ON DELETE CASCADE to sessions; both checks are FK-impossible in practice
// and land as regression guards.
const SQL_I7B_1_GHOST_PG = `
  SELECT CAST(c.chunk_id AS TEXT) AS bad_id
  FROM session_embedding_chunks c
  LEFT JOIN session_chunk_map m ON m.chunk_id = c.chunk_id
  WHERE m.chunk_id IS NULL
  LIMIT 6
`;

const SQL_I7B_2_ORPHAN_MAP_PG = `
  SELECT m.session_id AS bad_id
  FROM session_chunk_map m
  LEFT JOIN sessions s ON s.id = m.session_id
  WHERE s.id IS NULL
  LIMIT 6
`;

// ─── Graph traversal — backend-agnostic ──────────────────────────────────────

export type EdgeLoader = () => ReadonlyArray<{ from_session: string; to_session: string }>;

const MAX_CYCLE_DEPTH = 100;

export function detectCycles(loadEdges: EdgeLoader): Violation | null {
  const edges = loadEdges();
  const children = new Map<string, string[]>();
  for (const { from_session, to_session } of edges) {
    const list = children.get(from_session);
    if (list) list.push(to_session);
    else children.set(from_session, [to_session]);
  }

  const cycleNodes: string[] = [];
  const visited = new Set<string>();

  for (const start of children.keys()) {
    if (visited.has(start)) continue;
    const queue: Array<{ node: string; depth: number }> = [{ node: start, depth: 0 }];
    const inPath = new Set<string>();

    while (queue.length > 0) {
      const item = queue.shift()!;
      if (item.depth > MAX_CYCLE_DEPTH) break;
      if (inPath.has(item.node)) {
        if (cycleNodes.length < 5) cycleNodes.push(item.node);
        continue;
      }
      inPath.add(item.node);
      visited.add(item.node);
      for (const child of children.get(item.node) ?? []) {
        queue.push({ node: child, depth: item.depth + 1 });
      }
    }
  }

  if (cycleNodes.length === 0) return null;
  return {
    id: "I3",
    description: "supersedence graph contains cycles",
    count: cycleNodes.length,
    sampleIds: cycleNodes.slice(0, 5),
  };
}

// ─── SQLite runner ────────────────────────────────────────────────────────────

function sqliteRows(db: Database.Database, sql: string): string[] {
  return db
    .prepare<[], { bad_id: string }>(sql)
    .all()
    .map((r) => r.bad_id);
}

function sqliteCount(db: Database.Database, sql: string): number {
  const countSql = `SELECT count(*) AS n FROM (${sql.replace(/LIMIT \d+/, "")})`;
  return (db.prepare<[], { n: number }>(countSql).get()?.n) ?? 0;
}

function buildViolation(id: string, description: string, samples: string[], count: number): Violation {
  return { id, description, count, sampleIds: samples.slice(0, 5) };
}

/**
 * Active-fact conflict counts for the eval harness: the same queries doctor
 * runs for I5a (conflicting groups, exempt predicates excluded) and I5a-mv
 * (exempt groups, informational), without the rest of the invariant sweep.
 */
export function countActiveFactConflicts(db: Database.Database): { conflicts: number; multiValuedGroups: number } {
  return {
    conflicts: sqliteCount(db, SQL_I5_DUPLICATE_FACTS),
    multiValuedGroups: sqliteCount(db, SQL_I5A_MULTI_VALUED),
  };
}

/** The (subject, predicate) groups counted by I5a, in full (the doctor query samples six). */
export function listActiveFactConflictGroups(db: Database.Database): Array<{ subject: string; predicate: string }> {
  return db
    .prepare<[], { subject: string; predicate: string }>(
      `SELECT subject, predicate FROM facts
       WHERE superseded_by IS NULL AND retired_at IS NULL AND predicate NOT IN (${MV_IN})
       GROUP BY tenant_id, property_slug, subject, predicate HAVING COUNT(*) > 1`,
    )
    .all();
}

export function runChecksOnSqlite(db: Database.Database): ReadonlyArray<Violation> {
  const violations: Violation[] = [];

  // I1
  const i1Samples = sqliteRows(db, SQL_I1);
  if (i1Samples.length > 0) {
    const count = sqliteCount(db, SQL_I1);
    violations.push(buildViolation("I1", "self-loop edges in session_edges", i1Samples, count));
  }

  // I2
  const i2Samples = sqliteRows(db, SQL_I2_ORPHANED);
  if (i2Samples.length > 0) {
    const count = sqliteCount(db, SQL_I2_ORPHANED);
    violations.push(buildViolation("I2", "sessions marked superseded with no incoming supersedes edge", i2Samples, count));
  }
  const i2ReplacedSamples = sqliteRows(db, SQL_I2_ORPHANED_REPLACED);
  if (i2ReplacedSamples.length > 0) {
    const count = sqliteCount(db, SQL_I2_ORPHANED_REPLACED);
    violations.push(buildViolation("I2r", "sessions marked replaced with no incoming replaces edge", i2ReplacedSamples, count));
  }

  // I3
  const i3 = detectCycles(() =>
    db
      .prepare<[], { from_session: string; to_session: string }>(
        "SELECT from_session, to_session FROM session_edges WHERE kind IN ('supersedes', 'replaces')",
      )
      .all(),
  );
  if (i3) violations.push(i3);

  // I4
  const i4FromSamples = sqliteRows(db, SQL_I4_MISSING_FROM);
  const i4ToSamples = sqliteRows(db, SQL_I4_MISSING_TO);
  const i4All = [...new Set([...i4FromSamples, ...i4ToSamples])];
  if (i4All.length > 0) {
    const countFrom = sqliteCount(db, SQL_I4_MISSING_FROM);
    const countTo = sqliteCount(db, SQL_I4_MISSING_TO);
    violations.push(buildViolation("I4", "session_edges reference session ids not in sessions table", i4All, countFrom + countTo));
  }

  // I5
  const i5DupSamples = sqliteRows(db, SQL_I5_DUPLICATE_FACTS);
  if (i5DupSamples.length > 0) {
    const count = sqliteCount(db, SQL_I5_DUPLICATE_FACTS);
    violations.push(buildViolation("I5a", "multiple active facts for same (subject, predicate)", i5DupSamples, count));
  }
  // I5a-mv: informational count of multi-valued predicate groups (not violations).
  const i5aMvCount = sqliteCount(db, SQL_I5A_MULTI_VALUED);
  if (i5aMvCount > 0) {
    violations.push(buildViolation(
      "I5a-mv",
      `multi-valued predicate groups exempted from I5a (${[...MULTI_VALUED_PREDICATES].join(", ")})`,
      [],
      i5aMvCount,
    ));
  }
  const i5DangleSamples = sqliteRows(db, SQL_I5_DANGLING_SUPERSEDED_BY);
  if (i5DangleSamples.length > 0) {
    const count = sqliteCount(db, SQL_I5_DANGLING_SUPERSEDED_BY);
    violations.push(buildViolation("I5b", "facts.superseded_by references non-existent facts.id", i5DangleSamples, count));
  }

  // I5c — facts.superseded_by is a functional graph; a cycle traps every fact in
  // it as recall-ineligible forever (both copies have a non-null superseded_by).
  const i5cCycle = detectCycles(() =>
    db
      .prepare<[], { from_session: string; to_session: string }>(
        "SELECT id AS from_session, superseded_by AS to_session FROM facts WHERE superseded_by IS NOT NULL",
      )
      .all(),
  );
  if (i5cCycle) {
    violations.push({ ...i5cCycle, id: "I5c", description: "facts.superseded_by forms a cycle" });
  }

  // I6
  const i6Samples = sqliteRows(db, SQL_I6);
  if (i6Samples.length > 0) {
    const count = sqliteCount(db, SQL_I6);
    violations.push(buildViolation("I6", "adapter_state.session_id references non-existent sessions.id", i6Samples, count));
  }

  // I7
  const i7Samples = sqliteRows(db, SQL_I7_GHOST_SQLITE);
  if (i7Samples.length > 0) {
    const count = sqliteCount(db, SQL_I7_GHOST_SQLITE);
    violations.push(buildViolation("I7", "fact embedding without a live parent fact", i7Samples, count));
  }

  // I7b-1
  const i7b1Samples = sqliteRows(db, SQL_I7B_1_GHOST_SQLITE);
  if (i7b1Samples.length > 0) {
    const count = sqliteCount(db, SQL_I7B_1_GHOST_SQLITE);
    violations.push(buildViolation("I7b-1", "chunk embedding without a map entry", i7b1Samples, count));
  }

  // I7b-2
  const i7b2Samples = sqliteRows(db, SQL_I7B_2_ORPHAN_MAP_SQLITE);
  if (i7b2Samples.length > 0) {
    const count = sqliteCount(db, SQL_I7B_2_ORPHAN_MAP_SQLITE);
    violations.push(buildViolation("I7b-2", "session_chunk_map references non-existent session", i7b2Samples, count));
  }

  // I8
  const i8 = computeFactEmbedStats(db);
  if (i8.missingShare > MISSING_SHARE_ALARM) {
    violations.push(buildViolation(
      "I8",
      `${i8.missing} of ${i8.active} active facts (${(i8.missingShare * 100).toFixed(2)}%) have no embedding; threshold ${MISSING_SHARE_ALARM * 100}%`,
      missingFactEmbeddingSamples(db),
      i8.missing,
    ));
  }

  return violations;
}

// ─── PostgreSQL runner ────────────────────────────────────────────────────────

async function pgRows(pool: Pool, sql: string): Promise<string[]> {
  const stripped = sql.replace(/LIMIT \d+/, "LIMIT 6");
  const result = await pool.query<{ bad_id: string }>(stripped);
  return result.rows.map((r) => r.bad_id);
}

async function pgCount(pool: Pool, sql: string): Promise<number> {
  const countSql = `SELECT count(*) AS n FROM (${sql.replace(/LIMIT \d+/, "")}) AS sub`;
  const result = await pool.query<{ n: string }>(countSql);
  return Number.parseInt(result.rows[0]?.n ?? "0", 10);
}

export async function runChecksOnPg(pool: Pool): Promise<ReadonlyArray<Violation>> {
  const violations: Violation[] = [];

  // I1
  const i1Samples = await pgRows(pool, SQL_I1);
  if (i1Samples.length > 0) {
    const count = await pgCount(pool, SQL_I1);
    violations.push(buildViolation("I1", "self-loop edges in session_edges", i1Samples, count));
  }

  // I2
  const i2Samples = await pgRows(pool, SQL_I2_ORPHANED);
  if (i2Samples.length > 0) {
    const count = await pgCount(pool, SQL_I2_ORPHANED);
    violations.push(buildViolation("I2", "sessions marked superseded with no incoming supersedes edge", i2Samples, count));
  }
  const i2ReplacedSamples = await pgRows(pool, SQL_I2_ORPHANED_REPLACED);
  if (i2ReplacedSamples.length > 0) {
    const count = await pgCount(pool, SQL_I2_ORPHANED_REPLACED);
    violations.push(buildViolation("I2r", "sessions marked replaced with no incoming replaces edge", i2ReplacedSamples, count));
  }

  // I3
  const edgeResult = await pool.query<{ from_session: string; to_session: string }>(
    "SELECT from_session, to_session FROM session_edges WHERE kind IN ('supersedes', 'replaces')",
  );
  const i3 = detectCycles(() => edgeResult.rows);
  if (i3) violations.push(i3);

  // I4
  const [i4FromSamples, i4ToSamples] = await Promise.all([
    pgRows(pool, SQL_I4_MISSING_FROM),
    pgRows(pool, SQL_I4_MISSING_TO),
  ]);
  const i4All = [...new Set([...i4FromSamples, ...i4ToSamples])];
  if (i4All.length > 0) {
    const [countFrom, countTo] = await Promise.all([
      pgCount(pool, SQL_I4_MISSING_FROM),
      pgCount(pool, SQL_I4_MISSING_TO),
    ]);
    violations.push(buildViolation("I4", "session_edges reference session ids not in sessions table", i4All, countFrom + countTo));
  }

  // I5
  const [i5DupSamples, i5DangleSamples] = await Promise.all([
    pgRows(pool, SQL_I5_DUPLICATE_FACTS),
    pgRows(pool, SQL_I5_DANGLING_SUPERSEDED_BY),
  ]);
  if (i5DupSamples.length > 0) {
    const count = await pgCount(pool, SQL_I5_DUPLICATE_FACTS);
    violations.push(buildViolation("I5a", "multiple active facts for same (subject, predicate)", i5DupSamples, count));
  }
  // I5a-mv: informational count of multi-valued predicate groups (not violations).
  const i5aMvCount = await pgCount(pool, SQL_I5A_MULTI_VALUED);
  if (i5aMvCount > 0) {
    violations.push(buildViolation(
      "I5a-mv",
      `multi-valued predicate groups exempted from I5a (${[...MULTI_VALUED_PREDICATES].join(", ")})`,
      [],
      i5aMvCount,
    ));
  }
  if (i5DangleSamples.length > 0) {
    const count = await pgCount(pool, SQL_I5_DANGLING_SUPERSEDED_BY);
    violations.push(buildViolation("I5b", "facts.superseded_by references non-existent facts.id", i5DangleSamples, count));
  }

  // I5c — fact supersedence cycle (see SQLite runner).
  const factEdges = await pool.query<{ from_session: string; to_session: string }>(
    "SELECT id AS from_session, superseded_by AS to_session FROM facts WHERE superseded_by IS NOT NULL",
  );
  const i5cCycle = detectCycles(() => factEdges.rows);
  if (i5cCycle) {
    violations.push({ ...i5cCycle, id: "I5c", description: "facts.superseded_by forms a cycle" });
  }

  // I6
  const i6Samples = await pgRows(pool, SQL_I6);
  if (i6Samples.length > 0) {
    const count = await pgCount(pool, SQL_I6);
    violations.push(buildViolation("I6", "adapter_state.session_id references non-existent sessions.id", i6Samples, count));
  }

  // I7
  const i7Samples = await pgRows(pool, SQL_I7_GHOST_PG);
  if (i7Samples.length > 0) {
    const count = await pgCount(pool, SQL_I7_GHOST_PG);
    violations.push(buildViolation("I7", "fact embedding without a live parent fact", i7Samples, count));
  }

  // I7b-1
  const i7b1Samples = await pgRows(pool, SQL_I7B_1_GHOST_PG);
  if (i7b1Samples.length > 0) {
    const count = await pgCount(pool, SQL_I7B_1_GHOST_PG);
    violations.push(buildViolation("I7b-1", "chunk embedding without a map entry", i7b1Samples, count));
  }

  // I7b-2
  const i7b2Samples = await pgRows(pool, SQL_I7B_2_ORPHAN_MAP_PG);
  if (i7b2Samples.length > 0) {
    const count = await pgCount(pool, SQL_I7B_2_ORPHAN_MAP_PG);
    violations.push(buildViolation("I7b-2", "session_chunk_map references non-existent session", i7b2Samples, count));
  }

  return violations;
}

// ─── Cheap subset (I1 + I2 + I6) for scheduled watchdog ─────────────────────

export function runCheapChecksOnSqlite(db: Database.Database): ReadonlyArray<Violation> {
  const violations: Violation[] = [];

  const i1Samples = sqliteRows(db, SQL_I1);
  if (i1Samples.length > 0) {
    violations.push(buildViolation("I1", "self-loop edges in session_edges", i1Samples, sqliteCount(db, SQL_I1)));
  }

  const i2Samples = sqliteRows(db, SQL_I2_ORPHANED);
  if (i2Samples.length > 0) {
    violations.push(buildViolation("I2", "sessions marked superseded with no incoming supersedes edge", i2Samples, sqliteCount(db, SQL_I2_ORPHANED)));
  }
  const i2ReplacedSamples = sqliteRows(db, SQL_I2_ORPHANED_REPLACED);
  if (i2ReplacedSamples.length > 0) {
    violations.push(buildViolation("I2r", "sessions marked replaced with no incoming replaces edge", i2ReplacedSamples, sqliteCount(db, SQL_I2_ORPHANED_REPLACED)));
  }

  const i6Samples = sqliteRows(db, SQL_I6);
  if (i6Samples.length > 0) {
    violations.push(buildViolation("I6", "adapter_state.session_id references non-existent sessions.id", i6Samples, sqliteCount(db, SQL_I6)));
  }

  // I7: LEFT JOIN over fact_embeddings is index-only; within the cheap budget.
  const i7Samples = sqliteRows(db, SQL_I7_GHOST_SQLITE);
  if (i7Samples.length > 0) {
    violations.push(buildViolation("I7", "fact embedding without a live parent fact", i7Samples, sqliteCount(db, SQL_I7_GHOST_SQLITE)));
  }

  // I7b-1
  const i7b1CheapSamples = sqliteRows(db, SQL_I7B_1_GHOST_SQLITE);
  if (i7b1CheapSamples.length > 0) {
    violations.push(buildViolation("I7b-1", "chunk embedding without a map entry", i7b1CheapSamples, sqliteCount(db, SQL_I7B_1_GHOST_SQLITE)));
  }

  // I7b-2
  const i7b2CheapSamples = sqliteRows(db, SQL_I7B_2_ORPHAN_MAP_SQLITE);
  if (i7b2CheapSamples.length > 0) {
    violations.push(buildViolation("I7b-2", "session_chunk_map references non-existent session", i7b2CheapSamples, sqliteCount(db, SQL_I7B_2_ORPHAN_MAP_SQLITE)));
  }

  return violations;
}

export async function runCheapChecksOnPg(pool: Pool): Promise<ReadonlyArray<Violation>> {
  const violations: Violation[] = [];

  const [i1, i2, i2r, i6, i7, i7b1, i7b2] = await Promise.all([
    pgRows(pool, SQL_I1),
    pgRows(pool, SQL_I2_ORPHANED),
    pgRows(pool, SQL_I2_ORPHANED_REPLACED),
    pgRows(pool, SQL_I6),
    pgRows(pool, SQL_I7_GHOST_PG),
    pgRows(pool, SQL_I7B_1_GHOST_PG),
    pgRows(pool, SQL_I7B_2_ORPHAN_MAP_PG),
  ]);

  if (i1.length > 0) {
    violations.push(buildViolation("I1", "self-loop edges in session_edges", i1, await pgCount(pool, SQL_I1)));
  }
  if (i2.length > 0) {
    violations.push(buildViolation("I2", "sessions marked superseded with no incoming supersedes edge", i2, await pgCount(pool, SQL_I2_ORPHANED)));
  }
  if (i2r.length > 0) {
    violations.push(buildViolation("I2r", "sessions marked replaced with no incoming replaces edge", i2r, await pgCount(pool, SQL_I2_ORPHANED_REPLACED)));
  }
  if (i6.length > 0) {
    violations.push(buildViolation("I6", "adapter_state.session_id references non-existent sessions.id", i6, await pgCount(pool, SQL_I6)));
  }
  if (i7.length > 0) {
    violations.push(buildViolation("I7", "fact embedding without a live parent fact", i7, await pgCount(pool, SQL_I7_GHOST_PG)));
  }
  if (i7b1.length > 0) {
    violations.push(buildViolation("I7b-1", "chunk embedding without a map entry", i7b1, await pgCount(pool, SQL_I7B_1_GHOST_PG)));
  }
  if (i7b2.length > 0) {
    violations.push(buildViolation("I7b-2", "session_chunk_map references non-existent session", i7b2, await pgCount(pool, SQL_I7B_2_ORPHAN_MAP_PG)));
  }

  return violations;
}

// ─── --fix: mechanically safe repairs ────────────────────────────────────────

// I5a repair candidates: active, unattributed, non-operator facts outside the
// multi-valued and event-class predicates. These are the groups the property
// associations regression left conflicting; an operator-unassigned fact is a
// deliberate decision and is never touched.
const SQL_I5A_REPAIR_CANDIDATES = `
  SELECT id, tenant_id, subject, predicate
  FROM facts
  WHERE superseded_by IS NULL AND retired_at IS NULL
    AND property_slug IS NULL
    AND (property_source IS NULL OR property_source <> 'operator')
    AND predicate NOT IN (${MV_IN})
  ORDER BY tenant_id, subject, predicate, created_at, id
`;

interface RepairCandidate { readonly id: string; readonly tenant_id: string; readonly subject: string; readonly predicate: string }

export interface ConflictRepair {
  readonly tenantId: string;
  readonly subject: string;
  readonly predicate: string;
  readonly keptId: string;
  readonly supersededIds: ReadonlyArray<string>;
}

/** Candidates arrive ordered oldest-first within each group; the newest is kept. */
function planConflictRepairs(rows: ReadonlyArray<RepairCandidate>): ConflictRepair[] {
  const groups = new Map<string, RepairCandidate[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.tenant_id, row.subject, row.predicate]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()].filter((g) => g.length > 1).map((g) => ({
    tenantId: g[0]!.tenant_id,
    subject: g[0]!.subject,
    predicate: g[0]!.predicate,
    keptId: g[g.length - 1]!.id,
    supersededIds: g.slice(0, -1).map((r) => r.id),
  }));
}

export function planConflictRepairsOnSqlite(db: Database.Database): ConflictRepair[] {
  return planConflictRepairs(db.prepare<[], RepairCandidate>(SQL_I5A_REPAIR_CANDIDATES).all());
}

export async function planConflictRepairsOnPg(pool: Pool): Promise<ConflictRepair[]> {
  return planConflictRepairs((await pool.query<RepairCandidate>(SQL_I5A_REPAIR_CANDIDATES)).rows);
}

// I5b repair candidates: every dangling fact (superseded_by names no fact) plus
// the active facts sharing its (tenant, slug, subject, predicate) key.
const SQL_I5B_REPAIR_CANDIDATES = `
  SELECT f.id, f.tenant_id, f.subject, f.predicate, f.property_slug, f.property_source, f.created_at,
         CASE WHEN f.superseded_by IS NULL THEN 0 ELSE 1 END AS dangling
  FROM facts f
  WHERE f.retired_at IS NULL
    AND (f.superseded_by IS NULL OR NOT EXISTS (SELECT 1 FROM facts p WHERE p.id = f.superseded_by))
    AND EXISTS (
      SELECT 1 FROM facts d
      WHERE d.superseded_by IS NOT NULL AND d.retired_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM facts p WHERE p.id = d.superseded_by)
        AND d.tenant_id = f.tenant_id AND d.subject = f.subject AND d.predicate = f.predicate
        AND COALESCE(d.property_slug, '') = COALESCE(f.property_slug, ''))
  ORDER BY f.tenant_id, f.subject, f.predicate, f.id
`;

interface DanglingCandidate extends RepairCandidate {
  readonly property_slug: string | null;
  readonly property_source: string | null;
  readonly created_at: string | Date;
  readonly dangling: number;
}

export interface DanglingRepair {
  readonly factId: string;
  readonly tenantId: string;
  readonly subject: string;
  readonly predicate: string;
  /** The fact it is now superseded by, or null when it is the newest and returns to active. */
  readonly supersededBy: string | null;
  /** Older active facts of the same key superseded because this one returns to active. */
  readonly alsoSuperseded: ReadonlyArray<string>;
}

/**
 * A dangling pointer is re-evaluated like an ingest collapse: among the key's
 * facts the newest stays active and the others sit under it. Parallel
 * (multi-valued) and operator-unassigned facts only return to active.
 */
function planDanglingRepairs(rows: ReadonlyArray<DanglingCandidate>): DanglingRepair[] {
  const groups = new Map<string, DanglingCandidate[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.tenant_id, row.property_slug, row.subject, row.predicate]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const repairs: DanglingRepair[] = [];
  for (const group of groups.values()) {
    const head = group[0]!;
    const base = { tenantId: head.tenant_id, subject: head.subject, predicate: head.predicate };
    const unassigned = (r: DanglingCandidate): boolean => r.property_slug === null && r.property_source === "operator";
    const members = group.filter((r) => !unassigned(r));
    const collapsible = !MULTI_VALUED_PREDICATES.has(head.predicate) && collapses(head.predicate, head.property_slug, null);
    const winner = collapsible && members.length > 0 ? newestFact(members) : undefined;
    for (const d of group.filter((r) => r.dangling === 1)) {
      const isWinner = winner === undefined || unassigned(d) || d.id === winner.id;
      repairs.push({
        ...base,
        factId: d.id,
        supersededBy: isWinner ? null : winner.id,
        alsoSuperseded: winner !== undefined && d.id === winner.id ? members.filter((r) => r.dangling === 0).map((r) => r.id) : [],
      });
    }
  }
  return repairs;
}

export function planDanglingRepairsOnSqlite(db: Database.Database): DanglingRepair[] {
  return planDanglingRepairs(db.prepare<[], DanglingCandidate>(SQL_I5B_REPAIR_CANDIDATES).all());
}

export async function planDanglingRepairsOnPg(pool: Pool): Promise<DanglingRepair[]> {
  return planDanglingRepairs((await pool.query<DanglingCandidate>(SQL_I5B_REPAIR_CANDIDATES)).rows);
}

/**
 * T3331 stale adapter_state row: a source whose transcript file AND
 * containing directory are both gone — the source tree moved away (e.g. the
 * prior-workstation checkout: 1,956 failure rows plus ~14k ingested rows for
 * the old project-slug prefix on 2026-12-07). A bare deleted file keeps its
 * row (a recreated transcript resumes instead of re-ingesting); only rows
 * whose whole tree is gone are pruned.
 */
export interface StaleAdapterStateRow {
  readonly adapterName: string;
  readonly sourcePath: string;
}

const SQL_STALE_ADAPTER_STATE = `
  SELECT adapter_name, source_path
  FROM adapter_state
`;

/** One enabled registry source a state row can belong to. */
export interface StalePruneSource {
  /** adapter_state.adapter_name served (`jsonl:<name>` for generic sources). */
  readonly adapterName: string;
  /** sources.path_or_url. */
  readonly root: string;
}

/**
 * Map registry rows to prune sources: enabled rows with a path only.
 * `jsonl-generic` sources serve adapter names of the form `jsonl:<name>`.
 */
export function stalePruneSources(
  rows: ReadonlyArray<{ kind: string; name: string; pathOrUrl: string | null; enabled: boolean }>,
): StalePruneSource[] {
  return rows
    .filter((s) => s.enabled && s.pathOrUrl)
    .map((s) => ({
      adapterName: s.kind === "jsonl-generic" ? `jsonl:${s.name}` : s.kind,
      root: s.pathOrUrl as string,
    }));
}

export type StalePruneSkipReason = "root-unavailable" | "claimed" | "over-cap" | "sources-unavailable";

export interface StalePruneSkip {
  /** Source root or orphan old root this decision covers. */
  readonly root: string;
  readonly reason: StalePruneSkipReason;
  /** Human line for doctor output. */
  readonly detail: string;
  /** Candidate rows left in place by this decision. */
  readonly rows: number;
}

export interface StalePrunePlan {
  readonly prunable: StaleAdapterStateRow[];
  readonly skipped: StalePruneSkip[];
}

export interface StalePruneOptions {
  /** Enabled registry sources; rows matching none are treated as orphans. */
  readonly sources: ReadonlyArray<StalePruneSource>;
  /**
   * False when the registry could not be read: plan nothing and report the
   * skip. Fail closed — with no roots the root-unavailable and claimed
   * guards are vacuous, and only the cap (bypassable by flag) would stand
   * between a transient registry error and mass deletion.
   */
  readonly sourcesAvailable?: boolean;
  /** `--prune-stale-all`: bypass the per-source share cap. */
  readonly pruneStaleAll?: boolean;
  /** Max prunable share of a source's rows without the flag. Default 0.5. */
  readonly maxShare?: number;
  readonly pathExists?: (p: string) => boolean;
  readonly pathReadable?: (p: string) => boolean;
}

/** Per-source prune cap: past this share of a source's rows, a run without
 * `--prune-stale-all` reports and skips the source instead of pruning it. */
export const STALE_PRUNE_MAX_SHARE = 0.5;

function defaultPathReadable(p: string): boolean {
  try {
    accessSync(p, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** A state path belongs to a root when it is the root or lives under it;
 * `::` covers DB-keyed sources (`<dbPath>::<sessionId>`). */
function inSourceRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}::`);
}

/** Highest missing ancestor: the "old root" of a tree that moved away. */
function oldestMissingAncestor(path: string, exists: (p: string) => boolean): string {
  let cur = dirname(path);
  let oldest = cur;
  while (!exists(cur)) {
    oldest = cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return oldest;
}

/**
 * Split a state path into the filesystem object whose existence decides
 * staleness. DB-keyed adapters (`<dbPath>::<sessionId>`) address rows inside
 * a database file: the key itself never exists on disk, so the DB part is
 * tested instead — a missing DB means every row under it is stale, while a
 * live DB keeps its rows regardless of what the key string looks like.
 */
function staleParts(sourcePath: string): { file: string; dir: string; keyed: boolean } {
  const keyAt = sourcePath.lastIndexOf("::");
  const file = keyAt >= 0 ? sourcePath.slice(0, keyAt) : sourcePath;
  return { file, dir: dirname(file), keyed: keyAt >= 0 };
}

function filterStaleAdapterState(
  rows: ReadonlyArray<{ adapter_name: string; source_path: string }>,
  pathExists: (p: string) => boolean = existsSync,
): Array<{ adapter_name: string; source_path: string }> {
  return rows.filter((r) => {
    const { file, dir, keyed } = staleParts(r.source_path);
    if (!pathExists(file)) {
      // DB-keyed rows name no directory of their own: the DB file is the
      // whole story. Plain files additionally require their directory gone,
      // so a bare deleted transcript keeps its row and resumes on return.
      return keyed || !pathExists(dir);
    }
    return false;
  });
}

export function planStaleAdapterStatePrune(
  db: Database.Database,
  opts: StalePruneOptions,
): StalePrunePlan {
  return planStaleAdapterStatePruneForRows(
    db.prepare<[], { adapter_name: string; source_path: string }>(SQL_STALE_ADAPTER_STATE).all(),
    opts,
  );
}

export async function planStaleAdapterStatePruneOnPg(
  pool: Pool,
  opts: StalePruneOptions,
): Promise<StalePrunePlan> {
  return planStaleAdapterStatePruneForRows(
    (await pool.query<{ adapter_name: string; source_path: string }>(SQL_STALE_ADAPTER_STATE)).rows,
    opts,
  );
}

function planStaleAdapterStatePruneForRows(
  rows: ReadonlyArray<{ adapter_name: string; source_path: string }>,
  opts: StalePruneOptions,
): StalePrunePlan {
  const exists = opts.pathExists ?? existsSync;
  const readable = opts.pathReadable ?? defaultPathReadable;
  const maxShare = opts.maxShare ?? STALE_PRUNE_MAX_SHARE;
  const prunable: StaleAdapterStateRow[] = [];
  const skipped: StalePruneSkip[] = [];
  if (opts.sourcesAvailable === false) {
    const candidates = filterStaleAdapterState(rows, exists);
    skipped.push({
      root: "",
      reason: "sources-unavailable",
      detail: `stale prune skipped: sources unavailable, not pruned (${candidates.length} candidate row(s) left in place)`,
      rows: candidates.length,
    });
    return { prunable, skipped };
  }

  interface Group {
    adapterName: string | null;
    root: string;
    members: StaleAdapterStateRow[];
  }
  const groups = new Map<string, Group>();
  /** Groups skipped before the cap (root gone or claimed), with row counts. */
  const earlySkips = new Map<string, { root: string; reason: StalePruneSkipReason; detail: string; rows: number }>();

  const earlySkip = (key: string, skip: { root: string; reason: StalePruneSkipReason; detail: string }): void => {
    const prev = earlySkips.get(key);
    if (prev) prev.rows += 1;
    else earlySkips.set(key, { ...skip, rows: 1 });
  };

  for (const r of filterStaleAdapterState(rows, exists)) {
    const row = { adapterName: r.adapter_name, sourcePath: r.source_path };
    const match = opts.sources.find(
      (s) => s.adapterName === r.adapter_name && inSourceRoot(r.source_path, s.root),
    );
    if (match) {
      let rootOk = true;
      try {
        rootOk = exists(match.root) && readable(match.root);
      } catch {
        rootOk = false;
      }
      if (!rootOk) {
        earlySkip(`src:${match.adapterName}\0${match.root}`, {
          root: match.root,
          reason: "root-unavailable",
          detail: `source root unavailable, not pruned: ${match.adapterName} ${match.root}`,
        });
        continue;
      }
      const key = `src:${match.adapterName}\0${match.root}`;
      let g = groups.get(key);
      if (!g) {
        g = { adapterName: match.adapterName, root: match.root, members: [] };
        groups.set(key, g);
      }
      g.members.push(row);
    } else {
      // Anchor orphans on the filesystem object the staleness test used
      // (the DB part for `::` keys), so a live directory never becomes a
      // dead-looking "old root" for a database that simply moved away.
      const oldRoot = oldestMissingAncestor(staleParts(r.source_path).file, exists);
      const claimed = opts.sources.some(
        (s) => s.root === oldRoot || s.root.startsWith(`${oldRoot}/`),
      );
      if (claimed) {
        earlySkip(`orphan:${oldRoot}`, {
          root: oldRoot,
          reason: "claimed",
          detail: `old root claimed by an enabled source, not pruned: ${oldRoot}`,
        });
        continue;
      }
      const key = `orphan:${oldRoot}`;
      let g = groups.get(key);
      if (!g) {
        g = { adapterName: null, root: oldRoot, members: [] };
        groups.set(key, g);
      }
      g.members.push(row);
    }
  }

  for (const s of earlySkips.values()) {
    skipped.push({ ...s, detail: `${s.detail} (${s.rows} row(s))` });
  }
  for (const g of groups.values()) {
    const total = rows.filter((r) =>
      g.adapterName !== null
        ? r.adapter_name === g.adapterName && inSourceRoot(r.source_path, g.root)
        : r.source_path === g.root || r.source_path.startsWith(`${g.root}/`),
    ).length;
    const share = total === 0 ? 0 : g.members.length / total;
    if (!opts.pruneStaleAll && share > maxShare) {
      const scope = g.adapterName !== null ? `${g.adapterName} @ ${g.root}` : g.root;
      skipped.push({
        root: g.root,
        reason: "over-cap",
        detail: `over ${Math.round(maxShare * 100)}% cap, not pruned without --prune-stale-all: ${scope} (${Math.round(share * 100)}% of ${total} row(s))`,
        rows: g.members.length,
      });
      continue;
    }
    prunable.push(...g.members);
  }
  return { prunable, skipped };
}

function deleteStaleAdapterState(
  stale: ReadonlyArray<StaleAdapterStateRow>,
  del: (adapterName: string, sourcePath: string) => number,
): number {
  let pruned = 0;
  for (const r of stale) pruned += del(r.adapterName, r.sourcePath);
  return pruned;
}

export interface FixReport {
  readonly deletedSelfLoops: number;
  readonly restoredToClosed: number;
  readonly deletedGhostEmbeddings: number;
  /** Stale adapter_state rows pruned (file + dir both gone). */
  readonly prunedStaleAdapterState: number;
  /** Sources left in place by the stale prune (missing root, claim, or cap). */
  readonly staleSkipped: ReadonlyArray<StalePruneSkip>;
  /** Dangling superseded_by pointers re-evaluated (I5b). */
  readonly repairedDangling: ReadonlyArray<DanglingRepair>;
  /** I5a groups collapsed under their newest fact. */
  readonly supersededConflicts: ReadonlyArray<ConflictRepair>;
  /** Set when the sweep guard refused the ghost-embedding deletion (I7). */
  readonly ghostGuardRefusal?: string;
  /** chunk_ids of map-less chunk vectors deleted (I7b-1). */
  readonly deletedOrphanChunkIds: ReadonlyArray<number>;
  /** Set when the sweep guard refused the orphan-chunk deletion (I7b-1). */
  readonly orphanChunkGuardRefusal?: string;
}

export interface FixGuardOptions {
  readonly overrideGuard?: boolean;
  readonly auditPath?: string;
  /** Enabled registry sources for the stale prune (rows matching none are orphans). */
  readonly staleSources?: ReadonlyArray<StalePruneSource>;
  /** False when the registry could not be read: prune nothing. */
  readonly staleSourcesAvailable?: boolean;
  /** `--prune-stale-all`: bypass the per-source stale-prune share cap. */
  readonly pruneStaleAll?: boolean;
}

export function applyFixOnSqlite(db: Database.Database, guard: FixGuardOptions = {}): FixReport {
  const deleteResult = db
    .prepare("DELETE FROM session_edges WHERE from_session = to_session")
    .run();

  const updateSuperseded = db
    .prepare(`
      UPDATE sessions
      SET status = 'closed', updated_at = datetime('now')
      WHERE status = 'superseded'
        AND id NOT IN (SELECT to_session FROM session_edges WHERE kind = 'supersedes')
    `)
    .run();

  const updateReplaced = db
    .prepare(`
      UPDATE sessions
      SET status = 'closed', updated_at = datetime('now')
      WHERE status = 'replaced'
        AND id NOT IN (SELECT to_session FROM session_edges WHERE kind = 'replaces')
    `)
    .run();

  // I7 fix: vec0 only supports single-value DELETE, so loop over bad fact_ids.
  const ghostIds = db
    .prepare<[], { bad_id: string }>(`
      SELECT r.id AS bad_id
      FROM fact_embeddings_rowids r
      LEFT JOIN facts f ON f.id = r.id
      WHERE f.id IS NULL OR f.superseded_by IS NOT NULL OR f.retired_at IS NOT NULL
    `)
    .all();
  const delGhostEmb = db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?");
  const embeddingTotal = (db.prepare("SELECT COUNT(*) AS n FROM fact_embeddings_rowids").get() as { n: number }).n;
  const ghostDecision = guardSweep({
    sweep: "doctor-fix-ghost-embeddings",
    actor: "cli:doctor --fix",
    targetTotal: embeddingTotal,
    touching: ghostIds.length,
    override: guard.overrideGuard,
    auditPath: guard.auditPath,
  });
  let deletedGhostEmbeddings = 0;
  if (ghostDecision.mode === "applied") {
    for (const { bad_id } of ghostIds) {
      deletedGhostEmbeddings += delGhostEmb.run(bad_id).changes;
      db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(bad_id);
    }
  }

  // I7b-1 fix: vec0 vectors with no map row can never be reached by recall.
  const orphanChunkIds = db
    .prepare<[], { bad_id: number }>(`
      SELECT r.rowid AS bad_id
      FROM session_embedding_chunks_rowids r
      LEFT JOIN session_chunk_map m ON m.chunk_id = r.rowid
      WHERE m.chunk_id IS NULL
    `)
    .all()
    .map((r) => r.bad_id);
  const chunkTotal = (db.prepare("SELECT COUNT(*) AS n FROM session_embedding_chunks_rowids").get() as { n: number }).n;
  const orphanDecision = guardSweep({
    sweep: "doctor-fix-orphan-chunks",
    actor: "cli:doctor --fix",
    targetTotal: chunkTotal,
    touching: orphanChunkIds.length,
    override: guard.overrideGuard,
    auditPath: guard.auditPath,
  });
  const deletedOrphanChunkIds: number[] = [];
  if (orphanDecision.mode === "applied") {
    const delChunk = db.prepare("DELETE FROM session_embedding_chunks WHERE chunk_id = ?");
    db.transaction(() => {
      for (const id of orphanChunkIds) {
        if (delChunk.run(id).changes > 0) deletedOrphanChunkIds.push(id);
      }
    })();
  }

  const supersededConflicts = planConflictRepairsOnSqlite(db);
  const supersede = db.prepare("UPDATE facts SET superseded_by = ? WHERE id = ?");
  const dropEmbedding = db.prepare("DELETE FROM fact_embeddings WHERE fact_id = ?");
  db.transaction(() => {
    for (const repair of supersededConflicts) {
      for (const id of repair.supersededIds) {
        supersede.run(repair.keptId, id);
        dropEmbedding.run(id);
        db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(id);
      }
    }
  })();

  const repairedDangling = planDanglingRepairsOnSqlite(db);
  const setSupersededBy = db.prepare("UPDATE facts SET superseded_by = ? WHERE id = ?");
  db.transaction(() => {
    for (const repair of repairedDangling) {
      setSupersededBy.run(repair.supersededBy, repair.factId);
      if (repair.supersededBy !== null) {
        dropEmbedding.run(repair.factId);
        db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(repair.factId);
      }
      for (const id of repair.alsoSuperseded) {
        setSupersededBy.run(repair.factId, id);
        dropEmbedding.run(id);
        db.prepare("UPDATE facts SET embedded_at = NULL WHERE id = ?").run(id);
      }
    }
  })();

  // T3331: adapter_state rows whose whole tree is gone on this host. Rows
  // whose registered source root is missing, claimed, or over the share cap
  // stay (see skipped); the nightly sweep only prunes small safe fractions.
  const stalePlan = planStaleAdapterStatePrune(db, {
    sources: guard.staleSources ?? [],
    sourcesAvailable: guard.staleSourcesAvailable ?? true,
    ...(guard.pruneStaleAll ? { pruneStaleAll: true as const } : {}),
  });
  const delStale = db.prepare("DELETE FROM adapter_state WHERE adapter_name = ? AND source_path = ?");
  const prunedStaleAdapterState = deleteStaleAdapterState(
    stalePlan.prunable,
    (adapterName, sourcePath) => Number(delStale.run(adapterName, sourcePath).changes),
  );

  return {
    deletedSelfLoops: deleteResult.changes,
    restoredToClosed: updateSuperseded.changes + updateReplaced.changes,
    deletedGhostEmbeddings,
    deletedOrphanChunkIds,
    prunedStaleAdapterState,
    staleSkipped: stalePlan.skipped,
    supersededConflicts,
    repairedDangling,
    ...(ghostDecision.mode === "refused" ? { ghostGuardRefusal: ghostDecision.reason } : {}),
    ...(orphanDecision.mode === "refused" ? { orphanChunkGuardRefusal: orphanDecision.reason } : {}),
  };
}

export async function applyFixOnPg(pool: Pool, guard: FixGuardOptions = {}): Promise<FixReport> {
  const deleteResult = await pool.query(
    "DELETE FROM session_edges WHERE from_session = to_session",
  );

  const updateSuperseded = await pool.query(`
    UPDATE sessions
    SET status = 'closed', updated_at = NOW()
    WHERE status = 'superseded'
      AND id NOT IN (SELECT to_session FROM session_edges WHERE kind = 'supersedes')
  `);

  const updateReplaced = await pool.query(`
    UPDATE sessions
    SET status = 'closed', updated_at = NOW()
    WHERE status = 'replaced'
      AND id NOT IN (SELECT to_session FROM session_edges WHERE kind = 'replaces')
  `);

  const ghostEmbResult = await pool.query(`
    DELETE FROM fact_embeddings
    WHERE fact_id IN (
      SELECT fe.fact_id
      FROM fact_embeddings fe
      LEFT JOIN facts f ON f.id = fe.fact_id
      WHERE f.id IS NULL OR f.superseded_by IS NOT NULL OR f.retired_at IS NOT NULL
    )
  `);

  const orphanChunks = await pool.query<{ chunk_id: number }>(`
    DELETE FROM session_embedding_chunks
    WHERE chunk_id NOT IN (SELECT chunk_id FROM session_chunk_map)
    RETURNING chunk_id
  `);

  const supersededConflicts = await planConflictRepairsOnPg(pool);
  for (const repair of supersededConflicts) {
    await pool.query("UPDATE facts SET superseded_by = $1 WHERE id = ANY($2)", [repair.keptId, repair.supersededIds]);
    await pool.query("DELETE FROM fact_embeddings WHERE fact_id = ANY($1)", [repair.supersededIds]);
  }

  const repairedDangling = await planDanglingRepairsOnPg(pool);
  for (const repair of repairedDangling) {
    await pool.query("UPDATE facts SET superseded_by = $1 WHERE id = $2", [repair.supersededBy, repair.factId]);
    const dropped = repair.supersededBy === null ? [...repair.alsoSuperseded] : [repair.factId];
    if (repair.alsoSuperseded.length > 0) await pool.query("UPDATE facts SET superseded_by = $1 WHERE id = ANY($2)", [repair.factId, repair.alsoSuperseded]);
    await pool.query("DELETE FROM fact_embeddings WHERE fact_id = ANY($1)", [dropped]);
  }

  // T3331: same stale-row prune as the SQLite path.
  const stalePlan = await planStaleAdapterStatePruneOnPg(pool, {
    sources: guard.staleSources ?? [],
    sourcesAvailable: guard.staleSourcesAvailable ?? true,
    ...(guard.pruneStaleAll ? { pruneStaleAll: true as const } : {}),
  });
  let prunedStaleAdapterState = 0;
  for (const r of stalePlan.prunable) {
    const del = await pool.query(
      "DELETE FROM adapter_state WHERE adapter_name = $1 AND source_path = $2",
      [r.adapterName, r.sourcePath],
    );
    prunedStaleAdapterState += del.rowCount ?? 0;
  }

  return {
    deletedSelfLoops: deleteResult.rowCount ?? 0,
    restoredToClosed: (updateSuperseded.rowCount ?? 0) + (updateReplaced.rowCount ?? 0),
    deletedGhostEmbeddings: ghostEmbResult.rowCount ?? 0,
    deletedOrphanChunkIds: orphanChunks.rows.map((r) => r.chunk_id),
    prunedStaleAdapterState,
    staleSkipped: stalePlan.skipped,
    supersededConflicts,
    repairedDangling,
  };
}
