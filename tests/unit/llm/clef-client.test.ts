import { describe, it, expect } from "vitest";
import {
  askClef,
  askClefOrNull,
  clefSettingsFromEnv,
  resetClefWarningForTests,
  CLEF_MODEL_DEFAULT,
  CLEF_PATH_DEFAULT,
} from "../../../src/llm/clef-client.js";

// T3333: Clef is retired. The question/answer shapes stay (persisted pairs),
// but no call is ever placed and the env reader always resolves to null.

describe("clef client (retired)", () => {
  it("askClef always fails closed with a retired error and never fetches", async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await expect(askClef({}, {}, { baseUrl: "http://gw", fetchImpl })).rejects.toThrow(/retired/);
    expect(called).toBe(0);
    expect(await askClefOrNull({}, {}, { baseUrl: "http://gw", fetchImpl })).toBeNull();
  });

  it("keeps the retired path and model defaults for old configs", () => {
    expect(CLEF_PATH_DEFAULT).toBe("/clef/v1/systemone");
    expect(CLEF_MODEL_DEFAULT).toBe("clef-oQ4e");
  });
});

describe("clefSettingsFromEnv (retired, tolerant)", () => {
  it("is always null, with or without a legacy base", () => {
    resetClefWarningForTests();
    expect(clefSettingsFromEnv({})).toBeNull();
    expect(clefSettingsFromEnv({ NLM_CLEF_BASE_URL: "http://127.0.0.1:8080" })).toBeNull();
    expect(clefSettingsFromEnv({
      NLM_CLEF_BASE_URL: "http://127.0.0.1:8080",
      NLM_CLEF_MODEL: "clef-flash-oQ8e",
      NLM_CLEF_API_KEY: "k",
    })).toBeNull();
  });
});
