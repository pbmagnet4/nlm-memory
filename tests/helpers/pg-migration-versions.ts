import { readdirSync } from "node:fs";

export function pgMigrationVersions(directory: string): number[] {
  return readdirSync(directory)
    .filter((file) => /^(\d+)_([a-z0-9_-]+)\.sql$/i.test(file))
    .sort()
    .map((file) => Number(file.split("_")[0]));
}
