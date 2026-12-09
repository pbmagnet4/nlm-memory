import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { DEFAULT_NLM_PORT } from "../../../src/shared/net.js";

it.each(["", "invalid", "0", "99999"])("uses the default digest port for NLM_PORT=%j", (value) => {
  const stub = 'data:text/javascript,globalThis.fetch%3Dasync()%3D%3E%7Bthrow%20new%20Error(%22offline%22)%7D';
  const result = spawnSync(process.execPath, ["--import", "tsx", "--import", stub, "src/cli/nlm.ts", "digest"], {
    env: { ...process.env, NLM_PORT: value }, encoding: "utf8", timeout: 15000,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(`Daemon unreachable at http://localhost:${DEFAULT_NLM_PORT}`);
});
