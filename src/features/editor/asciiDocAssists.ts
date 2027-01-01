/**
 * AsciiDoc source-mode typing assists.
 *
 * Pure decision helpers (no CodeMirror/DOM dependency) plus thin CM6 adapters.
 * All edits are expressed as absolute document offsets so they can be exercised
 * directly in unit tests and dispatched through the normal editor transaction
 * path, keeping autosave and write-gate behaviour untouched.
 */
import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { Prec, type Extension, type Text } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { GeodeApp } from "@app/AppContext";
import {
  adocCompletionEnabled,
  adocCompletionMaxItems,
  adocCompletionRankByRecent,
} from "@core/appearance";
import { loadRecentXrefPaths } from "@core/adocXrefMru";
import type { WrapEdit } from "@core/bracketWrap";
import { formatOfPath } from "@core/parsers/indexable";
import { fuzzyMatch } from "@core/search/fuzzy";
import type { NoteMetadata } from "@core/types";
import { fnv1a32 } from "@core/hash";
import { initialAdocBlockState, scanAsciiDocLine, type AdocBlockState } from "./asciidocLanguage";

/** Inline delimiters wrapped around a non-empty selection in AsciiDoc notes. */
export const ADOC_WRAP_CHARS: ReadonlySet<string> = new Set([
  "*",
  "_",
  "`",
  "~",
  "^",
  "+",
  "#",
]);

/** Delimiter lines that open (and later close) a delimited AsciiDoc block. */
const ADOC_BLOCK_DELIM_RE = /^(\s*)(={4}|-{4}|_{4}|\*{4}|\+{4}|\.{4}|\/{4}|\${4}|--)\s*$/;
const ADOC_LIST_RE = /^(\s*)([-*]|\d+\.|[a-zA-Z]\))\s+(.*)$/;
const ADOC_ATTR_LINE_RE = /^:([A-Za-z0-9_-]+)$/;

/** Common document attribute entries offered at the start of a line. */
export const ADOC_ATTRIBUTE_ENTRIES: ReadonlyArray<{ name: string; value: string }> = [
  { name: "toc", value: "" },
  { name: "sectnums", value: "" },
  { name: "icons", value: "font" },
  { name: "source-highlighter", value: "highlight.js" },
  { name: "imagesdir", value: "images" },
  { name: "author", value: "" },
  { name: "revnumber", value: "" },
  { name: "doctype", value: "book" },
  { name: "idprefix", value: "" },
  { name: "idseparator", value: "-" },
  { name: "linkattrs", value: "" },
  { name: "experimental", value: "" },
];

/** Block attribute lines offered at the start of a line. */
export const ADOC_BLOCK_ATTRS: ReadonlyArray<string> = [
  "NOTE",
  "TIP",
  "IMPORTANT",
  "WARNING",
  "CAUTION",
  "source",
  "example",
  "quote",
  "sidebar",
  "verse",
  "literal",
  "pass",
  "abstract",
];

/** Line-oriented input: a plain string for pure helpers/tests, or CodeMirror's
 *  immutable `Text` on the editor hot path (no `doc.toString()` per keystroke). */
export type AdocAssistDoc = string | Text;

interface AssistLine {
  text: string;
  start: number;
  end: number;
  /** Offset just past the line separator. */
  next: number;
  /** 1-based line number. */
  number: number;
}

interface AssistSource {
  readonly lines: number;
  lineAt(offset: number): AssistLine;
  line(number: number): AssistLine;
  slice(from: number, to: number): string;
}

/** String adapter preserving exact offsets; a trailing CR is excluded from `end`. */
function stringSource(doc: string): AssistSource {
  const starts = [0];
  for (let i = 0; i < doc.length; i += 1) {
    if (doc.charCodeAt(i) === 10) starts.push(i + 1);
  }
  const line = (number: number): AssistLine => {
    const n = Math.max(1, number);
    const start = starts[n - 1] ?? doc.length;
    let nl = start;
    while (nl < doc.length && doc.charCodeAt(nl) !== 10) nl += 1;
    const end = nl > start && doc.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    return { text: doc.slice(start, end), start, end, next: nl + 1, number: n };
  };
  return {
    lines: starts.length,
    line,
    lineAt(offset) {
      const pos = Math.max(0, Math.min(offset, doc.length));
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      return line(lo + 1);
    },
    slice: (from, to) => doc.slice(from, to),
  };
}

