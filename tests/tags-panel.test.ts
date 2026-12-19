/**
 * F-10: panel-level coverage for the TagsPanel pure builders.
 *
 * buildTagTree / buildFlatTags turn the tag->notes index into renderable rows;
 * these cases pin the nested hierarchy, count aggregation, sort order and the
 * malformed-segment guards without needing the panel's React context.
 */
import { describe, expect, it } from "vitest";
import { buildFlatTags, buildTagTree } from "@features/tags/TagsPanel";

const notes = (...ids: string[]): ReadonlySet<string> => new Set(ids);

describe("buildTagTree", () => {
  it("groups nested tags under a phantom parent and aggregates subtree counts", () => {
    const tree = buildTagTree(
      new Map([
        ["tags/alpha", notes("note1")],
        ["tags/alpha/child", notes("note4")],
        ["tags/beta", notes("note2", "note3")],
      ]),
    );
    expect(tree).toHaveLength(1);
    const root = tree[0];
    expect(root.segment).toBe("tags");
    // freq-desc: beta (2 notes) ahead of alpha (1 own note); the phantom root
    // aggregates its whole subtree for its own count.
    expect(root.children.map((c) => c.segment)).toEqual(["beta", "alpha"]);
    const alpha = root.children[1];
    expect(alpha.count).toBe(1);
    expect(alpha.children[0].segment).toBe("child");
    expect(root.children[0].count).toBe(2);
  });

  it("skips empty and duplicate path segments from malformed keys", () => {
    const tree = buildTagTree(
      new Map([["//alpha//", notes("note1")], ["", notes("note2")]]),
    );
    expect(tree.map((n) => n.fullPath)).toEqual(["alpha"]);
  });

  it("orders siblings by frequency descending by default", () => {
    const tree = buildTagTree(
      new Map([["zebra", notes("a")], ["apple", notes("b", "c", "d")]]),
    );
    expect(tree.map((n) => n.segment)).toEqual(["apple", "zebra"]);
  });

  it("returns an empty tree for an empty map", () => {
    expect(buildTagTree(new Map())).toEqual([]);
  });
});

describe("buildFlatTags", () => {
  it("lists one row per normalized full path with the max note count", () => {
    const flat = buildFlatTags(
      new Map([
        ["tags/alpha", notes("note1")],
        ["tags/alpha/", notes("note1", "note4")],
        ["tags/beta", notes("note2", "note3")],
      ]),
    );
    expect(flat).toEqual([
      { fullPath: "tags/alpha", count: 2 },
      { fullPath: "tags/beta", count: 2 },
    ]);
  });

  it("sorts by name ascending when requested", () => {
    const flat = buildFlatTags(
      new Map([["zebra", notes("a")], ["apple", notes("b")]]),
      "name-asc",
    );
    expect(flat.map((f) => f.fullPath)).toEqual(["apple", "zebra"]);
  });

  it("drops keys that normalize to an empty path", () => {
    expect(buildFlatTags(new Map([["///", notes("x")]]))).toEqual([]);
  });
});
