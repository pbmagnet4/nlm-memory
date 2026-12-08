import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { PooledFileReader } from "../../../../src/core/adapters/pooled-file-reader.js";

describe("PooledFileReader", () => {
  it("serves queries, then rejects cleanly once closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nlm-pooled-reader-"));
    try {
      const db = new Database(join(dir, "s.db"));
      db.exec("CREATE TABLE t (a TEXT)");
      db.prepare("INSERT INTO t (a) VALUES (?)").run("x");
      db.close();
      const reader = new PooledFileReader(join(dir, "s.db"));
      await expect(reader.query<{ a: string }>("SELECT a FROM t", [], { label: "probe" }))
        .resolves.toEqual([{ a: "x" }]);
      await reader.close();
      await expect(reader.query("SELECT a FROM t", [], { label: "probe-after-close" }))
        .rejects.toThrow(/closed/);
      await expect(reader.close()).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
