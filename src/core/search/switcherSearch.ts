import type { AnchorRef, BlockRef, HeadingRef, NoteMetadata } from "../types";
import { switcherMaxResults } from "../appearance";
import { fuzzyMatch } from "./fuzzy";

/**
 * R38 Quick Switcher sub-modes. The Quick Switcher reads a leading sigil to pick
 * a mode (mirrors the Quick Switcher++ standalone modes):
 *   - `#query` → search HEADINGS across the vault (heading text fuzzy match)
 *   - `^query` → search BLOCKS across the vault (block id fuzzy match)
 *   - `@query` / `anchor:query` → search ANCHORS across the vault (#383)
 *   - otherwise → file mode (handled in the component).
 *
 * The match logic is a PURE function over `metadata.getAll()` so the live modal,
 * the browser E2E, and the desktop probe all drive one source of truth — same
 * pattern as core/format.ts (R33) / core/bracketWrap.ts (R35). The component owns
 * only rendering + navigation (openFile + requestReveal to the hit's span).
 */

export type SwitcherMode = "file" | "heading" | "block" | "anchor";

export interface HeadingHit {
  path: string;
  heading: HeadingRef;
  /** fuzzy-match indices into heading.text (empty in browse mode) */
  indices: number[];
  score: number;
}

export interface BlockHit {
  path: string;
  block: BlockRef;
  /** fuzzy-match indices into block.id (empty in browse mode) */
  indices: number[];
  score: number;
}

/** Issue #383: an AsciiDoc `[[id]]` / `[#id]` anchor hit. `anchor.exact` is
 *  carried through so the UI can label Tier-1 approximate anchors honestly. */
export interface AnchorHit {
  path: string;
  anchor: AnchorRef;
  /** fuzzy-match indices into anchor.id (empty in browse mode) */
  indices: number[];
  score: number;
}

/** Case-insensitive `anchor:` operator alias for the `@` sigil. */
const ANCHOR_OPERATOR_RE = /^anchor:/i;

/** Pick the mode from the raw query's leading sigil / operator. */
export function switcherMode(query: string, anchorModeEnabled = true): SwitcherMode {
  if (anchorModeEnabled && (query.startsWith("@") || ANCHOR_OPERATOR_RE.test(query))) return "anchor";
  return query.startsWith("#") ? "heading" : query.startsWith("^") ? "block" : "file";
}

/** Strip the leading mode sigil (`#`/`^`/`@`) or `anchor:` operator and surrounding space. */
export function stripSigil(query: string, anchorModeEnabled = true): string {
  const mode = switcherMode(query, anchorModeEnabled);
  if (mode === "file") return query.trim();
  if (mode === "anchor" && ANCHOR_OPERATOR_RE.test(query)) {
    return query.slice("anchor:".length).trim();
  }
  return query.slice(1).trim();
}

/** Order metadata so the active file comes first (browse-mode priority). */
function activeFirst(metas: NoteMetadata[], activeFile: string | null): NoteMetadata[] {
  if (!activeFile) return metas;
  return [...metas].sort(
    (a, b) => Number(b.path === activeFile) - Number(a.path === activeFile),
  );
}

/**
 * Vault-wide heading search. Empty query = browse (active file's headings first,
 * then the rest, capped). Non-empty = fuzzy match on heading text, score-sorted.
 */
export function searchHeadings(
  metas: NoteMetadata[],
  query: string,
  activeFile: string | null,
  cap: number = switcherMaxResults.get(),
): HeadingHit[] {
  const q = query.trim();
  if (!q) {
    const out: HeadingHit[] = [];
    for (const m of activeFirst(metas, activeFile)) {
      for (const heading of m.headings) {
        out.push({ path: m.path, heading, indices: [], score: 0 });
        if (out.length >= cap) return out;
      }
    }
    return out;
  }
  const hits: HeadingHit[] = [];
  for (const m of metas) {
    for (const heading of m.headings) {
      const fm = fuzzyMatch(q, heading.text);
      if (fm) hits.push({ path: m.path, heading, indices: fm.indices, score: fm.score });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  if (hits.length > cap) hits.length = cap;
  return hits;
}

/**
 * Vault-wide block search (by block id — BlockRef carries no text). Empty query =
 * browse (active file first, capped). Non-empty = fuzzy match on block id.
 */
export function searchBlocks(
  metas: NoteMetadata[],
  query: string,
  activeFile: string | null,
  cap: number = switcherMaxResults.get(),
): BlockHit[] {
  const q = query.trim();
  if (!q) {
    const out: BlockHit[] = [];
    for (const m of activeFirst(metas, activeFile)) {
      for (const block of m.blocks) {
        out.push({ path: m.path, block, indices: [], score: 0 });
        if (out.length >= cap) return out;
      }
    }
    return out;
  }
  const hits: BlockHit[] = [];
  for (const m of metas) {
    for (const block of m.blocks) {
      const fm = fuzzyMatch(q, block.id);
      if (fm) hits.push({ path: m.path, block, indices: fm.indices, score: fm.score });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  if (hits.length > cap) hits.length = cap;
  return hits;
}

/**
 * Vault-wide AsciiDoc anchor search (`AnchorRef` from the Tier-1 scan). Empty
 * query = browse (active file first, capped). Non-empty = fuzzy match on anchor
 * id; exact anchors outrank approximate ones on an equal fuzzy score.
 */
export function searchAnchors(
  metas: NoteMetadata[],
  query: string,
  activeFile: string | null,
  cap: number = switcherMaxResults.get(),
): AnchorHit[] {
  const q = query.trim();
  if (!q) {
    const out: AnchorHit[] = [];
    for (const m of activeFirst(metas, activeFile)) {
      for (const anchor of m.anchors ?? []) {
        out.push({ path: m.path, anchor, indices: [], score: 0 });
        if (out.length >= cap) return out;
      }
    }
    return out;
  }
  const hits: AnchorHit[] = [];
  for (const m of metas) {
    for (const anchor of m.anchors ?? []) {
      const fm = fuzzyMatch(q, anchor.id);
      if (fm) hits.push({ path: m.path, anchor, indices: fm.indices, score: fm.score });
    }
  }
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.anchor.exact) - Number(a.anchor.exact) ||
      a.path.localeCompare(b.path) ||
      a.anchor.from - b.anchor.from,
  );
  if (hits.length > cap) hits.length = cap;
  return hits;
}