/** CM Text adapter — `lineAt` / `line` are O(log N) with no full-doc copy. */
function textSource(doc: Text): AssistSource {
  const line = (number: number): AssistLine => {
    const l = doc.line(number);
    return { text: l.text, start: l.from, end: l.to, next: l.to + 1, number: l.number };
  };
  return {
    lines: doc.lines,
    line,
    lineAt: (offset) => line(doc.lineAt(offset).number),
    slice: (from, to) => doc.sliceString(from, to),
  };
}

function asAssistSource(doc: AdocAssistDoc): AssistSource {
  return typeof doc === "string" ? stringSource(doc) : textSource(doc);
}

/**
 * Bounded line-checkpoint cache for AsciiDoc block state (issue #651).
 *
 * Previously the key was the entire document prefix `src.slice(0, target.start)`,
 * so 24 entries held ~12–24× the whole 1 MB document in prefix strings. Now
 * checkpoints store only a small `AdocBlockState` at a line number, keyed by
 * immutable document identity (CM `Text` objects are persistent/immutable;
 * string docs use a content hash). No prefix strings are ever retained, and
 * total memory is bounded by `BLOCK_STATE_CHECKPOINT_LIMIT` regardless of
 * document length or number of panes.
 */
const BLOCK_STATE_CHECKPOINT_LIMIT = 64;
const BLOCK_STATE_CHECKPOINT_STEP = 32;
const textDocIds = new WeakMap<object, number>();
let nextTextDocId = 1;
/** docKey → line number → opening state before that line */
const checkpointsByDoc = new Map<string, Map<number, AdocBlockState>>();
/** Global LRU order of `${docKey}:${line}` keys. */
const checkpointLru = new Map<string, string>();

/** O(1) fingerprint for string docs (tests / callers without CM Text):
 *  sample length + head/tail, fixed cost even on 1 MB documents. */
const stringDocIds = new Map<string, number>();
function stringDocKey(doc: string): string {
  const sample = `${doc.length}:${fnv1a32(doc.slice(0, 64))}:${fnv1a32(doc.slice(-64))}`;
  let id = stringDocIds.get(sample);
  if (id === undefined) {
    if (stringDocIds.size >= 64) stringDocIds.clear();
    id = nextTextDocId++;
    stringDocIds.set(sample, id);
  }
  return `s:${id}`;
}

function docKeyOf(doc: AdocAssistDoc): string {
  if (typeof doc === "string") return stringDocKey(doc);
  let id = textDocIds.get(doc);
  if (id === undefined) {
    id = nextTextDocId++;
    textDocIds.set(doc, id);
  }
  return `t:${id}`;
}

function putCheckpoint(docKey: string, line: number, state: AdocBlockState): void {
  let byLine = checkpointsByDoc.get(docKey);
  if (!byLine) {
    byLine = new Map();
    checkpointsByDoc.set(docKey, byLine);
  }
  const key = `${docKey}:${line}`;
  if (byLine.has(line)) checkpointLru.delete(key);
  byLine.set(line, state);
  checkpointLru.delete(key);
  checkpointLru.set(key, key);
  while (checkpointLru.size > BLOCK_STATE_CHECKPOINT_LIMIT) {
    const oldest = checkpointLru.keys().next().value;
    if (oldest === undefined) break;
    checkpointLru.delete(oldest);
    const sep = oldest.lastIndexOf(":");
    const oldDoc = oldest.slice(0, sep);
    const oldLine = Number(oldest.slice(sep + 1));
    const oldByLine = checkpointsByDoc.get(oldDoc);
    if (oldByLine) {
      oldByLine.delete(oldLine);
      if (oldByLine.size === 0) checkpointsByDoc.delete(oldDoc);
    }
  }
}

/** Current checkpoint count (bounded, useful for perf regression tests). */
export function adocBlockStateCacheSize(): number {
  return checkpointLru.size;
}

