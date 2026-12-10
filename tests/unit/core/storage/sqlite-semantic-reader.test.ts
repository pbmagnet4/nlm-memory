import { EventEmitter, getEventListeners } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { SqliteSemanticReader } from "../../../../src/core/storage/sqlite-semantic-reader.js";

const state = vi.hoisted(() => ({ workers: [] as EventEmitter[], fail: false }));
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return { Worker: class extends EventEmitter {
    postMessage = vi.fn();
    terminate = vi.fn(async () => { this.emit("exit", 0); return 0; });
    constructor() { super(); if (state.fail) throw new Error("startup"); state.workers.push(this); }
  } };
});
const request = { lane: "sessions" as const, tenantId: "a", queryVector: new Float32Array(768), limit: 4 };
afterEach(() => { state.workers = []; state.fail = false; });
it("bounds workers and queue, aborts queued/active work, reaps workers on close", async () => {
  const reader = new SqliteSemanticReader("fixture.sqlite");
  const stopped = new AbortController(); stopped.abort();
  await expect(reader.read(request, stopped.signal)).rejects.toBeDefined();
  expect(state.workers).toHaveLength(0);
  const controllers = Array.from({ length: 11 }, () => new AbortController());
  const reads = controllers.map((c) => reader.read(request, c.signal).catch((e: unknown) => e));
  expect(state.workers).toHaveLength(2);
  expect(await reads[10]).toBeInstanceOf(Error);
  controllers[3]!.abort();
  expect(await reads[3]).toBeInstanceOf(Error);
  expect(getEventListeners(controllers[3]!.signal, "abort")).toHaveLength(0);
  controllers[0]!.abort();
  expect(await reads[0]).toBeInstanceOf(Error);
  await reader.close();
  await Promise.all(reads);
  controllers.forEach((c) => expect(getEventListeners(c.signal, "abort")).toHaveLength(0));
  state.workers.forEach((w) => expect((w as unknown as { terminate: unknown }).terminate).toHaveBeenCalledOnce());
  await expect(reader.read(request, new AbortController().signal)).rejects.toThrow("closed");
});
it("a worker whose terminate hangs is replaced, but threads stay capped at four", async () => {
  const reader = new SqliteSemanticReader("fixture.sqlite");
  const hang = () => new Promise<number>(() => {});
  const a = new AbortController(); const b = new AbortController();
  const first = reader.read(request, a.signal).catch((e: unknown) => e);
  const second = reader.read(request, b.signal).catch((e: unknown) => e);
  for (const w of state.workers) (w as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate.mockImplementation(hang);
  a.abort(); b.abort(); await Promise.all([first, second]);
  // Both serving workers are stuck stopping; a new read still gets a fresh worker.
  const third = reader.read(request);
  expect(state.workers).toHaveLength(3);
  state.workers[2]!.emit("message", { rows: [], sqlMs: 1 });
  expect(await third).toEqual([]);
  // A fourth thread is allowed while two are stuck; a fifth is not.
  const c = new AbortController(); const d = new AbortController();
  const fourth = reader.read(request, c.signal).catch((e: unknown) => e);
  const fifth = reader.read(request, d.signal).catch((e: unknown) => e);
  expect(state.workers).toHaveLength(4);
  (state.workers[2] as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate.mockImplementation(hang);
  (state.workers[3] as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate.mockImplementation(hang);
  c.abort(); d.abort(); await Promise.all([fourth, fifth]);
  expect(state.workers).toHaveLength(4);
  // Once a stuck thread really exits, the queue makes progress again.
  const sixth = reader.read(request);
  expect(state.workers).toHaveLength(4);
  state.workers[0]!.emit("exit", 0);
  expect(state.workers).toHaveLength(5);
  state.workers[4]!.emit("message", { rows: [], sqlMs: 1 });
  expect(await sixth).toEqual([]);
  for (const w of state.workers.slice(1, 4)) w.emit("exit", 0);
  await reader.close();
});
it("warmup probes that hang with hanging terminates do not starve later reads", async () => {
  vi.useFakeTimers();
  const reader = new SqliteSemanticReader("fixture.sqlite");
  try {
    const warm = reader.warmup().catch((e: unknown) => e);
    for (const w of state.workers) (w as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate.mockImplementation(() => new Promise<number>(() => {}));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await warm).toBeInstanceOf(Error);
    const read = reader.read(request);
    expect(state.workers).toHaveLength(3);
    state.workers[2]!.emit("message", { rows: [], sqlMs: 1 });
    expect(await read).toEqual([]);
    for (const w of state.workers.slice(0, 2)) w.emit("exit", 0);
  } finally {
    await reader.close();
    vi.useRealTimers();
  }
});
it("cleans listeners on result, worker error, and constructor error", async () => {
  const reader = new SqliteSemanticReader("fixture.sqlite");
  const controller = new AbortController();
  const first = reader.read(request, controller.signal);
  state.workers[0]!.emit("message", { rows: [], sqlMs: 1 });
  expect(await first).toEqual([]);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  const failed = reader.read(request, controller.signal).catch((e: unknown) => e);
  state.workers[0]!.emit("error", new Error("fixture"));
  expect(await failed).toBeInstanceOf(Error);
  state.fail = true;
  await expect(reader.read(request, controller.signal)).rejects.toThrow("startup");
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  await reader.close();
});
it("warms both workers and reuses them for the first reads", async () => {
  const reader = new SqliteSemanticReader("fixture.sqlite");
  try {
    const warm = reader.warmup();
    expect(state.workers).toHaveLength(2);
    for (const worker of state.workers) {
      expect((worker as EventEmitter & { postMessage: ReturnType<typeof vi.fn> }).postMessage).toHaveBeenCalledWith({ lane: "warmup" });
      worker.emit("message", { rows: [], sqlMs: 1 });
    }
    await warm;
    const reads = [reader.read(request), reader.read(request)];
    expect(state.workers).toHaveLength(2);
    for (const worker of state.workers) worker.emit("message", { rows: [], sqlMs: 1 });
    expect(await Promise.all(reads)).toEqual([[], []]);
  } finally {
    await reader.close();
  }
});
it("bounds a stalled warmup without killing its workers; they serve reads once booted", async () => {
  vi.useFakeTimers();
  const reader = new SqliteSemanticReader("fixture.sqlite");
  try {
    const warm = reader.warmup();
    const failure = expect(warm).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(5_000);
    await failure;
    for (const worker of state.workers) expect((worker as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate).not.toHaveBeenCalled();
    const read = reader.read(request);
    expect(state.workers).toHaveLength(2);
    state.workers[0]!.emit("message", { rows: [], sqlMs: 1 }); // probe finishes booting
    state.workers[0]!.emit("message", { rows: [], sqlMs: 1 }); // then serves the read
    expect(await read).toEqual([]);
  } finally {
    await reader.close();
    vi.useRealTimers();
  }
});
it("a probe that never answers is aborted at 30s so its slot can be replaced", async () => {
  vi.useFakeTimers();
  const reader = new SqliteSemanticReader("fixture.sqlite");
  try {
    const warm = reader.warmup().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await warm).toBeInstanceOf(Error);
    for (const worker of state.workers) expect((worker as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    for (const worker of state.workers.slice(0, 2)) expect((worker as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate).toHaveBeenCalled();
    const read = reader.read(request);
    expect(state.workers.length).toBeGreaterThan(2);
    state.workers.at(-1)!.emit("message", { rows: [], sqlMs: 1 });
    expect(await read).toEqual([]);
  } finally {
    await reader.close();
    vi.useRealTimers();
  }
});
it("one failing warmup probe does not cancel the other", async () => {
  const reader = new SqliteSemanticReader("fixture.sqlite");
  try {
    const warm = reader.warmup();
    state.workers[0]!.emit("message", { error: "boom", sqlMs: 1 });
    state.workers[1]!.emit("message", { rows: [], sqlMs: 1 });
    await expect(warm).resolves.toBeUndefined();
    expect((state.workers[1] as EventEmitter & { terminate: ReturnType<typeof vi.fn> }).terminate).not.toHaveBeenCalled();
  } finally {
    await reader.close();
  }
});
