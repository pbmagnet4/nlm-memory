import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pgMigrationVersions } from "../helpers/pg-migration-versions.js";

it("discovers versioned SQL files in migration order", () => {
  const directory = mkdtempSync(join(tmpdir(), "pg-migrations-"));
  try {
    for (const file of ["050_next.sql", "001_initial.sql", "049_pending.sql", "notes.sql", "051_bad.txt"]) {
      writeFileSync(join(directory, file), "");
    }
    expect(pgMigrationVersions(directory)).toEqual([1, 49, 50]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