/** Block state immediately before the line containing `offset` (reuses the
 *  source-mode lexer). The line being edited never contributes to its own
 *  opening state. */
export function adocBlockStateAt(doc: AdocAssistDoc, offset: number): AdocBlockState {
  const src = asAssistSource(doc);
  const target = src.lineAt(offset);
  if (target.start === 0) return initialAdocBlockState();
  const docKey = docKeyOf(doc);
  const byLine = checkpointsByDoc.get(docKey);
  let startLine = 1;
  let state = initialAdocBlockState();
  if (byLine) {
    let nearest = 0;
    for (const line of byLine.keys()) {
      if (line <= target.number && line > nearest) nearest = line;
    }
    if (nearest > 0) {
      startLine = nearest;
      state = byLine.get(nearest)!;
      const key = `${docKey}:${nearest}`;
      checkpointLru.delete(key);
      checkpointLru.set(key, key);
    }
  }
  for (let line = startLine; line < target.number; line++) {
    state = scanAsciiDocLine(src.line(line).text, state).state;
    if (line > startLine && line % BLOCK_STATE_CHECKPOINT_STEP === 0) {
      putCheckpoint(docKey, line + 1, state);
    }
  }
  putCheckpoint(docKey, target.number, state);
  return state;
}

function inVerbatimOrComment(doc: AdocAssistDoc, offset: number): boolean {
  const state = adocBlockStateAt(doc, offset);
  return state.inCode || state.inComment;
}

/**
 * Wrap a non-empty selection with an AsciiDoc inline delimiter. The inner text
 * stays selected so a second keystroke builds the unconstrained form (`**`,
 * `__`, `` `` ``, `++`).
 */
export function adocWrapInput(
  doc: AdocAssistDoc,
  from: number,
  to: number,
  ch: string,
): WrapEdit | null {
  if (to <= from || ch.length !== 1 || !ADOC_WRAP_CHARS.has(ch)) return null;
  if (inVerbatimOrComment(doc, from)) return null;
  const selected = asAssistSource(doc).slice(from, to);
  return {
    changes: { from, to, insert: ch + selected + ch },
    selection: { anchor: from + 1, head: to + 1 },
  };
}

/**
 * Typing the second `<` at an existing `<` opens a `<<…>>` cross-reference with
 * the caret between the markers. `xref:target[…]` gets its closing `]` from the
 * standard bracket pairing, and completion offers known vault targets.
 */
export function adocShortXrefInput(
  doc: AdocAssistDoc,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  if (text !== "<" || to !== from || from < 1) return null;
  const src = asAssistSource(doc);
  if (src.slice(from - 1, from) !== "<") return null;
  if (src.slice(to, to + 2) === ">>") return null;
  if (inVerbatimOrComment(doc, from)) return null;
  return {
    changes: { from: from - 1, to, insert: "<<>>" },
    selection: { anchor: from + 1, head: from + 1 },
  };
}

/** Typing `:` at the end of `:name` completes the `:name: value` entry header. */
export function adocAttributeColonInput(
  doc: AdocAssistDoc,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  if (text !== ":" || to !== from || inVerbatimOrComment(doc, from)) return null;
  const line = asAssistSource(doc).lineAt(from);
  if (from !== line.end) return null;
  if (!ADOC_ATTR_LINE_RE.test(line.text.slice(0, from - line.start))) return null;
  return {
    changes: { from, to, insert: ": " },
    selection: { anchor: from + 2, head: from + 2 },
  };
}

/**
 * Typing `+` on an empty line directly after a paragraph line appends the
 * explicit AsciiDoc hard line break (` +` at the end of the previous line) and
 * parks the caret on the following line ready for the continuation text.
 */
