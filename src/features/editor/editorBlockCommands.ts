/**
 * Issue #395 — block-level move / copy / select for AsciiDoc and Markdown.
 *
 * A "block" is a whole-line range [from, to) (trailing newline excluded):
 *  - `.adoc`: boundaries come from `asciidocLanguage.ts`'s `scanAsciiDocLine`
 *    block state (`----` / `....` / `++++` / `$$$$` verbatim fences, `////`
 *    comments, `====` / `****` / `____` / `--` compound blocks) plus `|===`
 *    tables and `[source]` / `[#anchor]` block attribute lines. Blank lines
 *    INSIDE a delimited block never split it, and attribute lines travel with
 *    the block they annotate. Headings, list items (with continuation lines)
 *    and paragraphs are their own blocks.
 *  - Markdown: the syntax tree's top-level blocks plus the same overlay
 *    expansion as `deleteParagraph` (frontmatter guard, block math, `%%…%%`
 *    comments), so a Lezer-split overlay is never truncated.
 *
 * Move/copy/select are each a single CM transaction (undo in one step, normal
 * dirty → autosave via the DocumentManager path — no direct vault write).
 * Selection endpoints are remapped relative to their moved block; copy inserts
 * after the block so the original selection offsets stay untouched.
 *
 * No default hotkeys: `Alt+Arrow` / `Shift+Alt+Arrow` belong to line motion,
 * `Mod+Alt+ArrowUp/Down` to CM's addCursor, and `Mod+Shift+ArrowUp/Down`
 * shadows macOS select-to-doc-edge. The commands stay palette-discoverable and
 * user-rebindable without stealing any key (same convention as
 * `editor:delete-paragraph`).
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { t, type I18nKey } from "@core/i18n";
import { editorPathFacet } from "@core/editorContext";
import { formatOfPath } from "@core/parsers/indexable";
import {
  initialAdocBlockState,
  scanAsciiDocLine,
  type AdocBlockState,
  type AdocToken,
} from "./asciidocLanguage";
import type { EditorCommandsApp } from "./editorCommands";
import { blockMathRanges, frontmatterEnd } from "./editorEditCommands";
import { commentSpans } from "./formatCommands";

/** Whole-line block range: `from` = first line start, `to` = last line end. */
export interface BlockRange {
  from: number;
  to: number;
}

/** 0-based line indices, `end` exclusive. */
interface LineSpan {
  start: number;
  end: number;
}

interface LineScan {
  text: string;
  blank: boolean;
  tokens: AdocToken[];
  before: AdocBlockState;
  after: AdocBlockState;
}

const ADOC_TABLE_DELIM_RE = /^\|={3,}\s*$/;

function inAnyRegion(s: AdocBlockState): boolean {
  return s.inCode || s.inComment || s.inCompound;
}

function hasToken(line: LineScan, ...types: AdocToken["type"][]): boolean {
  return types.some((type) => line.tokens.some((tk) => tk.type === type));
}

function scanAdocLines(lines: readonly string[]): LineScan[] {
  let state = initialAdocBlockState();
  return lines.map((text) => {
    const before = state;
    const { tokens, state: after } = scanAsciiDocLine(text, before);
    state = after;
    return { text, blank: text.trim() === "", tokens, before, after };
  });
}

/** Verbatim fences / block comments / compound blocks from the lexer state. */
function adocRegions(scan: readonly LineScan[]): LineSpan[] {
  const out: LineSpan[] = [];
  for (let i = 0; i < scan.length; i += 1) {
    if (inAnyRegion(scan[i].before) || !inAnyRegion(scan[i].after)) continue;
    let end = scan.length;
    for (let k = i + 1; k < scan.length; k += 1) {
      if (!inAnyRegion(scan[k].after)) {
        end = k + 1;
        break;
      }
    }
    out.push({ start: i, end });
    i = end - 1;
  }
  return out;
}

