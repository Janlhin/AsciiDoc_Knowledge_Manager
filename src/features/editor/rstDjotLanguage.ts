/**
 * Issue #266: CodeMirror 6 source highlighting for optional RST / Djot formats.
 *
 * Zero new dependency: hand-written deterministic line scanners adapted via the
 * already-present `StreamLanguage`. Pure `scanRstLine` / `scanDjotLine` are
 * unit-testable without a CM view. Markdown language support is NEVER installed
 * for `.rst` / `.djot` views (see `cmExtensions.ts`).
 */
import { LanguageSupport, StreamLanguage } from "@codemirror/language";
import { tags as t, type Tag } from "@lezer/highlight";

export type RstDjotTokenType =
  | "heading"
  | "underline"
  | "directive"
  | "role"
  | "link"
  | "anchor"
  | "footnote"
  | "emphasis"
  | "strong"
  | "code"
  | "fence"
  | "comment"
  | "attr"
  | "listMark";

export interface RstDjotToken {
  type: RstDjotTokenType;
  /** offset relative to line start, inclusive */
  from: number;
  /** offset relative to line start, exclusive */
  to: number;
  /** heading level 1–6 (heading tokens only) */
  level?: number;
}

export interface RstDjotBlockState {
  inCode: boolean;
  /** opening fence marker for Djot code blocks */
  fence: string;
  /** RST literal block started by `.. code-block::` / `::` */
  inLiteral: boolean;
  /** true when the next line is an overline-delimited RST title */
  expectTitle: boolean;
}

export function initialRstDjotState(): RstDjotBlockState {
  return { inCode: false, fence: "", inLiteral: false, expectTitle: false };
}

const ADORNMENTS = new Set(["=", "-", "~", "^", '"', "'", "`", ":", ".", "_", "*", "+", "#"]);
const RST_CODE_DIRECTIVE = /^\.\.\s+(?:code-block|code|sourcecode|literalinclude)::/;
const RST_DIRECTIVE = /^\.\.\s+[A-Za-z][A-Za-z0-9_-]*::/;
const RST_TARGET = /^\.\.\s+_([^:]+):/;
const RST_FOOTNOTE = /^\.\.\s+\[([^\s\]]+)\]/;
const DJOT_HEADING = /^(={1,6})\s+(.+)$/;
const DJOT_ATTR = /^:([A-Za-z][A-Za-z0-9_-]*)\s*=/;
const DJOT_FENCE = /^(`{3,}|~{3,})/;
const DJOT_FOOTNOTE = /^\[\^([^\s[\]]+)\]:/;

interface InlinePattern {
  re: RegExp;
  type: RstDjotTokenType;
  /** match group whose span is highlighted (defaults to the full match) */
  group?: number;
}

const RST_INLINE: readonly InlinePattern[] = [
  { re: /``[^`]+``/g, type: "code" },
  { re: /`[^`<>]+?\s*<[^>]+>`__?/g, type: "link" },
  { re: /`[^`]+`:[A-Za-z0-9_+-]+/g, type: "role" },
  { re: /`[^`]+`__?/g, type: "link" },
  { re: /\*\*[^*]+\*\*/g, type: "strong" },
  { re: /\*[^*]+\*/g, type: "emphasis" },
  { re: /\[[^\s[\]]+\]_/g, type: "footnote" },
];

const DJOT_INLINE: readonly InlinePattern[] = [
  { re: /!?\[[^\]]*\]\([^)\s]+\)/g, type: "link" },
  { re: /\[[^\]]+\]\[[^\]]+\]/g, type: "link" },
  { re: /\[\^[^\s[\]]+\]/g, type: "footnote" },
  { re: /\{[#.][^}]*\}/g, type: "anchor" },
  { re: /`[^`]+`/g, type: "code" },
  { re: /\*[^*]+\*/g, type: "strong" },
  { re: /_[^_]+_/g, type: "emphasis" },
  { re: /<(?:https?:\/\/)[^>]+>/g, type: "link" },
];

function overlaps(tokens: readonly RstDjotToken[], from: number, to: number): boolean {
  return tokens.some((tk) => from < tk.to && to > tk.from);
}

