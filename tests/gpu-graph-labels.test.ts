// @vitest-environment node
/**
 * Label placement — pure cases.
 *
 * Two things must hold for the overlay to be readable: labels keep the order
 * they are given (so the hovered / selected node always wins a contested spot)
 * and no two kept boxes overlap. Wrapping is checked for the same reason: a
 * long title must give way to a second line rather than run across a neighbour.
 */
import { describe, expect, it } from "vitest";
import {
  placeLabels,
  wrapLabel,
  type LabelCandidate,
  type LabelLayoutOptions,
} from "../src/features/graph/gpu/labelLayout.ts";

/** 6px per character, 0 for the empty string. */
const measure = (text: string) => text.length * 6;

const opts: LabelLayoutOptions = {
  viewport: { width: 800, height: 600 },
  measure,
  lineHeight: 12,
  maxWidth: 120,
  maxLines: 2,
};

function candidate(index: number, text: string, sx: number, sy: number): LabelCandidate {
  return { index, text, sx, sy };
}

describe("wrapLabel", () => {
  it("leaves a short label on one line", () => {
    expect(wrapLabel("note", measure, 120, 2)).toEqual(["note"]);
  });

  it("wraps on spaces and keeps every word", () => {
    const lines = wrapLabel("alpha beta gamma delta", measure, 60, 2);
    expect(lines.length).toBeLessThanOrEqual(2);
    expect(lines.join(" ")).toContain("alpha");
  });

  it("ellipsises the last line when the text does not fit", () => {
    const lines = wrapLabel("one two three four five six seven eight nine", measure, 60, 2);
    expect(lines).toHaveLength(2);
    expect(lines[1].endsWith("…")).toBe(true);
    for (const line of lines) expect(measure(line)).toBeLessThanOrEqual(60);
  });

  it("hard-breaks a single long token instead of overflowing", () => {
    const lines = wrapLabel("a".repeat(40), measure, 60, 2);
    expect(lines.length).toBe(2);
    for (const line of lines) expect(measure(line)).toBeLessThanOrEqual(60);
  });

  it("returns nothing for empty text or a zero-width budget", () => {
    expect(wrapLabel("   ", measure, 120, 2)).toEqual([]);
    expect(wrapLabel("note", measure, 0, 2)).toEqual([]);
    expect(wrapLabel("note", measure, 120, 0)).toEqual([]);
  });
});

describe("placeLabels", () => {
  it("keeps well-separated labels", () => {
    const placed = placeLabels(
      [candidate(0, "one", 10, 10), candidate(1, "two", 400, 300)],
      opts,
    );
    expect(placed.map((p) => p.index)).toEqual([0, 1]);
  });

  it("drops the lower-priority label when two boxes collide", () => {
    // Same anchor: the second candidate cannot fit without overlapping.
    const placed = placeLabels(
      [candidate(7, "hovered", 100, 100), candidate(3, "other hub", 100, 100)],
      opts,
    );
    expect(placed.map((p) => p.index)).toEqual([7]);
  });

  it("never returns overlapping boxes", () => {
    const candidates: LabelCandidate[] = [];
    for (let i = 0; i < 40; i++) {
      candidates.push(candidate(i, `node ${i}`, 20 + (i % 8) * 9, 20 + Math.floor(i / 8) * 7));
    }
    const placed = placeLabels(candidates, opts);
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.length).toBeLessThan(candidates.length);
    for (let a = 0; a < placed.length; a++) {
      for (let b = a + 1; b < placed.length; b++) {
        const A = placed[a];
        const B = placed[b];
        const clash = !(
          A.x + A.w <= B.x ||
          B.x + B.w <= A.x ||
          A.y + A.h <= B.y ||
          B.y + B.h <= A.y
        );
        expect(clash).toBe(false);
      }
    }
  });

  it("skips anchors that are off screen", () => {
    const placed = placeLabels(
      [candidate(0, "far", -400, 20), candidate(1, "right", 2000, 20), candidate(2, "here", 40, 40)],
      opts,
    );
    expect(placed.map((p) => p.index)).toEqual([2]);
  });

  it("reports a two-line box height for a wrapped label", () => {
    const placed = placeLabels([candidate(1, "a rather long note title that wraps", 10, 10)], {
      ...opts,
      maxWidth: 60,
    });
    expect(placed).toHaveLength(1);
    expect(placed[0].lines.length).toBe(2);
    expect(placed[0].h).toBe(24);
    for (const line of placed[0].lines) expect(measure(line)).toBeLessThanOrEqual(60);
  });

  it("keeps the first line of a stack readable instead of piling text up", () => {
    // Six nodes within a few pixels of each other: exactly one label survives.
    const stack: LabelCandidate[] = [];
    for (let i = 0; i < 6; i++) stack.push(candidate(i, `stacked ${i}`, 300, 200 + i));
    const placed = placeLabels(stack, opts);
    expect(placed).toHaveLength(1);
    expect(placed[0].index).toBe(0);
  });
});
