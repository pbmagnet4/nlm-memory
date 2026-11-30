import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PgStorage } from "../../src/core/storage/pg-storage.js";
import { hashTeamToken } from "../../src/core/tenancy/team-auth.js";
import { createApp } from "../../src/http/app.js";
import { usePgTestSchema } from "../helpers/pg-test-schema.js";

const pgUrl = process.env["NLM_PG_TEST_URL"];
const id = "b4e3b921-3c35-4639-8956-35057f8f10ec";

describe.skipIf(!pgUrl)("NxtOS session-start PostgreSQL", () => {
  const scopedUrl = usePgTestSchema(pgUrl, import.meta.url);
  let storage: PgStorage;
  afterEach(async () => { await storage.close(); delete process.env["NLM_HOSTED"]; });

  it("persists exactly one receipt per tenant across concurrent requests and reopen", async () => {
    process.env["NLM_HOSTED"] = "1";
    storage = PgStorage.create({ connectionString: scopedUrl(), migrationsDir: resolve("migrations/pg") });
    await storage.init();
    const pool = storage.pgPool();
    await pool.query("INSERT INTO teams (id, name) VALUES ('team_a', 'A'), ('team_b', 'B')");
    await storage.teamTokens.insert(hashTeamToken("token-a"), "team_a");
    await storage.teamTokens.insert(hashTeamToken("token-b"), "team_b");
    const app = () => createApp({ recall: { search: () => { throw new Error("unexpected recall"); } } as never, store: storage.sessions, teamTokens: storage.teamTokens, ...(storage.nxtosSessionStarts ? { nxtosSessionStarts: storage.nxtosSessionStarts } : {}) });
    const post = (token: string) => app().request("/api/nxtos/session-start", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ sessionId: id }) });
    expect((await app().request("/api/health")).headers.get("X-NLM-NxtOS-Session-Start")).toBe("1");
    expect((await Promise.all(Array.from({ length: 20 }, () => post("token-a")))).every((r) => r.status === 204)).toBe(true);
    expect((await post("token-b")).status).toBe(204);
    const before = (await pool.query("SELECT tenant_id, session_id, received_at FROM nxtos_session_starts ORDER BY tenant_id")).rows;
    expect(before).toEqual([
      { tenant_id: "team_a", session_id: id, received_at: expect.any(String) },
      { tenant_id: "team_b", session_id: id, received_at: expect.any(String) },
    ]);
    expect((await pool.query("SELECT count(*)::int AS n FROM sessions")).rows[0]).toEqual({ n: 0 });
    expect((await pool.query("SELECT count(*)::int AS n FROM facts")).rows[0]).toEqual({ n: 0 });
    await storage.close();
    storage = PgStorage.create({ connectionString: scopedUrl(), migrationsDir: resolve("migrations/pg") });
    await storage.init();
    expect((await storage.pgPool().query("SELECT tenant_id, session_id, received_at FROM nxtos_session_starts ORDER BY tenant_id")).rows).toEqual(before);
    expect((await post("token-a")).status).toBe(204);
  });

  it("does not advertise a role without receipt insert privilege", async () => {
    storage = PgStorage.create({ connectionString: scopedUrl(), migrationsDir: resolve("migrations/pg") });
    await storage.init();
    const pool = storage.pgPool();
    const schema = (await pool.query<{ name: string }>("SELECT current_schema() AS name")).rows[0]!.name;
    const role = `r_${schema}`.slice(0, 63);
    await pool.query(`CREATE ROLE "${role}" NOLOGIN`);
    try {
      await pool.query(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`);
      await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`);
      const url = new URL(scopedUrl());
      url.searchParams.set("options", `-c search_path=${schema},public -c role=${role}`);
      const restricted = PgStorage.create({ connectionString: url.toString(), migrationsDir: resolve("migrations/pg") });
      try {
        await restricted.init();
        expect(restricted.nxtosSessionStarts).toBeUndefined();
        const app = createApp({ recall: {} as never, store: restricted.sessions });
        expect((await app.request("/api/health")).headers.has("X-NLM-NxtOS-Session-Start")).toBe(false);
        expect((await app.request("/api/nxtos/session-start", { method: "POST", body: JSON.stringify({ sessionId: id }) })).status).toBe(503);
      } finally {
        await restricted.close();
      }
    } finally {
      await pool.query(`DROP OWNED BY "${role}"`);
      await pool.query(`DROP ROLE "${role}"`);
    }
  });
});
