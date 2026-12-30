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
import { autoPairMarkdown } from "@core/appearance";
import type { WrapEdit } from "@core/bracketWrap";
import { formatOfPath } from "@core/parsers/indexable";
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

/** Bounded prefix → block-state cache. A line's opening state depends only on
 *  the text before that line, so typing inside a line reuses the state instead
 *  of rescanning every preceding line. */
const BLOCK_STATE_CACHE_LIMIT = 24;
const blockStateCache = new Map<string, AdocBlockState>();

/** Block state immediately before the line containing `offset` (reuses the
 *  source-mode lexer). The line being edited never contributes to its own
 *  opening state. */
export function adocBlockStateAt(doc: AdocAssistDoc, offset: number): AdocBlockState {
  const src = asAssistSource(doc);
  const target = src.lineAt(offset);
  if (target.start === 0) return initialAdocBlockState();
  const prefix = src.slice(0, target.start);
  const cached = blockStateCache.get(prefix);
  if (cached) {
    blockStateCache.delete(prefix);
    blockStateCache.set(prefix, cached);
    return cached;
  }
  let state = initialAdocBlockState();
  for (let pos = 0; pos < target.start; ) {
    const l = src.lineAt(pos);
    state = scanAsciiDocLine(l.text, state).state;
    pos = l.next;
  }
  if (blockStateCache.size >= BLOCK_STATE_CACHE_LIMIT) {
    const oldest = blockStateCache.keys().next().value;
    if (oldest !== undefined) blockStateCache.delete(oldest);
  }
  blockStateCache.set(prefix, state);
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

/**
 * Completion for AsciiDoc attribute entries, block attribute lines and xref
 * targets. Gated by the same syntax-assist setting and `.adoc` format.
 */
export function adocCompletionSource(app: GeodeApp, getPath: () => string) {
  return (ctx: CompletionContext): CompletionResult | null => {
    if (!autoPairMarkdown.get() || formatOfPath(getPath()) !== "adoc") return null;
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

    const xref = /(?:xref:|<<)([^\[\]<>\s]*)$/.exec(prefix);
    if (xref) {
      const short = xref[0].startsWith("<<");
      const closing = short ? ">>" : "]";
      const targetStart = line.from + xref.index + (short ? 2 : 5);
      const files = app.vault.getIndexableFiles();
      const options: Completion[] = files.map((f) => {
        const target = f.path;
        const alreadyClosed = ctx.state.sliceDoc(ctx.pos, ctx.pos + closing.length) === closing;
        return {
          label: f.basename,
          detail: target,
          apply: alreadyClosed ? target : target + closing,
        };
      });
      return { from: targetStart, options, validFor: /^[^\[\]<>\s]*$/ };
    }
    return null;
  };
}
