import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseProperties } from "../../../../src/core/properties/model.js";
import { repositoryPropertyAsync } from "../../../../src/core/properties/repository.js";
import { SqlitePropertyStore } from "../../../../src/core/storage/sqlite-property-store.js";
import { SqliteStorage } from "../../../../src/core/storage/sqlite-storage.js";
import { anchorRecord } from "../../../contract/source-anchor.contract.js";

const MIGRATIONS_DIR = resolve(__dirname, "../../../../migrations");
const tenant = "team_local";

function setupStorage() {
  const tmp = mkdtempSync(join(tmpdir(), "nlm-repo-async-"));
  const storage = SqliteStorage.create({ dbPath: join(tmp, "db.sqlite"), migrationsDir: MIGRATIONS_DIR });
  return { tmp, storage };
}

async function repoRows(storage: SqliteStorage, sessionId: string) {
  return storage.rawDb().prepare("SELECT property_slug AS slug, source FROM session_properties WHERE session_id = ?").all(sessionId) as { slug: string; source: string }[];
}

describe("async repository attribution", () => {
  let tmp = "";
  let storage: SqliteStorage;
  beforeEach(async () => {
    vi.stubEnv("NLM_PROPERTY_ASSOCIATIONS", "1");
    vi.stubEnv("NLM_PROPERTY_INFERENCE", "0");
    vi.stubEnv("NLM_SESSION_PROPERTY_INFERENCE", "0");
    ({ tmp, storage } = setupStorage());
    await storage.init();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("matches a unique git identity and abstains when ambiguous", async () => {
    const catalog = parseProperties([
      { slug: "a", label: "A", repositories: ["/repo-a"] },
      { slug: "b", label: "B", repositories: ["/repo-b"] },
    ]);
    const deps = {
      execGit: async (dir: string) => {
        if (dir === "/work/task" || dir === "/repo-a") return "/common-a\n";
        if (dir === "/repo-b") return "/common-b\n";
        throw new Error("no repo");
      },
      realpath: async (p: string) => p,
    };
    await expect(repositoryPropertyAsync("/work/task", catalog, deps)).resolves.toBe("a");
    const bothSame = {
      execGit: async () => "/common\n",
      realpath: async (p: string) => p,
    };
    await expect(repositoryPropertyAsync("/work/task", [...catalog, { ...catalog[0]!, slug: "dup" }], bothSame)).resolves.toBeNull();
  });

  it("falls back to lexical prefix when git is unavailable and canonicalizes symlinks", async () => {
    const catalog = parseProperties([{ slug: "proj", label: "P", repositories: ["/linked/repo"] }]);
    const deps = {
      execGit: async () => { throw new Error("foreign machine"); },
      realpath: async (p: string) => (p === "/work/task" || p === "/linked/repo" ? "/real/repo" : p),
    };
    await expect(repositoryPropertyAsync("/work/task", catalog, deps)).resolves.toBe("proj");
    await expect(repositoryPropertyAsync("/work/other", catalog, deps)).resolves.toBeNull();
    await expect(repositoryPropertyAsync("relative/path", catalog, deps)).resolves.toBeNull();
    await expect(repositoryPropertyAsync(undefined, catalog, deps)).resolves.toBeNull();
  });

  it("caches successful catalog identities but resolves the session directory fresh", async () => {
    const catalog = parseProperties([{ slug: "a", label: "A", repositories: ["/cache-probe-repo"] }]);
    let catalogCalls = 0;
    const deps = {
      execGit: async (dir: string) => {
        if (dir === "/cache-probe-repo") { catalogCalls += 1; return "/common-cache\n"; }
        return "/common-cache\n";
      },
      realpath: async (p: string) => p,
    };
    await expect(repositoryPropertyAsync("/cache-probe-work", catalog, deps)).resolves.toBe("a");
    await expect(repositoryPropertyAsync("/cache-probe-work", catalog, deps)).resolves.toBe("a");
    expect(catalogCalls).toBe(1);
  });

  it("rejects a stale catalog snapshot without writing associations", async () => {
    await storage.properties.import(tenant, [{ slug: "proj", label: "P", repositories: ["/nonexistent-property-test/proj"] }]);
    await storage.sessions.insertSession(tenant, anchorRecord("body", "s1"), null, null, { factStore: storage.facts, facts: [] });
    const store = new SqlitePropertyStore(storage.rawDb());
    const resolved = await store.resolveRepositoryOrigin(tenant, "/nonexistent-property-test/proj/task");
    expect(resolved.origin).toBe("proj");
    await storage.properties.import(tenant, [
      { slug: "proj", label: "P", repositories: ["/nonexistent-property-test/proj"] },
      { slug: "rival", label: "R", repositories: ["/nonexistent-property-test/proj"] },
    ]);
    expect(() => store.attributeSession(tenant, { id: "s1", entities: [], projectDir: "/nonexistent-property-test/proj/task" }, resolved)).toThrow("Property catalog changed");
    expect(await repoRows(storage, "s1")).toEqual([]);
  });

  it("clears stale associations when disabled with a populated catalog", async () => {
    await storage.properties.import(tenant, [{ slug: "proj", label: "P", repositories: ["/nonexistent-property-test/proj"] }]);
    await storage.sessions.insertSession(tenant, { ...anchorRecord("body", "s1"), projectDir: "/nonexistent-property-test/proj/task" }, null, null, { factStore: storage.facts, facts: [] });
    expect(await repoRows(storage, "s1")).toEqual([{ slug: "proj", source: "repository" }]);
    vi.stubEnv("NLM_PROPERTY_ASSOCIATIONS", "0");
    await storage.sessions.insertSession(tenant, { ...anchorRecord("body", "s1"), projectDir: "/nonexistent-property-test/proj/task" }, null, null, { factStore: storage.facts, facts: [] });
    expect(await repoRows(storage, "s1")).toEqual([]);
  });

  it("keeps invocation commit order when a no-dir write follows an async write", async () => {
    await storage.properties.import(tenant, [{ slug: "proj", label: "P", repositories: ["/nonexistent-property-test/proj"] }]);
    const older = storage.sessions.insertSession(tenant, { ...anchorRecord("older body", "s1"), label: "older", projectDir: "/nonexistent-property-test/proj/task" }, null, null, { factStore: storage.facts, facts: [] });
    const younger = storage.sessions.insertSession(tenant, { ...anchorRecord("younger body", "s1"), label: "younger" }, null, null, { factStore: storage.facts, facts: [] });
    await Promise.all([older, younger]);
    expect((await storage.sessions.getById(tenant, "s1"))?.label).toBe("younger");
    expect(await repoRows(storage, "s1")).toEqual([]);
  });

  it("releases the queue after a rejected write", async () => {
    await storage.properties.import(tenant, [{ slug: "proj", label: "P", repositories: ["/nonexistent-property-test/proj"] }]);
    const store = storage.properties;
    const original = SqlitePropertyStore.prototype.resolveRepositoryOrigin;
    const poison = vi.spyOn(SqlitePropertyStore.prototype, "resolveRepositoryOrigin").mockImplementation(async function (this: SqlitePropertyStore, t, dir, deps) {
      const snap = await original.call(this, t, dir, deps);
      if (snap.catalog !== null) {
        await store.import(t, [
          { slug: "proj", label: "P", repositories: ["/nonexistent-property-test/proj"] },
          { slug: "rival", label: "R", repositories: ["/nonexistent-property-test/proj"] },
        ]);
      }
      return snap;
    });
    const failing = storage.sessions.insertSession(tenant, { ...anchorRecord("body", "s1"), label: "first", projectDir: "/nonexistent-property-test/proj/task" }, null, null, { factStore: storage.facts, facts: [] });
    const queued = storage.sessions.insertSession(tenant, { ...anchorRecord("body", "s1"), label: "second" }, null, null, { factStore: storage.facts, facts: [] });
    await expect(failing).rejects.toThrow("Property catalog changed");
    poison.mockRestore();
    await queued;
    expect((await storage.sessions.getById(tenant, "s1"))?.label).toBe("second");
    await storage.sessions.insertSession(tenant, { ...anchorRecord("body", "s1"), label: "third" }, null, null, { factStore: storage.facts, facts: [] });
    expect((await storage.sessions.getById(tenant, "s1"))?.label).toBe("third");
  });
});