/** `|===` … `|===` tables (the lexer has no table state). */
function adocTables(scan: readonly LineScan[]): LineSpan[] {
  const out: LineSpan[] = [];
  for (let i = 0; i < scan.length; i += 1) {
    if (inAnyRegion(scan[i].before) || inAnyRegion(scan[i].after)) continue;
    const open = ADOC_TABLE_DELIM_RE.exec(scan[i].text);
    if (!open) continue;
    const delim = open[0].trimEnd();
    let end = i + 1;
    for (let k = i + 1; k < scan.length; k += 1) {
      if (inAnyRegion(scan[k].before) || inAnyRegion(scan[k].after)) continue;
      const close = ADOC_TABLE_DELIM_RE.exec(scan[k].text);
      if (close && close[0].trimEnd() === delim) {
        end = k + 1;
        break;
      }
    }
    out.push({ start: i, end });
    i = end - 1;
  }
  return out;
}

/** A line that cannot be a plain paragraph/list continuation. */
function isFlowStop(scan: readonly LineScan[], i: number): boolean {
  const line = scan[i];
  return (
    line.blank ||
    inAnyRegion(line.before) ||
    inAnyRegion(line.after) ||
    ADOC_TABLE_DELIM_RE.test(line.text) ||
    hasToken(line, "heading", "listMark", "blockAttr", "attrName", "fence")
  );
}

/** Include contiguous `[source,ts]` / `[#anchor]` / `[[anchor]]` lines above a block. */
function leadingAttrStart(scan: readonly LineScan[], start: number): number {
  let s = start;
  while (
    s > 0 &&
    !scan[s - 1].blank &&
    !inAnyRegion(scan[s - 1].before) &&
    !inAnyRegion(scan[s - 1].after) &&
    hasToken(scan[s - 1], "blockAttr")
  ) {
    s -= 1;
  }
  return s;
}

function findAdocBlockAt(
  scan: readonly LineScan[],
  regions: readonly LineSpan[],
  tables: readonly LineSpan[],
  idx: number,
): LineSpan | null {
  const line = scan[idx];
  if (line.blank) return null;

  const region = regions.find((r) => idx >= r.start && idx < r.end);
  if (region) return { start: leadingAttrStart(scan, region.start), end: region.end };

  const table = tables.find((r) => idx >= r.start && idx < r.end);
  if (table) return { start: leadingAttrStart(scan, table.start), end: table.end };

  // An attribute line attaches to the block directly below it (contiguous
  // attributes + heading / list item / delimited block / paragraph).
  if (hasToken(line, "blockAttr", "attrName")) {
    let start = idx;
    while (
      start > 0 &&
      !scan[start - 1].blank &&
      !inAnyRegion(scan[start - 1].before) &&
      hasToken(scan[start - 1], "blockAttr", "attrName")
    ) {
      start -= 1;
    }
    let attrEnd = start;
    while (attrEnd < scan.length && hasToken(scan[attrEnd], "blockAttr", "attrName")) attrEnd += 1;
    if (attrEnd >= scan.length) return { start, end: attrEnd };
    const nextRegion = regions.find((r) => attrEnd >= r.start && attrEnd < r.end);
    if (nextRegion && nextRegion.start === attrEnd) return { start, end: nextRegion.end };
    const nextTable = tables.find((r) => attrEnd >= r.start && attrEnd < r.end);
    if (nextTable && nextTable.start === attrEnd) return { start, end: nextTable.end };
    let end = attrEnd + 1;
    if (!isFlowStop(scan, attrEnd)) {
      while (end < scan.length && !isFlowStop(scan, end)) end += 1;
    }
    return { start, end };
  }

  // Heading / list item starts a new block; a plain continuation line walks
  // back to the first line of its flow block, then includes leading attributes.
  let start = idx;
  if (!hasToken(line, "heading", "listMark")) {
    while (start > 0 && !isFlowStop(scan, start - 1)) start -= 1;
  }
  start = leadingAttrStart(scan, start);
  let end = idx + 1;
  while (end < scan.length && !isFlowStop(scan, end)) end += 1;
  return { start, end };
}

