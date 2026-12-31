/**
 * Heading/list folding (R17): codeFolding + foldGutter + a custom foldService
 * implementing the frozen semantics from ARCHITECTURE.adoc "Round 17 additions",
 * plus the standard fold keymap. Fold state lives in the EditorState, so a
 * live<->source compartment reconfigure keeps it; a view rebuild drops it
 * (explicit non-persistence, recorded in the contract).
 *
 * Frozen foldService semantics:
 * - heading: an ATXHeading1-6 OR SetextHeading1-2 node at line start (syntaxTree —
 *   headings inside fences are never parsed as headings) folds from the heading
 *   line's end to the section end: the end of the line before the next line-start
 *   heading (ATX or Setext) with level <= the current one, or doc end when there is
 *   no successor. A Setext heading spans text + `===`/`---` underline but its fold
 *   point is on the first (text) line, so folding it hides the underline + section
 *   (R54 — Setext was deferred in R17, now in scope).
 * - list item: a ListItem spanning more than one line folds from its first
 *   line's end to node.to (covering nested children/continuation lines);
 *   nested ListItems provide their own fold points on their own first lines.
 */
import {
  codeFolding,
  ensureSyntaxTree,
  foldCode,
  foldEffect,
  foldGutter,
  foldService,
  foldedRanges,
  syntaxTree,
  unfoldAll,
  unfoldCode,
} from "@codemirror/language";
import { type EditorState, type Extension, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { foldHeading } from "@core/appearance";
import { formatOfPath } from "@core/parsers/indexable";
import { editorPathFacet } from "@core/editorContext";
import { initialAdocBlockState, scanAsciiDocLine } from "./asciidocLanguage";

const ATX_HEADING_RE = /^ATXHeading([1-6])$/;
// R54: SetextHeading1/2 = a text line underlined by `===` (h1) / `---` (h2). The
// node spans BOTH lines; its fold point sits on the first (text) line.
const SETEXT_HEADING_RE = /^SetextHeading([12])$/;

/** Heading level (1-6) for an ATX *or* Setext heading node, else null. Unifies
 *  the two so a Setext heading both folds and terminates sections (R54). */
function headingLevel(name: string): number | null {
  const atx = ATX_HEADING_RE.exec(name);
  if (atx) return Number(atx[1]);
  const setext = SETEXT_HEADING_RE.exec(name);
  if (setext) return Number(setext[1]);
  return null;
}

type FoldRange = { from: number; to: number } | null;

/** A heading node "owns" its line when only whitespace precedes it (ATX
 *  headings may be indented up to 3 spaces; "- # x" inside a list does not
 *  count — review fix: the previous exact line-start check made indented
 *  headings unfoldable AND invisible as section terminators). */
function ownsLine(state: EditorState, lineFrom: number, nodeFrom: number): boolean {
  return (
    state.doc.lineAt(nodeFrom).from === lineFrom &&
    state.doc.sliceString(lineFrom, nodeFrom).trim() === ""
  );
}

/**
 * End offset of the frontmatter block ("---" first line .. closing "---"/"...")
 * or 0 when the document has none. The markdown parser knows nothing about
 * YAML — a "# comment" inside frontmatter parses as a real ATXHeading, and
 * folding it would hide the whole body (review fix). Cached per doc identity
 * (Text is immutable; the gutter queries many lines against the same doc).
 */
const fmCache = new WeakMap<object, number>();
function frontmatterEnd(state: EditorState): number {
  const doc = state.doc;
  const cached = fmCache.get(doc);
  if (cached !== undefined) return cached;
  let end = 0;
  if (doc.lines > 1 && doc.line(1).text === "---") {
    for (let i = 2; i <= doc.lines; i++) {
      const l = doc.line(i);
      if (l.text === "---" || l.text === "...") {
        end = l.to;
        break;
      }
    }
  }
  fmCache.set(doc, end);
  return end;
}

/**
 * Section end for a heading of `level` whose line ends at `lineEnd`: the end
 * of the line preceding the next line-owning heading (ATX *or* Setext, R54) with
 * level <= `level`, or doc.length when no such heading follows. Cursor-based
 * forward walk with a real early exit (tree.iterate cannot abort across siblings —
 * on large documents that made every gutter query O(doc), review fix).
 */
function headingSectionEnd(state: EditorState, level: number, lineEnd: number): number {
  const doc = state.doc;
  const cursor = syntaxTree(state).cursorAt(lineEnd, 1);
  do {
    const lvl = headingLevel(cursor.name);
    // cursor.from > lineEnd excludes the current heading; a Setext node's own
    // HeaderMark (`===`) sits past lineEnd but headingLevel() returns null for it.
    if (lvl !== null && cursor.from > lineEnd && lvl <= level) {
      const line = doc.lineAt(cursor.from);
      if (ownsLine(state, line.from, cursor.from)) {
        return doc.lineAt(line.from - 1).to;
      }
    }
  } while (cursor.next());
  return doc.length;
}

/**
 * A ListItem's node.to may land on the start of the following line (trailing
 * newline included) — back up to the previous line's end so folding never
 * swallows the next line.
 */
function trimTrailingNewline(state: EditorState, to: number): number {
  return to > 0 && state.doc.lineAt(to).from === to ? state.doc.lineAt(to - 1).to : to;
}

/** The frozen foldService: heading sections (ATX + Setext, R54) + multi-line list
 *  items. Exported so the always-on probe can assert the pure fold-range geometry.
 *  R156: `foldHeadingOn` gates the heading branch (Obsidian "Fold heading"); default true →
 *  3-arg callers (probe) keep the original behavior. (The list branch is NOT gated — see
 *  the foldHeading note in appearance.ts for why "Fold indent" can't be done here.) */
export function markdownFoldRange(
  state: EditorState,
  lineStart: number,
  lineEnd: number,
  foldHeadingOn = true,
): FoldRange {
  // frontmatter lines never fold — the parser sees YAML as markdown
  if (lineStart < frontmatterEnd(state)) return null;
  let result: FoldRange = null;
  syntaxTree(state).iterate({
    from: lineStart,
    to: lineEnd,
    enter: (n) => {
      if (result) return false;
      // ATX headings own a single line; a SetextHeading node spans text + underline
      // but its `from` is on the (first) text line, so the same ownsLine + lineEnd
      // fold-from point works for both. Section end walks ATX *and* Setext terminators.
      const level = headingLevel(n.name);
      if (foldHeadingOn && level !== null && ownsLine(state, lineStart, n.from)) {
        const end = headingSectionEnd(state, level, lineEnd);
        if (end > lineEnd) result = { from: lineEnd, to: end };
        // a heading line folds as a section or not at all
        return false;
      }
      // a ListItem whose first line is this line (n.from may sit after the
      // line's indentation, hence >= lineStart instead of === lineStart)
      if (n.name === "ListItem" && n.from >= lineStart) {
        const end = trimTrailingNewline(state, n.to);
        if (end > lineEnd) {
          result = { from: lineEnd, to: end };
          return false;
        }
        // single-line item — nothing nested on the same line reaches further
        return false;
      }
      return undefined;
    },
  });
  return result;
}

/* ---------------- AsciiDoc heading folding (T-071 / D-045) ---------------- */

/** A real AsciiDoc heading collected by the batch-1 line scanner. Coordinates are
 *  source offsets; `line` is the 0-based line number in the document. */
interface AdocHeadingMarker {
  line: number;
  level: number;
  from: number;
  to: number;
}

/** Split preserving exact offsets (mirrors `parsers/asciidoc.ts`): every line's
 *  `end` excludes a trailing CR so LF and CRLF both stay byte-aligned. */
function splitAdocLines(source: string): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) !== 10) continue;
    const end = i > start && source.charCodeAt(i - 1) === 13 ? i - 1 : i;
    out.push({ text: source.slice(start, end), start, end });
    start = i + 1;
  }
  out.push({ text: source.slice(start), start, end: source.length });
  return out;
}

