import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { normalizeScopePathAsync } from "@core/scope/derive-scope.js";
import type { MemoryProperty } from "./model.js";

const execFileAsync = promisify(execFile);

const GIT_IDENTITY_ARGS = ["rev-parse", "--path-format=absolute", "--git-common-dir"] as const;
const GIT_IDENTITY_TIMEOUT_MS = 2000;

/** Success-only catalog identity cache: a resolved common dir never changes
 *  for a live checkout, and failures (foreign machine, no repository) are
 *  never cached. The session directory itself is always resolved fresh. */
const identities = new Map<string, string>();

/** Async runners for the daemon path. The session directory is resolved
 *  fresh on every call (never cached globally); catalog identities reuse
 *  the success-only cache above. */
export interface RepositoryLookupDeps {
  readonly execGit?: (directory: string) => Promise<string>;
  readonly realpath?: (path: string) => Promise<string>;
}

async function defaultExecGit(directory: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", directory, ...GIT_IDENTITY_ARGS],
    { encoding: "utf8", timeout: GIT_IDENTITY_TIMEOUT_MS });
  return stdout as string;
}

async function gitIdentityAsync(
  directory: string,
  deps: RepositoryLookupDeps | undefined,
  cache = false,
): Promise<string | null> {
  if (cache && identities.has(directory)) return identities.get(directory)!;
  let identity: string | null = null;
  try {
    const stdout = await (deps?.execGit?.(directory) ?? defaultExecGit(directory));
    identity = await normalizeScopePathAsync(stdout.trim(), deps?.realpath);
  } catch { /* Unresolvable means null: foreign machine or no repository. */ }
  if (cache && identity !== null) identities.set(directory, identity);
  return identity;
}

/** Repository origin lookup for the daemon ingest path: no SyncProcessRunner
 *  and no sync realpath on the event loop. Catalog paths are de-duplicated
 *  and resolved sequentially — each await yields, so children never stack.
 *  Matching (unique hit, lexical fallback, tenant-scoped catalog) mirrors
 *  the retired sync version exactly. */
export async function repositoryPropertyAsync(
  directory: string | undefined,
  catalog: readonly MemoryProperty[],
  deps?: RepositoryLookupDeps,
): Promise<string | null> {
  if (!directory || !isAbsolute(directory)) return null;
  const identity = await gitIdentityAsync(directory, deps);
  const path = await normalizeScopePathAsync(directory, deps?.realpath);
  const absoluteRepos = [...new Set(catalog.flatMap((p) => p.repositories).filter((r) => isAbsolute(r)))];
  const byRepo = new Map<string, string | null>();
  for (const repository of absoluteRepos) {
    if (identity !== null) byRepo.set(repository, await gitIdentityAsync(repository, deps, true));
    else byRepo.set(repository, await normalizeScopePathAsync(repository, deps?.realpath));
  }
  const matches = catalog.filter((p) => p.repositories.some((repository) => {
    if (!isAbsolute(repository)) return false;
    if (identity !== null) return byRepo.get(repository) === identity;
    const prefix = byRepo.get(repository)!;
    return path === prefix || path.startsWith(prefix + "/");
  }));
  return matches.length === 1 ? matches[0]!.slug : null;
}