function adocBlockSpans(scan: readonly LineScan[]): LineSpan[] {
  const regions = adocRegions(scan);
  const tables = adocTables(scan);
  const spans: LineSpan[] = [];
  for (let i = 0; i < scan.length; ) {
    if (scan[i].blank) {
      i += 1;
      continue;
    }
    const span = findAdocBlockAt(scan, regions, tables, i);
    if (!span) {
      i += 1;
      continue;
    }
    spans.push(span);
    i = span.end;
  }
  return spans;
}

function spansToRanges(doc: Text, spans: readonly LineSpan[]): BlockRange[] {
  const fm = frontmatterEnd(doc);
  const out: BlockRange[] = [];
  for (const span of spans) {
    const from = doc.line(span.start + 1).from;
    const to = doc.line(span.end).to;
    if (from < fm) continue;
    out.push({ from, to });
  }
  return out;
}

function markdownBlockRanges(state: EditorState): BlockRange[] {
  const doc = state.doc;
  const fm = frontmatterEnd(doc);
  ensureSyntaxTree(state, doc.length, 500);
  const tree = syntaxTree(state);
  const overlays = [...blockMathRanges(doc), ...commentSpans(state, true)];
  const raw: BlockRange[] = [];
  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    let from = child.from;
    let to = child.to;
    // Same intersection-fixpoint overlay expansion as deleteParagraph (R197).
    for (let changed = true; changed; ) {
      changed = false;
      for (const r of overlays) {
        if (r.from < to && r.to > from && (r.from < from || r.to > to)) {
          from = Math.min(from, r.from);
          to = Math.max(to, r.to);
          changed = true;
        }
      }
    }
    from = doc.lineAt(from).from;
    to = doc.lineAt(Math.max(from, to - 1)).to;
    if (from < fm) continue;
    raw.push({ from, to });
  }
  raw.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: BlockRange[] = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else merged.push({ ...r });
  }
  return merged;
}

/** All non-overlapping block ranges in document order (frontmatter excluded). */
export function findAllBlockRanges(state: EditorState): BlockRange[] {
  const format = formatOfPath(state.facet(editorPathFacet)());
  if (format === "adoc") {
    const lines = state.doc.toString().split("\n");
    const scan = scanAdocLines(lines);
    return spansToRanges(state.doc, adocBlockSpans(scan));
  }
  return markdownBlockRanges(state);
}

function blockIndexOf(state: EditorState, pos: number): { blocks: BlockRange[]; index: number } | null {
  const blocks = findAllBlockRanges(state);
  const index = blocks.findIndex((b) => pos >= b.from && pos <= b.to);
  return index < 0 ? null : { blocks, index };
}

/** The block containing `pos` (defaults to the main cursor), or null in a blank
 *  gap / frontmatter. A caret at the end of a block's last line belongs to it. */
export function findBlockRange(
  state: EditorState,
  pos: number = state.selection.main.head,
): BlockRange | null {
  for (const r of findAllBlockRanges(state)) {
    if (pos >= r.from && pos <= r.to) return r;
    if (r.from > pos) break;
  }
  return null;
}

/** Offset of (line, column) inside a text block, clamped to its bounds. */
function offsetInText(text: string, line: number, col: number): number {
  const lines = text.split("\n");
  const l = Math.max(0, Math.min(line, lines.length - 1));
  let off = 0;
  for (let i = 0; i < l; i += 1) off += lines[i].length + 1;
  return off + Math.min(col, lines[l].length);
}

/** Swap two adjacent blocks in one transaction, keeping the blank-line gap
 *  between them in place: `A + gap + B` → `B + gap + A`. Selection endpoints
 *  are mapped by (line, column) relative to the block they were in, so the
 *  caret/selection follows its block even when the two blocks differ in size. */