/** Setext underline rules: `===` → H1, `---` → H2. Real fences (`====` example,
 *  `----` listing) are matched separately so their delimiter is never an underline. */
const SETEXT_EQUALS = /^={3,}\s*$/;
const SETEXT_DASH = /^-{3,}\s*$/;
const EXAMPLE_FENCE = /^====\s*$/;
const LISTING_FENCE = /^-{4,}\s*$/;

/**
 * Collect the document's real AsciiDoc headings by reusing the batch-1 lexer
 * (`scanAsciiDocLine`): `----`/`....`/`++++`/`$$$$` verbatim blocks, `////` block
 * comments, `[source,…]` blocks, compound blocks and `//` line comments all keep
 * their block state threaded, so an `=`-prefixed line inside those regions is NOT
 * a heading. Setext underline headings (text line + `===`/`---` rule) are picked
 * up in a second adjacent-pair pass. Pure — no CodeMirror view, no state outside
 * the returned list.
 */
export function collectAdocHeadings(source: string): AdocHeadingMarker[] {
  const lines = splitAdocLines(source);
  let state = initialAdocBlockState();
  const headings: AdocHeadingMarker[] = [];
  const flags: Array<{ skip: boolean; atx: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const res = scanAsciiDocLine(lines[i].text, state);
    state = res.state;
    const heading = res.tokens.find((tk) => tk.type === "heading");
    const fence = res.tokens.some((tk) => tk.type === "fence");
    if (heading) {
      headings.push({ line: i, level: heading.level ?? 1, from: lines[i].start, to: lines[i].end });
    }
    flags.push({
      skip: fence || res.state.inCode || res.state.inComment || res.state.inCompound,
      atx: heading !== undefined,
    });
  }
  for (let i = 0; i < lines.length - 1; i++) {
    const flag = flags[i];
    if (!flag || flag.skip || flag.atx) continue;
    if (lines[i].text.trim() === "") continue;
    const next = lines[i + 1];
    if (flags[i + 1]?.skip) continue;
    let level = 0;
    if (SETEXT_EQUALS.test(next.text) && !EXAMPLE_FENCE.test(next.text)) level = 1;
    else if (SETEXT_DASH.test(next.text) && !LISTING_FENCE.test(next.text)) level = 2;
    if (level === 0) continue;
    if (headings.some((h) => h.line === i)) continue;
    // Fold point sits on the text line (mirrors the Markdown Setext path): the
    // underline rule itself folds away with the section body.
    headings.push({ line: i, level, from: lines[i].start, to: lines[i].end });
  }
  return headings;
}

