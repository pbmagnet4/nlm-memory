import { describe, expect, it } from "vitest";
import { buildCitedRecallPairs } from "../../../scripts/eval/lib/cited-recall-pairs.js";

const ts = (time: string) => `2026-12-09T${time}Z`;
const citation = (time: string, cited_id: string, backfill = false) => ({
  ts: ts(time), cited_id, backfill,
});
const query = (time: string, text: string, returned_ids: string[], source = "mcp") => ({
  ts: ts(time), source, query: text, returned_ids,
});

describe("buildCitedRecallPairs", () => {
  it("finds the latest eligible query regardless of log order", () => {
    expect(buildCitedRecallPairs([citation("12:00:00", "target")], [
      query("12:00:01", "future", ["target"]),
      query("11:58:00", "latest match", ["other", "target"]),
      query("11:59:59", "http match", ["target"], "http"),
      query("12:00:00", " ", ["target"]),
      query("11:59:00", "different session", ["other"]),
      query("11:50:00", "older match", ["target"]),
    ])).toEqual([{ query: "latest match", citedId: "target" }]);
  });

  it("includes both window boundaries and excludes an expired match", () => {
    expect(buildCitedRecallPairs([
      citation("12:00:00", "expired"),
      citation("12:00:00", "edge"),
      citation("12:00:00", "same-time"),
    ], [
      query("11:29:59", "expired query", ["expired"]),
      query("11:30:00", "window edge", ["edge"]),
      query("12:00:00", "same timestamp", ["same-time"]),
    ])).toEqual([
      { query: "window edge", citedId: "edge" },
      { query: "same timestamp", citedId: "same-time" },
    ]);
  });

  it("ignores backfills and deduplicates the pair rather than either field alone", () => {
    expect(buildCitedRecallPairs([
      citation("12:00:00", "a"),
      citation("12:01:00", "a"),
      citation("12:02:00", "b"),
      citation("12:03:00", "c", true),
      citation("12:05:00", "a"),
    ], [
      query("11:55:00", "first", ["a", "b", "c"]),
      query("12:04:00", "second", ["a"]),
    ])).toEqual([
      { query: "first", citedId: "a" },
      { query: "first", citedId: "b" },
      { query: "second", citedId: "a" },
    ]);
  });
});
