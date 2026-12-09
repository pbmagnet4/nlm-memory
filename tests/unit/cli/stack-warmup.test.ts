import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { buildStack } from "../../../src/cli/nlm.js";
import { SqliteReadPool } from "../../../src/core/storage/sqlite-read-pool.js";
import { SqliteWriteWorker } from "../../../src/core/storage/sqlite-write-worker.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("awaits both SQLite worker warm-ups before returning the stack", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nlm-stack-warmup-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("NLM_DB_PATH", join(dir, "test.sqlite"));
  vi.stubEnv("NLM_PG_URL", "");
  let releaseRead!: () => void;
  let releaseWrite!: () => void;
  let readStarted!: () => void;
  let writeStarted!: () => void;
  const readCalled = new Promise<void>((resolve) => { readStarted = resolve; });
  const writeCalled = new Promise<void>((resolve) => { writeStarted = resolve; });
  const read = vi.spyOn(SqliteReadPool.prototype, "warmup").mockImplementation(() => {
    readStarted();
    return new Promise<void>((resolve) => { releaseRead = resolve; });
  });
  const write = vi.spyOn(SqliteWriteWorker.prototype, "warmup").mockImplementation(() => {
    writeStarted();
    return new Promise<void>((resolve) => { releaseWrite = resolve; });
  });
  let ready = false;
  const pending = buildStack().then((stack) => { ready = true; return stack; });
  try {
    await readCalled;
    expect(read).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(ready).toBe(false);
    releaseRead();
    await writeCalled;
    expect(write).toHaveBeenCalledOnce();
    expect(ready).toBe(false);
    releaseWrite();
    const stack = await pending;
    expect(ready).toBe(true);
    await stack.storage.close();
  } finally {
    releaseRead?.();
    releaseWrite?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