/** End offset of the line preceding a line that starts at `lineStart` (excludes
 *  the line break; backs off a CR on CRLF), mirroring the markdown path's
 *  `doc.lineAt(line.from - 1).to`. */
function prevLineEnd(source: string, lineStart: number): number {
  if (lineStart <= 0) return 0;
  const nl = lineStart - 1;
  return nl > 0 && source.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
}

/**
 * Pure section range for the heading on `targetLine` (0-based). Folds from the
 * heading line's end to the end of the line before the next heading of the same
 * or higher level (`level <= target.level`); the last section runs to EOF. Returns
 * null when the line is not a heading, "Fold heading" is off, or the section has
 * nothing to hide. Input is the source string + line number, so it is unit-testable
 * without a CodeMirror view.
 */
export function foldAdocSection(
  source: string,
  targetLine: number,
  foldHeadingOn = true,
): FoldRange {
  if (!foldHeadingOn || targetLine < 0) return null;
  const headings = collectAdocHeadings(source);
  const target = headings.find((h) => h.line === targetLine);
  if (!target) return null;
  let to = source.length;
  for (const h of headings) {
    if (h.line > target.line && h.level <= target.level) {
      to = prevLineEnd(source, h.from);
      break;
    }
  }
  if (to <= target.to) return null;
  return { from: target.to, to };
}

