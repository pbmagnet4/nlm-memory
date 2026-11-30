import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import { hashTeamToken } from "../../src/core/tenancy/team-auth.js";
import { createApp } from "../../src/http/app.js";

const id = "b4e3b921-3c35-4639-8956-35057f8f10ec";
const migrationsDir = resolve("migrations");

describe("NxtOS session-start receipt", () => {
  let dir: string;
  let storage: SqliteStorage;
  const recall = { search: vi.fn() };
  const app = () => createApp({ recall: recall as never, store: storage.sessions, teamTokens: storage.teamTokens, nxtosSessionStarts: storage.nxtosSessionStarts });
  const post = (server: ReturnType<typeof createApp>, body: string, token = "token-a") => server.request("/api/nxtos/session-start", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body,
  });

  beforeEach(async () => {
    process.env["NLM_HOSTED"] = "1";
    dir = mkdtempSync(join(tmpdir(), "nlm-nxtos-start-"));
    storage = SqliteStorage.create({ dbPath: join(dir, "state.sqlite"), migrationsDir });
    await storage.init();
    storage.rawDb().prepare("INSERT INTO teams (id, name) VALUES (?, ?)").run("team_a", "A");
    storage.rawDb().prepare("INSERT INTO teams (id, name) VALUES (?, ?)").run("team_b", "B");
    await storage.teamTokens.insert(hashTeamToken("token-a"), "team_a");
    await storage.teamTokens.insert(hashTeamToken("token-b"), "team_b");
    recall.search.mockClear();
  });

  afterEach(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env["NLM_HOSTED"];
  });

  it("authenticates, isolates tenants, deduplicates concurrent requests and survives reopen without corpus effects", async () => {
    const server = app();
    const payload = JSON.stringify({ sessionId: id });
    const health = await server.request("/api/health");
    expect(health.headers.get("X-NLM-NxtOS-Session-Start")).toBe("1");
    expect(await health.json()).toMatchObject({ status: "ok", service: "nlm-memory" });
    expect((await post(server, payload, "bad-token")).status).toBe(401);
    expect((await server.request("/api/nxtos/session-start", { method: "POST", body: payload })).status).toBe(401);
    const replies = await Promise.all(Array.from({ length: 20 }, () => post(server, payload)));
    expect(replies.map((response) => response.status)).toEqual(Array(20).fill(204));
    expect(await replies[0]!.text()).toBe("");
    expect((await post(server, payload, "token-b")).status).toBe(204);
    const before = storage.rawDb().prepare("SELECT tenant_id, session_id, received_at FROM nxtos_session_starts ORDER BY tenant_id").all();
    expect(before).toEqual([
      { tenant_id: "team_a", session_id: id, received_at: expect.any(String) },
      { tenant_id: "team_b", session_id: id, received_at: expect.any(String) },
    ]);
    expect(storage.rawDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    expect(storage.rawDb().prepare("SELECT COUNT(*) AS n FROM facts").get()).toEqual({ n: 0 });
    expect(recall.search).not.toHaveBeenCalled();
    await storage.close();
    storage = SqliteStorage.create({ dbPath: join(dir, "state.sqlite"), migrationsDir });
    await storage.init();
    expect(storage.rawDb().prepare("SELECT tenant_id, session_id, received_at FROM nxtos_session_starts ORDER BY tenant_id").all()).toEqual(before);
    expect((await post(app(), payload)).status).toBe(204);
    expect(storage.rawDb().prepare("SELECT COUNT(*) AS n FROM nxtos_session_starts").get()).toEqual({ n: 2 });
  });

  it("rejects malformed, noncanonical, excessive and extra-field requests", async () => {
    const server = app();
    const extras = ["tenant", "runtime", "time", "query", "path", "content"];
    for (const body of ["null", "[]", "{}", "{", JSON.stringify({ sessionId: id.toUpperCase() }), JSON.stringify({ sessionId: id.replace("-4639-", "-1639-") }), JSON.stringify({ sessionId: id.replace("-8956-", "-0956-") }), ...extras.map((key) => JSON.stringify({ sessionId: id, [key]: "x" }))]) {
      expect((await post(server, body)).status, body).toBe(400);
    }
    expect((await post(server, JSON.stringify({ sessionId: id, padding: "x".repeat(1024) }))).status).toBe(413);
    expect((await server.request("/api/nxtos/session-start?tenant=team_b", { method: "POST", headers: { authorization: "Bearer token-a" }, body: JSON.stringify({ sessionId: id }) })).status).toBe(400);
    expect(storage.rawDb().prepare("SELECT COUNT(*) AS n FROM nxtos_session_starts").get()).toEqual({ n: 0 });
    expect(recall.search).not.toHaveBeenCalled();
  });

  it("does not advertise or accept when receipt storage is not wired", async () => {
    const server = createApp({ recall: recall as never, store: storage.sessions, teamTokens: storage.teamTokens });
    expect((await server.request("/api/health")).headers.has("X-NLM-NxtOS-Session-Start")).toBe(false);
    expect((await post(server, JSON.stringify({ sessionId: id }))).status).toBe(503);
  });
});