export function adocPlusBreakInput(
  doc: AdocAssistDoc,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  if (text !== "+" || to !== from || inVerbatimOrComment(doc, from)) return null;
  const src = asAssistSource(doc);
  const line = src.lineAt(from);
  if (line.number < 2) return null;
  if (line.text !== "" || from !== line.start) return null;
  const prev = src.line(line.number - 1);
  const prevText = prev.text.trim();
  if (
    prevText === "" ||
    ADOC_BLOCK_DELIM_RE.test(prevText) ||
    prevText.startsWith(":") ||
    prevText.startsWith("[") ||
    prevText.startsWith("//") ||
    /^={1,6}\s+/.test(prevText)
  ) {
    return null;
  }
  if (line.number < src.lines && src.line(line.number + 1).text !== "") return null;
  const insert = " +\n";
  const caret = prev.end + insert.length;
  return {
    changes: { from: prev.end, to: line.start, insert },
    selection: { anchor: caret, head: caret },
  };
}

/**
 * Enter on a delimiter-only line at the end of a block opens a paired closer on
 * the following line and parks the caret on the blank line between them.
 * Closing an already open block never creates a second pair.
 */
export function adocBlockDelimiterEnter(doc: AdocAssistDoc, from: number, to: number): WrapEdit | null {
  if (to !== from || inVerbatimOrComment(doc, from)) return null;
  const line = asAssistSource(doc).lineAt(from);
  if (from !== line.end) return null;
  const m = ADOC_BLOCK_DELIM_RE.exec(line.text);
  if (!m) return null;
  const state = adocBlockStateAt(doc, line.start);
  if (state.inCompound || state.inCode || state.inComment) return null;
  const indent = m[1];
  const delim = m[2];
  return {
    changes: { from: line.end, to: line.end, insert: `\n\n${indent}${delim}` },
    selection: { anchor: line.end + 1, head: line.end + 1 },
  };
}

/** Enter continues an AsciiDoc list marker; Enter on an empty item exits the list. */
export function adocListEnter(doc: AdocAssistDoc, from: number, to: number): WrapEdit | null {
  if (to !== from || inVerbatimOrComment(doc, from)) return null;
  const line = asAssistSource(doc).lineAt(from);
  if (from !== line.end) return null;
  const m = ADOC_LIST_RE.exec(line.text);
  if (!m) return null;
  const indent = m[1];
  const marker = m[2];
  if (m[3].trim() === "") {
    return {
      changes: { from: line.start, to: line.end, insert: "" },
      selection: { anchor: line.start, head: line.start },
    };
  }
  const insert = `\n${indent}${marker} `;
  return {
    changes: { from: line.end, to: line.end, insert },
    selection: { anchor: line.end + insert.length, head: line.end + insert.length },
  };
}

/** Combined typing assist (selection wrap + xref + attribute line + `+` break). */
export function adocAssistInput(
  doc: AdocAssistDoc,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  return (
    adocWrapInput(doc, from, to, text) ??
    adocShortXrefInput(doc, from, to, text) ??
    adocAttributeColonInput(doc, from, to, text) ??
    adocPlusBreakInput(doc, from, to, text)
  );
}

/** Combined Enter assist (delimited block pairing). List continuation lives in
 *  the smart-lists extension so its own toggle controls it. */
export function adocAssistEnter(doc: AdocAssistDoc, from: number, to: number): WrapEdit | null {
  return adocBlockDelimiterEnter(doc, from, to);
}

function dispatchEdit(view: EditorView, edit: WrapEdit): void {
  view.dispatch({
    changes: edit.changes,
    selection: { anchor: edit.selection.anchor, head: edit.selection.head },
    userEvent: "input.type",
    scrollIntoView: true,
  });
}

/** Typing assists for `.adoc` views; `off` installs nothing. */
export function adocAssistExtensions(on: boolean): Extension[] {
  if (!on) return [];
  return [
    Prec.high(
      EditorView.inputHandler.of((view, from, to, text) => {
        const edit = adocAssistInput(view.state.doc, from, to, text);
        if (!edit) return false;
        dispatchEdit(view, edit);
        return true;
      }),
    ),
    Prec.high(
      keymap.of([
        {
          key: "Enter",
          run: (view) => {
            const { from, to } = view.state.selection.main;
            const edit = adocAssistEnter(view.state.doc, from, to);
            if (!edit) return false;
            dispatchEdit(view, edit);
            return true;
          },
        },
      ]),
    ),
  ];
}