function addInline(line: string, patterns: readonly InlinePattern[], tokens: RstDjotToken[]): void {
  const found: RstDjotToken[] = [];
  for (const { re, type, group } of patterns) {
    re.lastIndex = 0;
    for (const m of line.matchAll(re)) {
      const wholeFrom = m.index ?? 0;
      const raw = group === undefined ? m[0] : m[group];
      if (raw === undefined) continue;
      const at = group === undefined ? wholeFrom : wholeFrom + m[0].indexOf(raw);
      found.push({ type, from: at, to: at + raw.length });
    }
  }
  found.sort((a, b) => a.from - b.from || b.to - a.to);
  const accepted: RstDjotToken[] = [];
  for (const tok of found) {
    if (tok.to <= tok.from || overlaps(tokens, tok.from, tok.to) || overlaps(accepted, tok.from, tok.to)) {
      continue;
    }
    accepted.push(tok);
  }
  tokens.push(...accepted);
}

function isAdornmentLine(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length < 2) return null;
  const ch = trimmed[0];
  if (!ADORNMENTS.has(ch)) return null;
  for (let i = 1; i < trimmed.length; i += 1) {
    if (trimmed[i] !== ch) return null;
  }
  return ch;
}

/** Tokenize one RST line. Pure: previous state in, updated state out. */
export function scanRstLine(
  line: string,
  state: RstDjotBlockState = initialRstDjotState(),
): { tokens: RstDjotToken[]; state: RstDjotBlockState } {
  const tokens: RstDjotToken[] = [];
  const next: RstDjotBlockState = { ...state };
  const len = line.length;

  if (state.inCode) {
    if (DJOT_FENCE.test(line) && isAdornmentLine(line) === null) {
      tokens.push({ type: "fence", from: 0, to: len });
      next.inCode = false;
    } else if (len > 0) {
      tokens.push({ type: "code", from: 0, to: len });
    }
    return { tokens, state: next };
  }
  if (state.inLiteral) {
    if (line.trim() === "") return { tokens, state: next };
    if (/^\s/.test(line)) {
      tokens.push({ type: "code", from: 0, to: len });
      return { tokens, state: next };
    }
    next.inLiteral = false;
  }

  if (isAdornmentLine(line)) {
    tokens.push({ type: "underline", from: 0, to: len });
    next.expectTitle = false;
    return { tokens, state: next };
  }
  if (state.expectTitle && line.trim() !== "") {
    tokens.push({ type: "heading", from: 0, to: len, level: 1 });
    next.expectTitle = false;
    return { tokens, state: next };
  }
  next.expectTitle = false;

  if (RST_CODE_DIRECTIVE.test(line) || RST_DIRECTIVE.test(line)) {
    tokens.push({ type: "directive", from: 0, to: len });
    if (RST_CODE_DIRECTIVE.test(line)) next.inLiteral = true;
    return { tokens, state: next };
  }
  const target = RST_TARGET.exec(line);
  if (target) {
    tokens.push({ type: "anchor", from: 0, to: target[0].length });
    if (target[0].length < len) tokens.push({ type: "link", from: target[0].length, to: len });
    return { tokens, state: next };
  }
  const fdef = RST_FOOTNOTE.exec(line);
  if (fdef) tokens.push({ type: "footnote", from: 0, to: fdef[0].length });
  else if (line.startsWith(".. ")) tokens.push({ type: "comment", from: 0, to: len });
  if (/::\s*$/.test(line)) next.inLiteral = true;

  addInline(line, RST_INLINE, tokens);
  return { tokens, state: next };
}

