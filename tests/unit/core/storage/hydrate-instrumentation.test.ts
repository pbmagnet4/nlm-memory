import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { DEFAULT_TEAM_ID } from "../../../../src/core/tenancy/default-team.js";
import { makeFact } from "../../../fixtures/facts.js";
import { makeSession } from "../../../fixtures/sessions.js";

// Matches the construction used by other sqlite-session-store tests.
const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");

describe("T3361 MCP-path sync instrumentation", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-hydrate-"));
    storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
  });
  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function capture() {
    const lines: string[] = [];
    return { lines, timing: { logger: (m: string) => lines.push(m), thresholdMs: 0 } };
  }

  /** File-backed storage gets a read pool; drop it to exercise the inline path. */
  async function useInlinePath() {
    await storage.sessions.readPool?.close();
    storage.sessions.readPool = undefined;
    await storage.facts.readPool?.close();
    storage.facts.readPool = undefined;
  }

  it("names the session-hydration segment", async () => {
    await useInlinePath();
    const { lines, timing } = capture();
    expect(await storage.sessions.getByIds("team_local", ["missing"], timing)).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^\[loop\] sync recall:hydrate \d/)]);
  });

  it("names the successor-resolution segment", async () => {
    await useInlinePath();
    const { lines, timing } = capture();
    expect(await storage.sessions.resolveSuccessors("team_local", ["missing"], timing)).toEqual(new Map());
    expect(lines).toEqual([expect.stringMatching(/^\[loop\] sync recall:successors \d/)]);
  });

  it("names the fact-history segment", async () => {
    await useInlinePath();
    const { lines, timing } = capture();
    expect(await storage.facts.getHistory("team_local", "no-such-subject", undefined, undefined, timing)).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^\[loop\] sync recall:facts-history \d/)]);
  });
});

describe("T3361 pooled hydration parity", () => {
  let tmp: string;
  let storage: SqliteStorage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "nlm-hydrate-pool-"));
    storage = SqliteStorage.create({ dbPath: join(tmp, "c.sqlite"), migrationsDir: MIGRATIONS_DIR });
    await storage.init();
    storage.sessions.insertSessionForTest(
      makeSession({ id: "s_pool", label: "pooled", entities: ["acme"], decisions: ["ship it"], open: ["price?"] }),
    );
    storage.sessions.insertSessionForTest(makeSession({ id: "s_pool_next", label: "successor" }));
    await storage.sessions.markSuperseded(DEFAULT_TEAM_ID, "s_pool", "s_pool_next");
    await storage.facts.insert(
      DEFAULT_TEAM_ID,
      makeFact({ id: "f_pool", subject: "acme", predicate: "plan", value: "launch", sourceSessionId: "s_pool" }),
    );
  });
  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("getByIds returns hydrated sessions through the pool", async () => {
    expect(storage.sessions.readPool).toBeDefined();
    const [got] = await storage.sessions.getByIds(DEFAULT_TEAM_ID, ["s_pool"]);
    expect(got?.id).toBe("s_pool");
    expect(got?.entities).toContain("acme");
    expect(got?.decisions).toContain("ship it");
    expect(got?.open).toContain("price?");
  });

  it("resolveSuccessors returns edges through the pool", async () => {
    // Edge direction: from_session=newer, to_session=older; resolving the
    // superseded id yields its successor.
    await expect(storage.sessions.resolveSuccessors(DEFAULT_TEAM_ID, ["s_pool"])).resolves.toEqual(
      new Map([["s_pool", "s_pool_next"]]),
    );
  });

  it("getHistory returns chains through the pool", async () => {
    const chains = await storage.facts.getHistory(DEFAULT_TEAM_ID, "acme");
    expect(chains.map((c) => c.predicate)).toContain("plan");
  });
});
