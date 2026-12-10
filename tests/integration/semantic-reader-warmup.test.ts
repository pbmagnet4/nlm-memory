import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";

it("warms real semantic workers and reuses them for fact queries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nlm-semantic-warm-"));
  const storage = SqliteStorage.create({ dbPath: join(dir, "db.sqlite"), migrationsDir: resolve("migrations") });
  try {
    await storage.init();
    const reader = storage.sessions.semanticReader!;
    const spawn = vi.spyOn(reader as unknown as { spawn: () => never }, "spawn");
    await reader.warmup();
    expect(spawn).toHaveBeenCalledTimes(2);
    const request = { lane: "facts" as const, tenantId: "warmup-test", queryVector: new Float32Array(768), limit: 1 };
    expect(await Promise.all([reader.read(request), reader.read(request)])).toEqual([[], []]);
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