/** AsciiDoc list continuation only (gated by the smart-lists setting). */
export function adocSmartListExtension(on: boolean): Extension[] {
  if (!on) return [];
  return [
    Prec.high(
      keymap.of([
        {
          key: "Enter",
          run: (view) => {
            const { from, to } = view.state.selection.main;
            const edit = adocListEnter(view.state.doc, from, to);
            if (!edit) return false;
            dispatchEdit(view, edit);
            return true;
          },
        },
      ]),
    ),
  ];
}

/** A CM completion option carrying the fuzzy-hit ranges in `displayLabel`. */
export interface HighlightedCompletion extends Completion {
  /** `[from, to]` pairs for CM6's `.cm-completionMatchedText` highlight. */
  matchRanges: readonly number[];
}

interface XrefCandidate {
  label: string;
  detail: string;
  apply: string;
  /** Vault path — used for recent-open / reference-frequency ranking. */
  path?: string;
  /** Extra strings to fuzzy-match against (full path, frontmatter aliases). */
  searchTexts?: readonly string[];
}

/** Convert sorted character indices into contiguous `[from, to]` ranges. */
function indicesToRanges(indices: readonly number[]): number[] {
  if (indices.length === 0) return [];
  const ranges: number[] = [];
  let start = indices[0];
  let prev = start;
  for (let i = 1; i < indices.length; i++) {
    const at = indices[i];
    if (at !== prev + 1) {
      ranges.push(start, prev + 1);
      start = at;
    }
    prev = at;
  }
  ranges.push(start, prev + 1);
  return ranges;
}

/** Convert fuzzy match indices into contiguous `[from, to]` ranges for `getMatch`. */
export function fuzzyMatchRanges(query: string, text: string): number[] {
  return indicesToRanges(fuzzyMatch(query, text)?.indices ?? []);
}

interface XrefRankContext {
  recent: readonly string[];
  refCounts: ReadonlyMap<string, number>;
  maxItems: number;
  rankByRecent: boolean;
}

/** Fuzzy-filter and rank xref candidates, returning at most `maxItems` options. */
function rankXrefCandidates(
  candidates: readonly XrefCandidate[],
  query: string,
  ctx: XrefRankContext,
): HighlightedCompletion[] {
  const recentRank = new Map<string, number>();
  ctx.recent.forEach((p, i) => recentRank.set(p, i));
  const scored: Array<{
    option: HighlightedCompletion;
    score: number;
    label: string;
    recentRank: number;
    refCount: number;
  }> = [];
  for (const c of candidates) {
    let bestScore = -Infinity;
    let bestText = c.label;
    let bestRanges: number[] = [];
    for (const text of [c.label, ...(c.searchTexts ?? [])]) {
      const m = fuzzyMatch(query, text);
      if (m === null || m.score <= bestScore) continue;
      bestScore = m.score;
      bestText = text;
      bestRanges = indicesToRanges(m.indices);
    }
    if (bestScore === -Infinity) continue;
    scored.push({
      label: c.label,
      score: bestScore,
      recentRank: c.path ? (recentRank.get(c.path) ?? Infinity) : Infinity,
      refCount: c.path ? (ctx.refCounts.get(c.path) ?? 0) : 0,
      option: {
        label: c.label,
        // displayLabel is required for CM6 to call getMatch on a filter:false result.
        displayLabel: bestText,
        detail: c.detail,
        apply: c.apply,
        matchRanges: bestRanges,
      },
    });
  }
  scored.sort((a, b) => {
    if (ctx.rankByRecent) {
      if (a.recentRank !== b.recentRank) return a.recentRank - b.recentRank;
      if (a.refCount !== b.refCount) return b.refCount - a.refCount;
    }
    return b.score - a.score || a.label.localeCompare(b.label);
  });
  return scored.slice(0, ctx.maxItems).map((s) => s.option);
}

/** Return a pre-ranked result with matched-fragment highlighting in the popup. */
function xrefCompletionResult(from: number, options: HighlightedCompletion[]): CompletionResult {
  return {
    from,
    options,
    filter: false,
    getMatch: (c) => (c as HighlightedCompletion).matchRanges,
  };
}