/** Per-doc heading cache: the gutter re-queries many lines against one immutable
 *  Text, so the scanner result is memoized on the doc identity (same idiom as the
 *  markdown frontmatter cache). */
const adocHeadingCache = new WeakMap<object, AdocHeadingMarker[]>();

function cachedAdocHeadings(state: EditorState): AdocHeadingMarker[] {
  const doc = state.doc;
  const cached = adocHeadingCache.get(doc);
  if (cached) return cached;
  const headings = collectAdocHeadings(state.doc.toString());
  adocHeadingCache.set(doc, headings);
  return headings;
}

/** CM adapter over the pure `foldAdocSection`: resolves offsets against the editor
 *  doc so CRLF handling matches the markdown fold path. */
export function adocFoldRange(
  state: EditorState,
  lineStart: number,
  _lineEnd: number,
  foldHeadingOn = true,
): FoldRange {
  if (!foldHeadingOn) return null;
  const lineNo = state.doc.lineAt(lineStart).number - 1;
  const headings = cachedAdocHeadings(state);
  const target = headings.find((h) => h.line === lineNo);
  if (!target) return null;
  let to = state.doc.length;
  for (const h of headings) {
    if (h.line > target.line && h.level <= target.level) {
      to = state.doc.lineAt(state.doc.line(h.line + 1).from - 1).to;
      break;
    }
  }
  if (to <= target.to) return null;
  return { from: target.to, to };
}

/**
 * AsciiDoc foldService — high precedence like the markdown one, consulted before
 * any library fold source. Only `.adoc` views install this (see
 * `buildEditorExtensions` / the EditorPane compartment); the Markdown path keeps
 * `markdownFoldService` byte-for-byte unchanged.
 */
export function adocFoldService(foldHeadingOn: boolean): Extension {
  return Prec.high(
    foldService.of((state, from, to) => adocFoldRange(state, from, to, foldHeadingOn)),
  );
}

/* ---------------- optional RST / Djot heading folding (#266) ---------------- */

const RST_ADORNMENTS = new Set(["=", "-", "~", "^", '"', "'", "`", ":", ".", "_", "*", "+", "#"]);
const DJOT_HEADING = /^(={1,6})\s+(.+)$/;

interface RstDjotHeadingMarker {
  line: number;
  level: number;
  from: number;
  to: number;
}

function rstAdornment(line: string, titleLen: number): string | null {
  const trimmed = line.trim();
  if (trimmed.length < 2 || trimmed.length < titleLen) return null;
  const ch = trimmed[0];
  if (!RST_ADORNMENTS.has(ch)) return null;
  for (let i = 1; i < trimmed.length; i += 1) {
    if (trimmed[i] !== ch) return null;
  }
  return ch;
}

/** Pure heading collection for `.rst` (adornment under/overlines) and `.djot`
 *  (`= ...` headings). Each marker's `line` is the fold point (0-based). */
export function collectRstDjotHeadings(source: string, fmt: "rst" | "djot"): RstDjotHeadingMarker[] {
  const lines = source.split("\n");
  const headings: RstDjotHeadingMarker[] = [];
  const levels = new Map<string, number>();
  const levelOf = (ch: string): number => {
    let level = levels.get(ch);
    if (level === undefined) {
      level = Math.min(6, levels.size + 1);
      levels.set(ch, level);
    }
    return level;
  };
  // Single pass over line offsets: the old per-call accumulation made
  // collectRstDjotHeadings O(N²) on large documents.
  const starts = new Array<number>(lines.length);
  let at = 0;
  for (let i = 0; i < lines.length; i += 1) {
    starts[i] = at;
    at += lines[i].length + 1;
  }
  const lineStart = (idx: number): number => starts[idx] ?? 0;
  const lineEnd = (idx: number): number => lineStart(idx) + lines[idx].length;

  if (fmt === "djot") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = DJOT_HEADING.exec(lines[i]);
      if (m) headings.push({ line: i, level: m[1].length, from: lineStart(i), to: lineEnd(i) });
    }
    return headings;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    const chOver = rstAdornment(text, 0);
    if (chOver && i + 2 < lines.length) {
      const title = lines[i + 1].trim();
      if (title && rstAdornment(lines[i + 2], title.length) === chOver) {
        headings.push({ line: i + 1, level: levelOf(chOver), from: lineStart(i + 1), to: lineEnd(i + 1) });
        i += 2;
        continue;
      }
    }
    if (chOver !== null || text.trim() === "" || text.startsWith(".. ")) continue;
    const under = i + 1 < lines.length ? rstAdornment(lines[i + 1], text.trim().length) : null;
    if (under) {
      headings.push({ line: i, level: levelOf(under), from: lineStart(i), to: lineEnd(i) });
      i += 1;
    }
  }
  return headings;
}

