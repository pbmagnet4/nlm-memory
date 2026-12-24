import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectMuse, disconnectMuse } from "../../../src/install/muse.js";

const dirs: string[] = [];
function makeSettings(initial: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "muse-connect-test-"));
  dirs.push(dir);
  const p = join(dir, "settings.json");
  writeFileSync(p, JSON.stringify(initial, null, 2) + "\n");
  return p;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("connectMuse / disconnectMuse", () => {
  it("adds nlm-memory MCP and hooks while preserving existing entries", () => {
    const settingsPath = makeSettings({
      provider: "meta",
      mcpServers: { codegraph: { type: "stdio", command: "codegraph" } },
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "muse-dispatch.sh prompt_submit" }] }],
      },
    });

    const r1 = connectMuse({
      settingsPath,
      pluginScriptsDir: "/Users/echalupa/.local/share/nxt/os/nlm/versions/0.21.21-rc.12/app/plugin/scripts",
      token: "tok-123",
    });
    expect(r1.mcpAdded).toBe(true);
    expect(r1.hooksAdded).toBe(3);
    expect(r1.written).toBe(true);

    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, any>;
    expect(parsed.mcpServers.codegraph).toBeDefined();
    expect(parsed.mcpServers["nlm-memory"].url).toBe("http://127.0.0.1:3940/mcp");
    expect(parsed.mcpServers["nlm-memory"].headers.Authorization).toBe("Bearer tok-123");
    expect(parsed.hooks.UserPromptSubmit).toHaveLength(2);
    expect(parsed.hooks.UserPromptSubmit[1].hooks[0].command).toContain(
      "/.local/share/nxt/os/nlm/current/app/plugin/scripts/prompt-recall-hook.mjs",
    );

    // Idempotent on second run
    const r2 = connectMuse({
      settingsPath,
      pluginScriptsDir: "/Users/echalupa/.local/share/nxt/os/nlm/versions/0.21.21-rc.12/app/plugin/scripts",
      token: "tok-123",
    });
    expect(r2.mcpAdded).toBe(false);
    expect(r2.hooksAdded).toBe(0);
    expect(r2.written).toBe(false);

    // Disconnect removes only NLM entries
    const d1 = disconnectMuse({ settingsPath });
    expect(d1.mcpRemoved).toBe(true);
    expect(d1.hooksRemoved).toBe(3);
    const after = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, any>;
    expect(after.mcpServers["nlm-memory"]).toBeUndefined();
    expect(after.mcpServers.codegraph).toBeDefined();
    expect(after.hooks.UserPromptSubmit).toHaveLength(1);
  });
});