interface RevisionCache<T> {
  app: GeodeApp;
  rev: number;
  value: T;
}

function metadataRevision(app: GeodeApp): number {
  return app.metadata?.revision?.get() ?? 0;
}

/** Vault-wide declared AsciiDoc attributes, cached per metadata revision. */
let attributeCache: RevisionCache<Map<string, string>> | null = null;
function declaredAdocAttributes(app: GeodeApp): Map<string, string> {
  const rev = metadataRevision(app);
  if (attributeCache && attributeCache.app === app && attributeCache.rev === rev) {
    return attributeCache.value;
  }
  const attrs = new Map<string, string>();
  for (const meta of app.metadata?.getAll?.() ?? []) {
    for (const [name, value] of Object.entries(meta.adocAttributes ?? {})) {
      if (!attrs.has(name)) attrs.set(name, value);
    }
  }
  attributeCache = { app, rev, value: attrs };
  return attrs;
}

/** Attributes declared in the live buffer (ahead of the metadata reindex). */
const ADOC_ATTR_DECL_RE = /^:([A-Za-z0-9_-]+):[ \t]*(.*)$/gm;
function liveAdocAttributes(doc: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of doc.matchAll(ADOC_ATTR_DECL_RE)) {
    attrs.set(m[1].toLowerCase(), m[2].trim());
  }
  return attrs;
}

/** Incoming resolved link count per note, cached per metadata revision. */
let refCountCache: RevisionCache<Map<string, number>> | null = null;
function xrefReferenceCounts(app: GeodeApp): Map<string, number> {
  const rev = metadataRevision(app);
  if (refCountCache && refCountCache.app === app && refCountCache.rev === rev) {
    return refCountCache.value;
  }
  const counts = new Map<string, number>();
  for (const meta of app.metadata?.getAll?.() ?? []) {
    for (const link of meta.links ?? []) {
      const resolved =
        typeof app.metadata?.resolveByKind === "function"
          ? app.metadata.resolveByKind(link, meta.path)
          : app.metadata?.resolveLink(link.target, meta.path);
      if (!resolved) continue;
      counts.set(resolved, (counts.get(resolved) ?? 0) + 1);
    }
  }
  refCountCache = { app, rev, value: counts };
  return counts;
}

/** Resolve an xref file part to a vault path via the metadata index, with a
 *  listing fallback so callers that only expose `getIndexableFiles` still work. */
function resolveXrefFile(app: GeodeApp, target: string, fromPath: string): string | null {
  const byMeta =
    typeof app.metadata?.resolveLink === "function"
      ? app.metadata.resolveLink(target, fromPath)
      : null;
  if (byMeta) return byMeta;
  const lower = target.toLowerCase();
  const files = app.vault.getIndexableFiles();
  return (
    files.find((f) => f.path.toLowerCase() === lower)?.path ??
    files.find((f) => f.basename.toLowerCase() === lower.split("/").pop())?.path ??
    null
  );
}

/** Anchors (`[[id]]` / `[#id]`) of a target note, deduped and excluding
 *  anchors inside unresolved conditional blocks. */
function anchorIds(meta: NoteMetadata | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const a of meta?.anchors ?? []) {
    if (a.conditional || seen.has(a.id)) continue;
    seen.add(a.id);
    out.push(a.id);
  }
  return out;
}

/**
 * Completion for AsciiDoc attribute entries, block attribute lines and xref
 * targets. Gated by `adocCompletionEnabled` and `.adoc` format (decoupled from
 * `autoPairMarkdown`, issue #380).
 */