function swapBlocks(view: EditorView, direction: -1 | 1): boolean {
  const { state } = view;
  const found = blockIndexOf(state, state.selection.main.head);
  if (!found) return false;
  const { blocks, index } = found;
  const other = index + direction;
  if (other < 0 || other >= blocks.length) return false;
  const doc = state.doc;
  const first = Math.min(index, other);
  const a = blocks[first];
  const b = blocks[first + 1];
  const textA = doc.sliceString(a.from, a.to);
  const textB = doc.sliceString(b.from, b.to);
  const gap = doc.sliceString(a.to, b.from);
  const newBStart = a.from + textB.length + gap.length;
  const aLine = doc.lineAt(a.from).number;
  const bLine = doc.lineAt(b.from).number;
  const map = (p: number): number => {
    if (p >= a.from && p <= a.to) {
      // A's text moves to newBStart; B's text moves to a.from.
      const l = doc.lineAt(p);
      return newBStart + offsetInText(textA, l.number - aLine, p - l.from);
    }
    if (p >= b.from && p <= b.to) {
      const l = doc.lineAt(p);
      return a.from + offsetInText(textB, l.number - bLine, p - l.from);
    }
    if (p > a.to && p < b.from) return a.to + textB.length + (p - a.to);
    return p;
  };
  const entries = state.selection.ranges.map((r, i) => ({
    i,
    range: EditorSelection.range(map(r.anchor), map(r.head)),
  }));
  entries.sort((a2, b2) => a2.range.from - b2.range.from || a2.range.to - b2.range.to);
  const mainIndex = entries.findIndex((e) => e.i === state.selection.mainIndex);
  view.dispatch({
    changes: { from: a.from, to: b.to, insert: textB + gap + textA },
    selection: EditorSelection.create(
      entries.map((e) => e.range),
      mainIndex >= 0 ? mainIndex : 0,
    ),
    userEvent: "move",
    scrollIntoView: true,
  });
  return true;
}

/** Duplicate the current block immediately below it (single transaction). */
export function copyBlock(view: EditorView): boolean {
  const { state } = view;
  const found = blockIndexOf(state, state.selection.main.head);
  if (!found) return false;
  const { blocks, index } = found;
  const doc = state.doc;
  const from = blocks[index].from;
  const to = index + 1 < blocks.length ? blocks[index + 1].from : doc.length;
  const segment = doc.sliceString(from, to);
  const gapBefore = index > 0 ? doc.sliceString(blocks[index - 1].to, from) : "\n";
  // A last block at EOF has no trailing separator; reuse the gap before it so
  // the duplicate is not glued to the original line.
  const insert = to === doc.length && !segment.endsWith("\n") ? gapBefore + segment : segment;
  if (insert.length === 0) return false;
  view.dispatch({ changes: { from: to, insert }, userEvent: "input" });
  return true;
}

/** Select the whole block at the cursor without changing the document. */
export function selectBlock(view: EditorView): boolean {
  const range = findBlockRange(view.state);
  if (!range) return false;
  const main = view.state.selection.main;
  if (main.from === range.from && main.to === range.to && view.state.selection.ranges.length === 1) {
    return false;
  }
  view.dispatch({ selection: EditorSelection.single(range.from, range.to), scrollIntoView: true });
  return true;
}

export const moveBlockUp = (view: EditorView): boolean => swapBlocks(view, -1);
export const moveBlockDown = (view: EditorView): boolean => swapBlocks(view, 1);

interface BlockSpec {
  id: string;
  nameKey: I18nKey;
  cmd: (view: EditorView) => boolean;
}

const BLOCK_COMMANDS: ReadonlyArray<BlockSpec> = [
  { id: "editor:move-block-up", nameKey: "cmd.moveBlockUp", cmd: moveBlockUp },
  { id: "editor:move-block-down", nameKey: "cmd.moveBlockDown", cmd: moveBlockDown },
  { id: "editor:copy-block", nameKey: "cmd.copyBlock", cmd: copyBlock },
  { id: "editor:select-block", nameKey: "cmd.selectBlock", cmd: selectBlock },
];

export function registerEditorBlockCommands(
  app: EditorCommandsApp,
  getView: () => EditorView | null,
): Array<() => void> {
  return BLOCK_COMMANDS.map((spec) =>
    app.commands.register({
      id: spec.id,
      name: () => t(spec.nameKey),
      available: () => getView() !== null,
      callback: () => {
        const view = getView();
        if (!view) return;
        spec.cmd(view);
        view.focus();
      },
    }),
  );
}