/** Tokenize one Djot line. Pure: previous state in, updated state out. */
export function scanDjotLine(
  line: string,
  state: RstDjotBlockState = initialRstDjotState(),
): { tokens: RstDjotToken[]; state: RstDjotBlockState } {
  const tokens: RstDjotToken[] = [];
  const next: RstDjotBlockState = { ...state };
  const len = line.length;

  if (state.inCode) {
    const fm = /^(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (fm && fm[1][0] === state.fence[0] && fm[1].length >= state.fence.length) {
      tokens.push({ type: "fence", from: 0, to: len });
      next.inCode = false;
      next.fence = "";
    } else if (len > 0) {
      tokens.push({ type: "code", from: 0, to: len });
    }
    return { tokens, state: next };
  }

  const fence = DJOT_FENCE.exec(line);
  if (fence) {
    tokens.push({ type: "fence", from: 0, to: len });
    const close = /^(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close === null) {
      next.inCode = true;
      next.fence = fence[1];
    }
    return { tokens, state: next };
  }
  const heading = DJOT_HEADING.exec(line);
  if (heading) {
    // highlight the `=` marks as the heading token, leaving the title text
    // available for inline attribute / emphasis / link tokens
    tokens.push({ type: "heading", from: 0, to: heading[1].length, level: heading[1].length });
    addInline(line, DJOT_INLINE, tokens);
    return { tokens, state: next };
  }
  const attr = DJOT_ATTR.exec(line);
  if (attr) {
    tokens.push({ type: "attr", from: 0, to: attr[0].length });
    return { tokens, state: next };
  }
  if (/^>\s?/.test(line) || /^([-*+]|\d+\.)\s+/.test(line)) {
    const m = /^(?:>\s?|[-*+]|\d+\.)\s*/.exec(line)!;
    tokens.push({ type: "listMark", from: 0, to: m[0].length });
  }
  const fdef = DJOT_FOOTNOTE.exec(line);
  if (fdef) tokens.push({ type: "footnote", from: 0, to: fdef[0].length });
  addInline(line, DJOT_INLINE, tokens);
  return { tokens, state: next };
}

/* ------------------------ StreamLanguage adapter ------------------------ */

function tokenNameFor(token: RstDjotToken): string {
  switch (token.type) {
    case "heading": {
      const level = Math.min(6, Math.max(1, token.level ?? 1));
      return `heading${level}`;
    }
    case "underline":
      return "underline";
    case "directive":
      return "directive";
    case "role":
      return "role";
    case "link":
      return "link";
    case "anchor":
      return "anchor";
    case "footnote":
      return "footnote";
    case "emphasis":
      return "emphasis";
    case "strong":
      return "strong";
    case "code":
      return "code";
    case "fence":
      return "fence";
    case "comment":
      return "comment";
    case "attr":
      return "attr";
    case "listMark":
      return "listMark";
  }
}

const tokenTable: Record<string, Tag> = {
  heading1: t.heading1,
  heading2: t.heading2,
  heading3: t.heading3,
  heading4: t.heading4,
  heading5: t.heading5,
  heading6: t.heading6,
  underline: t.heading,
  directive: t.processingInstruction,
  role: t.attributeName,
  link: t.link,
  anchor: t.labelName,
  footnote: t.meta,
  emphasis: t.emphasis,
  strong: t.strong,
  code: t.monospace,
  fence: t.processingInstruction,
  comment: t.lineComment,
  attr: t.attributeName,
  listMark: t.list,
};

interface StreamState {
  block: RstDjotBlockState;
  queue: RstDjotToken[];
}

function makeLanguage(scan: typeof scanRstLine | typeof scanDjotLine): StreamLanguage<StreamState> {
  return StreamLanguage.define<StreamState>({
    tokenTable,
    startState: (): StreamState => ({ block: initialRstDjotState(), queue: [] }),
    blankLine: (state) => {
      state.queue = [];
    },
    copyState: (state) => ({ block: { ...state.block }, queue: [...state.queue] }),
    token(stream, state) {
      if (stream.sol()) {
        const { tokens, state: block } = scan(stream.string, state.block);
        state.queue = tokens;
        state.block = block;
      }
      const tok = state.queue[0];
      if (!tok) {
        if (!stream.eol()) stream.next();
        return null;
      }
      if (stream.pos < tok.from) {
        stream.pos = tok.from;
        return null;
      }
      stream.pos = tok.to;
      state.queue.shift();
      return tokenNameFor(tok);
    },
  });
}

export function rstLanguageSupport(): LanguageSupport {
  return new LanguageSupport(makeLanguage(scanRstLine));
}

export function djotLanguageSupport(): LanguageSupport {
  return new LanguageSupport(makeLanguage(scanDjotLine));
}