export function adocCompletionSource(app: GeodeApp, getPath: () => string) {
  return (ctx: CompletionContext): CompletionResult | null => {
    if (!adocCompletionEnabled.get() || formatOfPath(getPath()) !== "adoc") return null;
    const doc = ctx.state.doc;
    const line = doc.lineAt(ctx.pos);
    if (inVerbatimOrComment(doc, line.from)) return null;
    const prefix = line.text.slice(0, ctx.pos - line.from);

    const attr = /^:([A-Za-z0-9_-]*)$/.exec(prefix);
    if (attr) {
      return {
        from: line.from + 1,
        options: ADOC_ATTRIBUTE_ENTRIES.map(
          (e): Completion => ({
            label: e.name,
            detail: e.value ? `:${e.name}: ${e.value}` : `:${e.name}:`,
            apply: `${e.name}: ${e.value}`,
          }),
        ),
        validFor: /^[A-Za-z0-9_-]*$/,
      };
    }

    const blockAttr = /^\[([A-Za-z0-9_,-]*)$/.exec(prefix);
    if (blockAttr) {
      return {
        from: line.from + 1,
        options: ADOC_BLOCK_ATTRS.map(
          (name): Completion => ({ label: name, apply: `${name}]\n` }),
        ),
        validFor: /^[A-Za-z0-9_,-]*$/,
      };
    }

    const rankContext = (): XrefRankContext => {
      const rankByRecent = adocCompletionRankByRecent.get();
      return {
        recent: rankByRecent ? loadRecentXrefPaths(app.vault.vaultName ?? "") : [],
        refCounts: rankByRecent ? xrefReferenceCounts(app) : new Map(),
        maxItems: adocCompletionMaxItems.get(),
        rankByRecent,
      };
    };
    const suffix = (closing: string) =>
      ctx.state.sliceDoc(ctx.pos, ctx.pos + closing.length) === closing ? "" : closing;

    // `xref:{spec}` / `<<{spec}` — declared document attribute aliases.
    const attrRef = /(?:xref:|<<)\{([A-Za-z0-9_-]*)$/.exec(prefix);
    if (attrRef) {
      const short = attrRef[0].startsWith("<<");
      const closing = short ? ">>" : "]";
      const attrs = new Map(declaredAdocAttributes(app));
      for (const [name, value] of liveAdocAttributes(doc.toString())) {
        if (!attrs.has(name)) attrs.set(name, value);
      }
      const candidates: XrefCandidate[] = [...attrs].map(([name, value]) => ({
        label: name,
        detail: value || "attribute",
        apply: `${name}}${suffix(closing)}`,
        searchTexts: [value],
      }));
      const from = line.from + attrRef.index + (short ? 2 : 5) + 1;
      return xrefCompletionResult(from, rankXrefCandidates(candidates, attrRef[1], rankContext()));
    }

    // `xref:file.adoc#anchor` / `<<file.adoc#anchor` — target file anchors.
    const anchorRef = /(?:xref:|<<)([^\[\]<>\s#]+)#([^\[\]<>\s#]*)$/.exec(prefix);
    if (anchorRef) {
      const short = anchorRef[0].startsWith("<<");
      const closing = short ? ">>" : "]";
      const target = anchorRef[1];
      const resolved = resolveXrefFile(app, target, getPath());
      const meta = resolved ? app.metadata?.getMetadata?.(resolved) : undefined;
      const candidates: XrefCandidate[] = resolved
        ? anchorIds(meta).map((id) => ({
            label: id,
            detail: resolved,
            apply: `${id}${suffix(closing)}`,
          }))
        : [];
      const from = line.from + anchorRef.index + (short ? 2 : 5) + target.length + 1;
      return xrefCompletionResult(from, rankXrefCandidates(candidates, anchorRef[2], rankContext()));
    }

    // `xref:target` / `<<target` — fuzzy-ranked indexable files (bounded popup).
    const xref = /(?:xref:|<<)([^\[\]<>\s#]*)$/.exec(prefix);
    if (xref) {
      const short = xref[0].startsWith("<<");
      const closing = short ? ">>" : "]";
      const targetStart = line.from + xref.index + (short ? 2 : 5);
      const aliasMap =
        typeof app.metadata?.getAliasMap === "function" ? app.metadata.getAliasMap() : null;
      const candidates: XrefCandidate[] = app.vault.getIndexableFiles().map((f) => ({
        label: f.basename,
        detail: f.path,
        apply: f.path + suffix(closing),
        path: f.path,
        searchTexts: [f.path, ...(aliasMap?.get(f.path) ?? [])],
      }));
      return xrefCompletionResult(
        targetStart,
        rankXrefCandidates(candidates, xref[1], rankContext()),
      );
    }
    return null;
  };
}
