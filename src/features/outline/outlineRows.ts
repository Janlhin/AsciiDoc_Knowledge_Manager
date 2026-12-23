/**
 * Outline row construction (T-071 / D-045): pure heading-list → rows mapping,
 * format-blind so the same model serves Markdown and AsciiDoc headings.
 *
 * The panel (`OutlinePanel.tsx`) owns collapse state, filtering and DOM; this
 * module holds only the array geometry so it can be unit-tested without a view.
 */
import type { HeadingRef } from "@core/types";

export interface OutlineRow {
  /** index into the original headings array — used as collapse key */
  index: number;
  heading: HeadingRef;
  /** true when deeper-level headings immediately follow */
  hasChildren: boolean;
}

/** Inline HTML tag or HTML comment inside a heading line. Tag names are
 *  required (letter first) so prose comparisons like `1 < 2 > 0` survive. */
const INLINE_HTML_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*?)?\/?>|<!--[\s\S]*?-->/g;

/**
 * Display text for an outline row: the heading's raw text minus inline HTML.
 * Headings often carry anchor spans (e.g. `<span id="ch-1"></span>〇 篇题…`)
 * so `[x](#ch-1)` links have a target; the outline shows the visible text
 * like the rendered heading does (Obsidian's outline strips the tags too).
 * Falls back to the raw text when stripping leaves nothing. The metadata
 * heading text itself is untouched — exact `[[note#heading]]` matching and
 * subpath resolution still compare the raw source text.
 */
export function outlineLabel(text: string): string {
  const stripped = text.replace(INLINE_HTML_RE, "").replace(/\s+/g, " ").trim();
  return stripped === "" ? text : stripped;
}

/** Build rows and child info from the flat heading list. A row has children
 *  when the next heading is a deeper level (`next.level > heading.level`), the
 *  same nesting rule the reading-view heading fold uses. */
export function buildRows(headings: HeadingRef[]): OutlineRow[] {
  return headings.map((heading, index) => {
    const next = headings[index + 1];
    return {
      index,
      heading,
      hasChildren: next !== undefined && next.level > heading.level,
    };
  });
}