/** Pure section fold range for RST / Djot (mirrors `foldAdocSection`). */
export function foldRstDjotSection(
  source: string,
  targetLine: number,
  fmt: "rst" | "djot",
  foldHeadingOn = true,
): FoldRange {
  if (!foldHeadingOn || targetLine < 0) return null;
  const headings = collectRstDjotHeadings(source, fmt);
  const target = headings.find((h) => h.line === targetLine);
  if (!target) return null;
  let to = source.length;
  for (const h of headings) {
    if (h.line > target.line && h.level <= target.level) {
      to = prevLineEnd(source, h.from);
      break;
    }
  }
  if (to <= target.to) return null;
  return { from: target.to, to };
}

const rstDjotHeadingCache = new WeakMap<object, RstDjotHeadingMarker[]>();

/** CM adapter over `foldRstDjotSection`. */
export function rstDjotFoldRange(
  state: EditorState,
  lineStart: number,
  _lineEnd: number,
  fmt: "rst" | "djot",
  foldHeadingOn = true,
): FoldRange {
  if (!foldHeadingOn) return null;
  const lineNo = state.doc.lineAt(lineStart).number - 1;
  const doc = state.doc;
  let headings = rstDjotHeadingCache.get(doc);
  if (!headings) {
    headings = collectRstDjotHeadings(doc.toString(), fmt);
    rstDjotHeadingCache.set(doc, headings);
  }
  const target = headings.find((h) => h.line === lineNo);
  if (!target) return null;
  let to = doc.length;
  for (const h of headings) {
    if (h.line > target.line && h.level <= target.level) {
      to = doc.lineAt(doc.line(h.line + 1).from - 1).to;
      break;
    }
  }
  if (to <= target.to) return null;
  return { from: target.to, to };
}

/** foldService for `.rst` / `.djot` views. */
export function rstDjotFoldService(fmt: "rst" | "djot", foldHeadingOn: boolean): Extension {
  return Prec.high(
    foldService.of((state, from, to) => rstDjotFoldRange(state, from, to, fmt, foldHeadingOn)),
  );
}

/** Gutter marker: a CSS chevron; `.is-folded` stays visible without hover. */
function foldMarker(open: boolean): HTMLElement {
  const el = document.createElement("span");
  el.className = open ? "cm-fold-marker" : "cm-fold-marker is-folded";
  return el;
}

/** R156: the frozen foldService, with the heading branch gated (Obsidian "Fold heading").
 *  Lives in a Compartment (EditorPane reconfigures it on setting change), separate from
 *  markdownFolding()'s static parts — mirrors R153's closeBracketsExtension(on). */
export function markdownFoldService(foldHeadingOn: boolean): Extension {
  // high precedence: consulted before any other foldService
  return Prec.high(foldService.of((state, from, to) => markdownFoldRange(state, from, to, foldHeadingOn)));
}

/** codeFolding + foldGutter + fold keymap — the static parts (the foldService itself moved to
 *  markdownFoldService() / its compartment in R156). The standard foldKeymap is NOT used: its
 *  Ctrl-Alt-[ binding calls the library foldAll, which would also fold fences/blockquotes/tables
 *  via the built-in foldNodeProp sources — the keyboard path must match editor:fold-all
 *  (frozen semantics only, review fix). */
