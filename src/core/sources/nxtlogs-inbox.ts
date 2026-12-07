import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, rename } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SqliteSessionStore } from "@core/storage/sqlite-session-store.js";

export const NXTLOGS_LESSON_RUNTIME = "nxtlogs";
const MAX_LESSON_BYTES = 4096;
const LESSON_FILENAME = /^nxtlogs-([a-f0-9]{16})\.md$/;
const LESSON_TEXT = /^# NxtLogs lesson\n\nSymptom: (\S[^\n]*)\n\nFix: (\S[^\n]*)\n\nWhere: (.+) · ([a-f0-9]{40}|[a-f0-9]{64})\n\nProvenance: T[1-9]\d* · ([a-f0-9]{16}) · (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\n$/u;

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isPrivate(info: Stats): boolean {
  return (info.mode & 0o077) === 0 && info.uid === process.getuid?.();
}

async function requirePrivateDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || !isPrivate(info)) {
    throw new Error("NxtLogs lesson directories must be private and owned by the current user");
  }
}

async function readLesson(path: string): Promise<{ text: string; hash: string } | null> {
  const info = await lstat(path);
  if (!info.isFile() || !isPrivate(info) || info.size > MAX_LESSON_BYTES) return null;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || !isPrivate(opened)) return null;
    const buffer = Buffer.alloc(MAX_LESSON_BYTES + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size || bytesRead > MAX_LESSON_BYTES) return null;
    const bytes = buffer.subarray(0, bytesRead);
    const text = bytes.toString("utf8");
    if (text.includes("\0") || !bytes.equals(Buffer.from(text))) return null;
    return { text, hash: sha256(bytes) };
  } finally {
    await file.close();
  }
}

async function moveNote(inbox: string, name: string, ...folders: string[]): Promise<void> {
  let dest = inbox;
  for (const folder of folders) {
    dest = join(dest, folder);
    await mkdir(dest, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await requirePrivateDirectory(dest);
  }
  await rename(join(inbox, name), join(dest, name));
}

async function ingestNote(
  inbox: string,
  name: string,
  store: Pick<SqliteSessionStore, "getById" | "insertSession">,
  tenantId: string,
): Promise<void> {
  const fingerprint = LESSON_FILENAME.exec(name)?.[1];
  const lesson = fingerprint ? await readLesson(join(inbox, name)) : null;
  const fields = lesson && LESSON_TEXT.exec(lesson.text);
  const fixedAt = fields?.[6];
  const timestamp = fixedAt ? new Date(fixedAt) : null;
  if (!lesson || !fields || fields[5] !== fingerprint || !timestamp ||
      !Number.isFinite(timestamp.getTime()) || timestamp.toISOString().replace(".000Z", "Z") !== fixedAt) {
    await moveNote(inbox, name, "quarantine", "invalid-lesson");
    return;
  }

  const id = `nxtlogs-${sha256(JSON.stringify([tenantId, name]))}`;
  await store.insertSession(tenantId, {
    id,
    runtime: NXTLOGS_LESSON_RUNTIME,
    runtimeSessionId: lesson.hash,
    startedAt: timestamp.toISOString(),
    endedAt: timestamp.toISOString(),
    durationMin: null,
    label: "NxtLogs lesson",
    summary: lesson.text,
    body: null,
    status: "closed",
    transcriptKind: null,
    transcriptPath: null,
    transcriptOffset: null,
    transcriptLength: null,
    entities: [],
    decisions: [],
    openQuestions: [],
    scope: null,
  });
  const saved = await store.getById(tenantId, id);
  if (!saved) throw new Error("NxtLogs lesson was not stored");
  if (saved.runtimeSessionId !== lesson.hash) {
    await moveNote(inbox, name, "quarantine", "filename-conflict");
    return;
  }
  await moveNote(inbox, name, "processed");
}

export async function scanNxtLogsInbox(
  inbox: string,
  store: Pick<SqliteSessionStore, "getById" | "insertSession">,
  tenantId: string,
): Promise<void> {
  if (!isAbsolute(inbox)) throw new Error("NLM_NXTLOGS_LESSON_INBOX must be an absolute path");
  try {
    await requirePrivateDirectory(inbox);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const entries = await readdir(inbox, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.name.endsWith(".md") || entry.isDirectory()) continue;
    try {
      await ingestNote(inbox, entry.name, store, tenantId);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}
