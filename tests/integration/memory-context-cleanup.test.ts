import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { SqliteStorage } from "../../src/core/storage/sqlite-storage.js";
import { sweepPinnedArms } from "../../scripts/eval/memory-context.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

it("sweeps dead owners while preserving live owners", () => {
  const live = mkdtempSync(join(tmpdir(), `nlm-context-eval-${process.pid}-`));
  const dead = mkdtempSync(join(tmpdir(), "nlm-context-eval-99999999-"));
  dirs.push(live, dead);
  sweepPinnedArms(resolve("."));
  expect(existsSync(live)).toBe(true);
  expect(existsSync(dead)).toBe(false);
});

it("removes the worktree when its owner receives SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nlm-cleanup-test-")); dirs.push(dir);
  const repo = join(dir, "repo");
  execFileSync("git", ["clone", "--quiet", "--shared", resolve("."), repo]);
  // A symlink, not `cp -c` (APFS clonefile; GNU cp has no -c and CI runs Ubuntu).
  symlinkSync(resolve("node_modules"), join(repo, "node_modules"), "dir");
  const db = join(dir, "snapshot.sqlite");
  const storage = SqliteStorage.create({ dbPath: db, migrationsDir: resolve("migrations") });
  await storage.init(); await storage.close();
  const script = join(dir, "child.mts");
  writeFileSync(script, `import { openPinnedArm } from ${JSON.stringify(pathToFileURL(resolve("scripts/eval/memory-context.ts")).href)};\nconst arm = await openPinnedArm(${JSON.stringify(repo)}, 'HEAD', {snapshot:{path:${JSON.stringify(db)}},cases:{sha256:''}} as any, {onArmDir: dir => console.log('DIR:'+dir)});\nconsole.log('READY');\nsetInterval(() => {}, 1000);`);
  const child = spawn(process.execPath, ["--import", pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href, script], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "", armDir = "";
  try {
    await new Promise<void>((resolveReady, reject) => {
      child.stderr.on("data", chunk => { errors += String(chunk); });
      child.stdout.on("data", chunk => { output += String(chunk); armDir = /DIR:([^\n]+)/.exec(output)?.[1] ?? ""; if (output.includes("READY")) resolveReady(); });
      child.once("exit", () => reject(new Error(`child exited early: ${errors}`)));
    });
    expect(existsSync(join(armDir, "code"))).toBe(true);
    const exited = new Promise<NodeJS.Signals | null>(done => child.once("exit", (_code, signal) => done(signal)));
    child.kill("SIGTERM");
    expect(await exited).toBe("SIGTERM");
    expect(existsSync(armDir)).toBe(false);
    expect(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" })).not.toContain(join(armDir, "code"));
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); if (armDir) dirs.push(armDir); }
}, 60000);