export function markdownFolding(): Extension {
  return [
    codeFolding(),
    foldGutter({
      markerDOM: foldMarker,
      // R156: the foldService lives in a Compartment (the foldHeading toggle reconfigures it).
      // foldGutter's default only recomputes its chevrons on fold-STATE changes, so when the
      // service reconfigures (foldability of heading lines flips) the gutter would show stale
      // chevrons — recompute whenever the foldService facet itself changes.
      foldingChanged: (update) => update.startState.facet(foldService) !== update.state.facet(foldService),
    }),
    keymap.of([
      { key: "Ctrl-Shift-[", mac: "Cmd-Alt-[", run: foldCode },
      { key: "Ctrl-Shift-]", mac: "Cmd-Alt-]", run: unfoldCode },
      {
        key: "Ctrl-Alt-[",
        run: (view) => {
          foldAllInView(view);
          return true;
        },
      },
      {
        key: "Ctrl-Alt-]",
        run: (view) => {
          unfoldAllInView(view);
          return true;
        },
      },
    ]),
  ];
}

/* ---------------- command entry points (App.tsx) ---------------- */

/** "Fold all headings and lists": scan with the FROZEN semantics only — the
 *  library foldAll would also fold fences/blockquotes/tables via the built-in
 *  foldNodeProp sources, which Obsidian does not do. */
export function foldAllInView(view: EditorView): void {
  const { state } = view;
  // the full-document scan needs a complete parse — syntaxTree() alone may
  // stop at the viewport on large documents (review fix; bounded at 500ms)
  ensureSyntaxTree(state, state.doc.length, 500);
  // R156: fold-all respects the Fold heading setting too
  const headingOn = foldHeading.get();
  // T-071: adoc views fold via the scanner-based adoc service; RST/Djot use the
  // scanner-based optional-format service; markdown keeps the frozen Lezer-tree
  // path untouched.
  const fmt = formatOfPath(state.facet(editorPathFacet)());
  const rangeOf = (lineStart: number, lineEnd: number): FoldRange => {
    if (fmt === "adoc") return adocFoldRange(state, lineStart, lineEnd, headingOn);
    if (fmt === "rst" || fmt === "djot") return rstDjotFoldRange(state, lineStart, lineEnd, fmt, headingOn);
    return markdownFoldRange(state, lineStart, lineEnd, headingOn);
  };
  const folded = foldedRanges(state);
  const effects = [];
  for (let pos = 0; pos < state.doc.length; ) {
    const line = state.doc.lineAt(pos);
    const range = rangeOf(line.from, line.to);
    if (range) {
      let already = false;
      folded.between(range.from, range.to, (f, t) => {
        if (f === range.from && t === range.to) {
          already = true;
          return false;
        }
      });
      if (!already) effects.push(foldEffect.of(range));
    }
    pos = line.to + 1;
  }
  if (effects.length) view.dispatch({ effects });
}

export function unfoldAllInView(view: EditorView): void {
  unfoldAll(view);
}

/** Cursor line has a folded range -> unfold, otherwise fold. */
export function toggleFoldAtCursor(view: EditorView): void {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  let folded = false;
  foldedRanges(view.state).between(line.from, line.to, () => {
    folded = true;
    return false;
  });
  if (folded) unfoldCode(view);
  else foldCode(view);
}

/** R188: "Fold" / "Unfold" the foldable region at the cursor (Obsidian editor:fold /
 *  editor:unfold). Thin adapters over CM's foldCode/unfoldCode (Command → void) so the
 *  App command layer stays @codemirror-free, mirroring toggleFoldAtCursor/foldAllInView. */
export function foldAtCursor(view: EditorView): void {
  foldCode(view);
}
export function unfoldAtCursor(view: EditorView): void {
  unfoldCode(view);
}
