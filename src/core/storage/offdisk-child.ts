/**
 * T3400: off-disk weekly entry point for the child process. Every
 * filesystem touch of the off-disk target runs HERE — never on the daemon
 * main thread, where a TCC-blocked open() on a stale mount parked the loop
 * for ~24 min (RC15). The parent kills this process on timeout (SIGKILL
 * always reaps it, unlike worker.terminate() on a thread parked in
 * open()), so the daemon keeps serving.
 *
 * Protocol: argv is [<inspect|execute>, <json payload>]; stdout carries one
 * JSON line — the inspect result, or {result, logs} for execute. Any throw
 * is reported as {__offdiskChildError} with a nonzero exit.
 */
import {
  inspectWeeklyTargetSync,
  runWeeklyOffdiskSync,
  type OffdiskExecutePayload,
  type OffdiskInspectPayload,
} from "./predeploy-retention.js";

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function main(): Promise<void> {
  const [op, payloadJson] = process.argv.slice(2);
  if (op !== "inspect" && op !== "execute") throw new Error(`usage: offdisk-child <inspect|execute> <json payload> (got op ${String(op)})`);
  if (typeof payloadJson !== "string") throw new Error("usage: offdisk-child <inspect|execute> <json payload>");
  const payload = JSON.parse(payloadJson) as OffdiskInspectPayload & Partial<OffdiskExecutePayload>;
  if (op === "inspect") {
    writeJson(inspectWeeklyTargetSync(payload));
    return;
  }
  const logs: string[] = [];
  const result = await runWeeklyOffdiskSync({
    backupsDir: payload.backupsDir,
    targetDir: payload.targetDir,
    dataDir: payload.dataDir,
    keep: payload.keep,
    nowMs: payload.nowMs,
    logger: (m: string) => logs.push(m),
  });
  writeJson({ result, logs });
}

void main().then(
  () => {
    process.exitCode = 0;
  },
  (e: unknown) => {
    try {
      writeJson({ __offdiskChildError: e instanceof Error ? e.message : String(e) });
    } catch {
      // stdout gone; the nonzero exit still reports failure.
    }
    process.exitCode = 1;
  },
);
