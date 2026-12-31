// @vitest-environment jsdom
/**
 * #420 follow-up: `planTaskToggle` builds document-absolute edits for the
 * reading-view task checkbox toggle. The edit is spliced through
 * `DocumentHandle.applyExternalEdits` against the whole canonical source, so a
 * line-local offset would mis-splice the wrong character for any task not on the
 * first line. These cases pin the absolute offset and byte-for-byte
 * preservation of everything except the marker.
 */
import { describe, expect, it } from "vitest";
import { planTaskToggle, toggleTaskOnLine } from "@features/editor/preview";

describe("planTaskToggle — document-absolute offsets", () => {
  it("offsets coincide for a first-line task", () => {
    const plan = planTaskToggle("- [ ] task\n", 0);
    expect(plan).toEqual({ from: 3, to: 4, insert: "x" });
  });

  it("accumulates prior line lengths for a non-first-line task", () => {
    const source = "intro paragraph\n- [ ] second-line task\n";
    const plan = planTaskToggle(source, 1);
    expect(plan).toEqual({ from: 19, to: 20, insert: "x" });
    expect(source[19]).toBe(" ");
  });

  it("keeps the CR outside the replaced span on CRLF", () => {
    const source = "intro\r\n- [ ] two\r\n";
    const plan = planTaskToggle(source, 1);
    expect(plan).toEqual({ from: 10, to: 11, insert: "x" });
    expect(source[10]).toBe(" ");
  });

  it("handles a final line without a trailing newline", () => {
    const source = "intro\n- [ ] two";
    const plan = planTaskToggle(source, 1);
    expect(plan).toEqual({ from: 9, to: 10, insert: "x" });
  });

  it("flips done → open on a non-first line", () => {
    const source = "head\n- [ ] first\n- [x] second";
    const plan = planTaskToggle(source, 2);
    expect(plan).toEqual({ from: 20, to: 21, insert: " " });
  });

  it("returns null for out-of-range lines and non-task lines", () => {
    expect(planTaskToggle("plain prose", 0)).toBeNull();
    expect(planTaskToggle("- [ ] one", 1)).toBeNull();
    expect(planTaskToggle("- [ ] one", -1)).toBeNull();
    expect(planTaskToggle("- no checkbox", 0)).toBeNull();
  });
});

describe("toggleTaskOnLine — full-string rewrite", () => {
  it("flips the non-first-line marker and keeps every other byte", () => {
    const source = "intro paragraph\n- [ ] second-line task\n";
    expect(toggleTaskOnLine(source, 1)).toBe("intro paragraph\n- [x] second-line task\n");
  });

  it("leaves sibling lines untouched when flipping a later task", () => {
    const source = "head\n- [ ] first\n- [x] second";
    expect(toggleTaskOnLine(source, 2)).toBe("head\n- [ ] first\n- [ ] second");
  });

  it("preserves CRLF line endings", () => {
    const source = "intro\r\n- [ ] two\r\n";
    expect(toggleTaskOnLine(source, 1)).toBe("intro\r\n- [x] two\r\n");
  });
});
