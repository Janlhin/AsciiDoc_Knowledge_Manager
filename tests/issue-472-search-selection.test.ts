/**
 * Issue #472 — search-result multi-select helpers (checkbox toggle + Shift
 * range select), mirroring the Explorer R138 selection semantics.
 */
import { describe, expect, it } from "vitest";
import { rangeSelection, toggleSelection } from "@features/search/selection";

const visible = ["a.md", "b.md", "c.md", "d.md"];

describe("#472 search result selection", () => {
  it("toggles a path in and out of the selection without mutating the input", () => {
    const start = new Set<string>();
    const one = toggleSelection(start, "b.md");
    expect([...one]).toEqual(["b.md"]);
    expect(start.size).toBe(0);
    const two = toggleSelection(one, "b.md");
    expect(two.size).toBe(0);
    expect([...one]).toEqual(["b.md"]);
  });

  it("selects the inclusive contiguous range from anchor to clicked path", () => {
    expect([...rangeSelection(visible, "b.md", "d.md")]).toEqual(["b.md", "c.md", "d.md"]);
    expect([...rangeSelection(visible, "d.md", "b.md")]).toEqual(["b.md", "c.md", "d.md"]);
    expect([...rangeSelection(visible, "c.md", "c.md")]).toEqual(["c.md"]);
  });

  it("falls back to selecting only the clicked path when the anchor is absent or not visible", () => {
    expect([...rangeSelection(visible, null, "c.md")]).toEqual(["c.md"]);
    expect([...rangeSelection(visible, "stale.md", "c.md")]).toEqual(["c.md"]);
  });
});
