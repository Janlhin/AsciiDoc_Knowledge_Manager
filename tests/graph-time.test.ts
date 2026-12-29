/**
 * #324 P3: time-dimension classification + filtering.
 * Unknown mtime degrades to the `unknown` bucket and is never filtered out.
 */
import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "@core/types";
import type { GraphTimePrefs } from "@features/graph/graphPrefs";
import {
  recentCutoff,
  timeBucket,
  classifyTimeNodes,
  filterByTime,
  timeColorForBucket,
  tallyTimeBuckets,
} from "@features/graph/graphTime";

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const prefs = (mode: GraphTimePrefs["mode"], recentDays = 30): GraphTimePrefs => ({ mode, recentDays });

const note = (id: string, mtime?: number): GraphNode => ({
  id,
  label: id,
  resolved: true,
  degree: 0,
  ...(mtime === undefined ? {} : { mtime }),
});

const edge = (source: string, target: string): GraphEdge => ({ source, target, kind: "link" });

describe("timeBucket", () => {
  it("classifies recent / older / unknown against the cutoff", () => {
    const cutoff = recentCutoff(30, NOW);
    expect(timeBucket(note("recent.md", NOW - 10 * DAY), cutoff)).toBe("recent");
    expect(timeBucket(note("older.md", NOW - 40 * DAY), cutoff)).toBe("older");
    expect(timeBucket(note("unknown.md"), cutoff)).toBe("unknown");
    expect(timeBucket(note("zero.md", 0), cutoff)).toBe("unknown");
  });

  it("clamps a non-positive recentDays window to 1 day", () => {
    const cutoff = recentCutoff(0, NOW);
    expect(NOW - cutoff).toBe(DAY);
    expect(timeBucket(note("old.md", NOW - 2 * DAY), cutoff)).toBe("older");
  });
});

describe("filterByTime", () => {
  it("filter mode drops older nodes and their edges, keeps unknown", () => {
    const nodes = [note("recent.md", NOW - 5 * DAY), note("older.md", NOW - 60 * DAY), note("unknown.md")];
    const edges = [edge("recent.md", "older.md"), edge("recent.md", "unknown.md")];
    const out = filterByTime(nodes, edges, prefs("filter", 30), NOW);
    expect(out.nodes.map((n) => n.id)).toEqual(["recent.md", "unknown.md"]);
    expect(out.edges.map((e) => e.target)).toEqual(["unknown.md"]);
  });

  it("off / color modes keep every node and edge", () => {
    const nodes = [note("recent.md", NOW - 5 * DAY), note("older.md", NOW - 60 * DAY)];
    const edges = [edge("recent.md", "older.md")];
    expect(filterByTime(nodes, edges, prefs("off"), NOW).nodes).toHaveLength(2);
    expect(filterByTime(nodes, edges, prefs("color"), NOW).edges).toHaveLength(1);
  });

  it("does not mutate the input arrays", () => {
    const nodes = [note("older.md", NOW - 60 * DAY)];
    const edges = [edge("older.md", "x")];
    filterByTime(nodes, edges, prefs("filter"), NOW);
    expect(nodes).toHaveLength(1);
    expect(edges).toHaveLength(1);
  });
});

describe("classifyTimeNodes / tally", () => {
  it("produces a per-node bucket map and a tally", () => {
    const nodes = [note("recent.md", NOW - 5 * DAY), note("older.md", NOW - 60 * DAY), note("unknown.md")];
    const buckets = classifyTimeNodes(nodes, prefs("color", 30), NOW);
    expect(tallyTimeBuckets(buckets)).toEqual({ recent: 1, older: 1, unknown: 1 });
  });

  it("timeColorForBucket falls back to the default palette", () => {
    expect(timeColorForBucket("recent")).toBeTruthy();
    expect(timeColorForBucket("older")).toBeTruthy();
    expect(timeColorForBucket("unknown")).toBeTruthy();
  });
});
