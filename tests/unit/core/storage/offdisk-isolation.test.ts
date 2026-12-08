/**
 * T3400: the weekly off-disk path must never block the daemon main thread.
 * A FIFO snapshot makes open() never return — the same shape as the RC15
 * hang (main thread stuck in open$NOCANCEL on the Promise RAID volume).
 * The op must time out, the loop must keep ticking, and HTTP must answer.
 */
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWeeklyOffdiskCopy } from "../../../../src/core/storage/predeploy-retention.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("T3400 off-disk isolation", () => {
  let root: string;
  let vol: string;
  let backups: string;
  let target: string;
  let logs: string[];
  let ticks: number;
  let tickTimer: ReturnType<typeof setInterval> | null;
  let server: Server | null;
  let port: number;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "nlm-t3400-"));
    vol = mkdtempSync(join(tmpdir(), "nlm-t3400-vol-")); // stands in for the mounted volume
    backups = join(root, "backups");
    target = join(vol, "nlm");
    mkdirSync(backups, { recursive: true });
    mkdirSync(target, { recursive: true });
    logs = [];
    ticks = 0;
    tickTimer = setInterval(() => {
      ticks += 1;
    }, 10);
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    port = (server!.address() as AddressInfo).port;
  });

  afterEach(async () => {
    if (tickTimer !== null) clearInterval(tickTimer);
    if (server !== null) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
    rmSync(vol, { recursive: true, force: true });
  });

  it("a hung target times out while the loop ticks and HTTP answers", async () => {
    // stat() on a FIFO succeeds, open() blocks forever: the worker parks in
    // open() exactly like the RC15 hang, while the main thread must not.
    execFileSync("mkfifo", [join(backups, "canonical-202612071200.sqlite")]);
    const before = ticks;
    const op = runWeeklyOffdiskCopy({
      backupsDir: backups,
      targetDir: target,
      dataDir: root,
      logger: (m) => logs.push(m),
      timeoutMs: 2000,
    });
    await sleep(500); // let the worker block, then prove serving mid-op
    const [res, body] = await Promise.all([
      op,
      fetch(`http://127.0.0.1:${port}/health`).then((r) => r.text()),
    ]);
    expect(body).toBe("ok");
    expect(ticks - before).toBeGreaterThan(0);
    expect(res.copied).toBeNull();
    expect(res.pruned).toEqual([]);
    expect(res.skipped).toMatch(/timed out after 2000ms/);
    expect(res.skipped).toContain(target);
    expect(logs.some((l) => /timed out/i.test(l) && l.includes(target))).toBe(true);
  }, 30000);

  it("a healthy target still copies through the worker", async () => {
    const db = new Database(join(backups, "canonical-202612071200.sqlite"));
    db.exec("CREATE TABLE t (a TEXT)");
    db.close();
    const res = await runWeeklyOffdiskCopy({
      backupsDir: backups,
      targetDir: target,
      dataDir: root,
      logger: (m) => logs.push(m),
      timeoutMs: 30000,
    });
    expect(res.copied).toBe("canonical-202612071200.sqlite");
    expect(readdirSync(target)).toEqual(["canonical-202612071200.sqlite"]);
  }, 60000);
});
