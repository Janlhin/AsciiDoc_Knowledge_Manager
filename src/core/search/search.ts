/**
 * Search query parser + evaluator (R21 frozen contract).
 *
 * Grammar (hand-written tokenizer + recursive descent, zero dependencies):
 *   query   := or
 *   or      := and ("OR" and)*            // bare token exactly uppercase "OR"
 *   and     := unary+                     // implicit AND; "-" > AND > OR
 *   unary   := "-" unary | primary        // "-" must touch the next element
 *   primary := "(" or ")" | "..." | /regex/flags | operator operand | word
 *
 * Operators (lowercase only): file: path: content: tag: line: match-case:
 * ignore-case: task: task-todo: task-done: xref: backlink: orphan:. The operand is the single token
 * (word / phrase / regex) or paren group glued to the colon; an empty operand
 * degrades the whole token to a literal word (except task*, whose empty operand
 * = "any task line", and orphan:, whose empty operand = "any orphan note").
 * Field operators rebind only default-field terms inside a
 * group operand; explicit operators inside keep their own field.
 * Property predicate: `[key]` (key exists) / `[key:value]` (substring value).
 *
 * Link-aware operators (issue #473, evaluated against metadata-derived link
 * sets on SearchInput — never a vault scan):
 *   xref:<pattern>      outgoing AsciiDoc cross-reference (syntax xref /
 *                       xref-short) whose target / decoded target / alias /
 *                       resolved path matches <pattern>;
 *   backlink:<pattern>  incoming link whose SOURCE path matches <pattern>
 *                       (the candidate note is backlinked by that pattern);
 *   orphan:[tag/<tag>]  no incoming links at all, optionally filtered by tag.
 */

export type CaseMode = "default" | "sensitive" | "insensitive";

export type SearchMatcher =
  | { kind: "text"; text: string; caseMode: CaseMode }
  | { kind: "regex"; source: string; flags: string };

export type SearchField = "content" | "file" | "path" | "tag";

export type SearchExpr =
  | { type: "and"; children: SearchExpr[] }
  | { type: "or"; children: SearchExpr[] }
  | { type: "not"; child: SearchExpr }
  | { type: "term"; field: SearchField | "default"; matcher: SearchMatcher }
  | { type: "line"; child: SearchExpr }
  // R68: `task:`/`task-todo:`/`task-done:` — a list-item checkbox line. `child`
  // is an optional same-line constraint (`task:foo`); null = any task line.
  | { type: "task"; state: "any" | "todo" | "done"; child: SearchExpr | null }
  // R68: `[key]` / `[key:value]` — note-level frontmatter property predicate.
  // value null = key exists; else a substring text match against the value(s).
  | { type: "property"; key: string; value: { kind: "text"; text: string; caseMode: CaseMode } | null }
  // #473: link-aware note-level predicates.
  | { type: "xref"; matcher: SearchMatcher }
  | { type: "backlink"; matcher: SearchMatcher }
  | { type: "orphan"; tag: { kind: "text"; text: string; caseMode: CaseMode } | null };

export type SearchParseErrorCode =
  | "bad-regex"
  | "unclosed-quote"
  | "unclosed-paren"
  | "empty-query-group";

export interface ParsedSearch {
  expr: SearchExpr | null;
  error: { code: SearchParseErrorCode; detail?: string } | null;
}

/** #473: one outgoing link of a note, as derived from NoteMetadata.links
 *  (`resolvedPath` comes from MetadataIndex.resolveByKind). */
export interface SearchOutLink {
  /** raw target as written */
  target: string;
  /** display alias / link text, when present */
  alias?: string;
  /** resolved vault path, or null when unresolved */
  resolvedPath: string | null;
  /** AsciiDoc macro syntax; undefined for wikilink / markdown sources */
  syntax?: "xref" | "xref-short" | "link-macro" | "include";
  /** 0-based char span of the link in the owning note */
  from: number;
  to: number;
  /** surrounding-line snippet captured at parse time */
  context?: string;
}

/** #473: one incoming link (backlink) of a note. */
export interface SearchBacklink {
  /** the note that links TO this input's note */
  sourcePath: string;
  /** basename of `sourcePath` (with extension) */
  sourceBasename: string;
  /** syntax of the incoming link, when AsciiDoc */
  syntax?: "xref" | "xref-short" | "link-macro" | "include";
  /** 0-based char span of the link inside the SOURCE note (jump target) */
  from: number;
  to: number;
  /** surrounding-line snippet from the SOURCE note (citation context) */
  context?: string;
}

export interface SearchInput {
  path: string;
  fileName: string;
  basename: string;
  content: string;
  tags: readonly string[];
  /** R68: frontmatter fields for `[property]` search (case-insensitive key
   *  lookup). Absent when the note has no frontmatter. */
  frontmatter?: Readonly<Record<string, string | string[]>>;
  /** #473: outgoing links for `xref:`. Absent = no link data (never matches). */
  outgoingLinks?: readonly SearchOutLink[];
  /** #473: incoming links for `backlink:` / `orphan:`. An explicit empty array
   *  means "no incoming links" (orphan); absent means "link data unavailable"
   *  and never satisfies `orphan:`. */
  backlinks?: readonly SearchBacklink[];
}

export interface SearchMatchRange {
  from: number;
  to: number;
}

/** #473: one link-level hit from `xref:` / `backlink:`. `path` is the file that
 *  owns the reference sentence (the jump target), `from`/`to` its link span. */
export interface SearchLinkMatch {
  path: string;
  from: number;
  to: number;
  context: string;
}

export interface SearchOutcome {
  matched: boolean;
  /** content-anchored positive match ranges (sorted, overlaps merged) */
  ranges: SearchMatchRange[];
  /** basename match ranges (default/file fields) for file-name highlighting */
  nameRanges: SearchMatchRange[];
  /** #473: reference context hits (sorted by discovery, deduped) */
  linkMatches: SearchLinkMatch[];
}

// ---------------------------------------------------------------------------
// Parser

import { parseAdocChecklist } from "../adocChecklist";
import { formatOfPath } from "../parsers/indexable";

// longer task variants MUST precede `task` so `task-todo:` isn't read as `task:`
const OPERATOR_RE =
  /^(task-todo|task-done|task|file|path|content|tag|line|match-case|ignore-case|xref|backlink|orphan):/;
/** A markdown list item with a checkbox: `- [ ] …` / `* [x] …` / `1. [/] …`.
 *  Any single non-`]` char is a checkbox state (matches R40 TASK_BOX_RE +
 *  Obsidian): `[ ]` = todo, anything else (x/X/`/`/`-`/`>`…) = done.
 *  Exported so the vault-wide task panel uses the identical definition (#381).
 *  AsciiDoc `%interactive` checklists are handled by `parseAdocChecklist`. */
export const TASK_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[([^\]])\]/;
const REGEX_FLAGS = "imsu";
/** Guard for query-literal regexes: automatic ```query blocks scan the whole
 *  vault on the main thread, so oversized / exponentially backtracking patterns
 *  must be rejected at parse time. */
const MAX_REGEX_SOURCE = 200;

/** Reject nested quantifiers such as `(a+)+` or `(a*){2,}`, the classic cause
 *  of catastrophic backtracking. Escapes and character classes are ignored so
 *  `[+]` and `\.` are never mistaken for quantifiers. */
function hasNestedQuantifier(source: string): boolean {
  // One boolean per open group: whether that group contains any quantifier.
  const frames: boolean[] = [false];
  let inClass = false;
  let prevQuantifiedGroup = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      i++; // escaped char is a literal atom
      prevQuantifiedGroup = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      prevQuantifiedGroup = false;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "(") {
      frames.push(false);
      // Skip regex extensions after "(" — (?:, (?=, (?!, (?<=, (?<!, (?<name>.
      if (source[i + 1] === "?") {
        i++;
        if (source[i + 1] === "<") {
          i++;
          while (i + 1 < source.length && source[i + 1] !== ">") i++;
          i++; // consume ">"
        }
      }
      prevQuantifiedGroup = false;
      continue;
    }
    if (c === ")") {
      const inner = frames.pop() ?? false;
      if (inner) frames[frames.length - 1] = true;
      prevQuantifiedGroup = inner;
      continue;
    }
    if (c === "*" || c === "+" || c === "?") {
      if (prevQuantifiedGroup) return true;
      frames[frames.length - 1] = true;
      continue;
    }
    if (c === "{") {
      const brace = /^\{\d+(?:,\d*)?\}/.exec(source.slice(i));
      if (brace) {
        if (prevQuantifiedGroup) return true;
        frames[frames.length - 1] = true;
        i += brace[0].length - 1;
        continue;
      }
    }
    prevQuantifiedGroup = false;
  }
  return false;
}

class ParseFailure extends Error {
  constructor(
    readonly code: SearchParseErrorCode,
    readonly detail?: string,
  ) {
    super(code);
  }
}

export function parseSearchQuery(raw: string): ParsedSearch {
  try {
    return { expr: new Parser(raw).parse(), error: null };
  } catch (e) {
    if (e instanceof ParseFailure) {
      return { expr: null, error: { code: e.code, detail: e.detail } };
    }
    throw e;
  }
}

function textTerm(field: SearchField | "default", text: string): SearchExpr {
  return { type: "term", field, matcher: { kind: "text", text, caseMode: "default" } };
}

class Parser {
  private pos = 0;

  constructor(private readonly s: string) {}

  parse(): SearchExpr | null {
    const expr = this.parseOr();
    this.skipWs();
    // parseOr only stops before ")" or EOF, so any leftover is a stray ")"
    if (this.pos < this.s.length) {
      throw new ParseFailure("unclosed-paren", `unexpected ")" at offset ${this.pos}`);
    }
    return expr;
  }

  private isWs(c: string): boolean {
    return /\s/.test(c);
  }

  private skipWs(): void {
    while (this.pos < this.s.length && this.isWs(this.s[this.pos])) this.pos++;
  }

  /** End of a bare token starting at `from` (stops at whitespace and structure). */
  private wordEnd(from: number): number {
    let i = from;
    while (i < this.s.length) {
      const c = this.s[i];
      if (this.isWs(c) || c === "(" || c === ")" || c === '"') break;
      i++;
    }
    return i;
  }

  private peekIsOr(): boolean {
    return this.s.slice(this.pos, this.wordEnd(this.pos)) === "OR";
  }

  private parseOr(): SearchExpr | null {
    const children: SearchExpr[] = [];
    for (;;) {
      const node = this.parseAnd();
      if (node) children.push(node);
      this.skipWs();
      if (this.pos < this.s.length && this.peekIsOr()) {
        this.pos += 2; // "OR"
        continue;
      }
      break;
    }
    if (children.length === 0) return null;
    return children.length === 1 ? children[0] : { type: "or", children };
  }

  private parseAnd(): SearchExpr | null {
    const children: SearchExpr[] = [];
    for (;;) {
      this.skipWs();
      if (this.pos >= this.s.length || this.s[this.pos] === ")") break;
      if (this.peekIsOr()) break;
      children.push(this.parseUnary());
    }
    if (children.length === 0) return null;
    return children.length === 1 ? children[0] : { type: "and", children };
  }

  private parseUnary(): SearchExpr {
    if (this.s[this.pos] === "-") {
      const next = this.s[this.pos + 1];
      // "-" negates only when glued to the next element; otherwise literal
      if (next !== undefined && !this.isWs(next) && next !== ")") {
        this.pos++;
        return { type: "not", child: this.parseUnary() };
      }
    }
    return this.parsePrimary();
  }

  private parsePrimary(): SearchExpr {
    const c = this.s[this.pos];
    if (c === "(") return this.parseGroup();
    if (c === '"') return textTerm("default", this.parseQuoted());
    if (c === "/") return { type: "term", field: "default", matcher: this.parseRegex() };
    if (c === "[") {
      const prop = this.parseProperty();
      if (prop) return prop; // null ⇒ not a well-formed [property]; fall through
    }
    const op = OPERATOR_RE.exec(this.s.slice(this.pos));
    if (op) return this.parseOperator(op[1], op[0].length);
    return this.parseBareWord();
  }

  private parseGroup(): SearchExpr {
    this.pos++; // "("
    const expr = this.parseOr();
    this.skipWs();
    if (this.pos >= this.s.length) throw new ParseFailure("unclosed-paren");
    this.pos++; // ")"
    if (!expr) throw new ParseFailure("empty-query-group");
    return expr;
  }

  private parseQuoted(): string {
    this.pos++; // '"'
    let out = "";
    while (this.pos < this.s.length) {
      const c = this.s[this.pos];
      if (c === "\\" && this.s[this.pos + 1] === '"') {
        out += '"';
        this.pos += 2;
        continue;
      }
      if (c === '"') {
        this.pos++;
        return out;
      }
      out += c;
      this.pos++;
    }
    throw new ParseFailure("unclosed-quote");
  }

  private parseRegex(): SearchMatcher {
    this.pos++; // "/"
    let source = "";
    let closed = false;
    while (this.pos < this.s.length) {
      const c = this.s[this.pos];
      if (c === "\\" && this.pos + 1 < this.s.length) {
        source += c + this.s[this.pos + 1]; // keep escapes verbatim (incl. "\/")
        this.pos += 2;
        continue;
      }
      if (c === "/") {
        this.pos++;
        closed = true;
        break;
      }
      source += c;
      this.pos++;
    }
    if (!closed) throw new ParseFailure("bad-regex", "unterminated regex literal");
    let flags = "";
    while (this.pos < this.s.length && /[a-z]/i.test(this.s[this.pos])) {
      flags += this.s[this.pos];
      this.pos++;
    }
    for (const f of flags) {
      if (!REGEX_FLAGS.includes(f)) {
        throw new ParseFailure("bad-regex", `unsupported flag "${f}"`);
      }
    }
    if (source.length > MAX_REGEX_SOURCE) {
      throw new ParseFailure("bad-regex", `regex is too long (max ${MAX_REGEX_SOURCE} characters)`);
    }
    if (hasNestedQuantifier(source)) {
      throw new ParseFailure("bad-regex", "regex has nested quantifiers (potential catastrophic backtracking)");
    }
    try {
      new RegExp(source, flags);
    } catch (e) {
      throw new ParseFailure("bad-regex", e instanceof Error ? e.message : String(e));
    }
    return { kind: "regex", source, flags };
  }

  private parseOperator(name: string, prefixLen: number): SearchExpr {
    this.pos += prefixLen;
    const c = this.s[this.pos];
    const emptyOperand = c === undefined || this.isWs(c) || c === ")";
    // #473: link-aware operators take a single matcher leaf (no group operand).
    // xref:/backlink: degrade an empty operand to a literal word; orphan: with
    // no operand means "any orphan note".
    const emptyLinkOperand = emptyOperand || c === "(";
    if (name === "xref" || name === "backlink") {
      if (emptyLinkOperand) return textTerm("default", `${name}:`);
      return { type: name, matcher: this.parseLinkMatcher() };
    }
    if (name === "orphan") {
      if (emptyLinkOperand) return { type: "orphan", tag: null };
      let raw: string;
      if (c === '"') {
        raw = this.parseQuoted();
      } else {
        const end = this.wordEnd(this.pos);
        raw = this.s.slice(this.pos, end);
        this.pos = end;
      }
      return { type: "orphan", tag: orphanTagOperand(raw) };
    }
    const taskState =
      name === "task" ? "any" : name === "task-todo" ? "todo" : name === "task-done" ? "done" : null;
    if (emptyOperand) {
      // empty operand: task* = "any task line"; others degrade to a literal word
      if (taskState) return { type: "task", state: taskState, child: null };
      return textTerm("default", `${name}:`);
    }
    const fieldOp = name === "file" || name === "path" || name === "content" || name === "tag";
    // Field operators bind a single-token bare word literally — no "#" tag
    // sugar, so `content:#todo` searches the literal text instead of being
    // silently rewritten to a tag term. Groups/quotes/regexes and the
    // case/line operators keep the regular parse.
    let operand: SearchExpr;
    if (fieldOp && c !== "(" && c !== '"' && c !== "/") {
      const end = this.wordEnd(this.pos);
      operand = textTerm("default", this.s.slice(this.pos, end));
      this.pos = end;
    } else {
      operand = this.parsePrimary();
    }
    if (taskState) return { type: "task", state: taskState, child: operand };
    switch (name) {
      case "line":
        return { type: "line", child: operand };
      case "match-case":
        return rebindCase(operand, "sensitive");
      case "ignore-case":
        return rebindCase(operand, "insensitive");
      default:
        return rebindField(operand, name as SearchField);
    }
  }

  /** #473: operand of xref:/backlink: — a quoted phrase, a regex literal, or a
   *  single bare token (the leaf shapes the other operators accept). */
  private parseLinkMatcher(): SearchMatcher {
    const c = this.s[this.pos];
    if (c === '"') return { kind: "text", text: this.parseQuoted(), caseMode: "default" };
    if (c === "/") return this.parseRegex();
    const end = this.wordEnd(this.pos);
    const text = this.s.slice(this.pos, end);
    this.pos = end;
    return { kind: "text", text, caseMode: "default" };
  }

  /** `[key]` / `[key:value]` — null (no consumption) when the `[` does not begin
   *  a well-formed bracket token, so the caller falls through to word/operator. */
  private parseProperty(): SearchExpr | null {
    const close = this.s.indexOf("]", this.pos + 1);
    if (close < 0) return null; // no closing "]" — treat "[" as ordinary text
    const inner = this.s.slice(this.pos + 1, close);
    const colon = inner.indexOf(":");
    const key = (colon < 0 ? inner : inner.slice(0, colon)).trim();
    if (!key) return null; // "[]" / "[:x]" — not a property
    let value: { kind: "text"; text: string; caseMode: CaseMode } | null = null;
    if (colon >= 0) {
      const rawVal = inner.slice(colon + 1).trim();
      // a quoted value keeps inner spaces; regex / OR sub-queries in the value
      // are a documented follow-up. An empty value (`[key:]`) degrades to the
      // key-exists predicate (else an empty-substring would match any value).
      if (rawVal.length > 0) {
        const text =
          rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')
            ? rawVal.slice(1, -1)
            : rawVal;
        value = { kind: "text", text, caseMode: "default" };
      }
    }
    this.pos = close + 1;
    return { type: "property", key, value };
  }

  private parseBareWord(): SearchExpr {
    const end = this.wordEnd(this.pos);
    const word = this.s.slice(this.pos, end);
    this.pos = end;
    if (word.startsWith("#") && word.length > 1) return textTerm("tag", word.slice(1));
    return textTerm("default", word);
  }
}

/** #473: `orphan:` tag operand — a tag name (leading `#` stripped), kept
 *  verbatim so a hierarchical tag such as `orphan:tag/xxx` names `tag/xxx`.
 *  The evaluator also accepts the part after a leading `tag/` (`xxx`), so both
 *  readings of `orphan:tag/xxx` work. Empty ⇒ null (any orphan note). */
function orphanTagOperand(raw: string): { kind: "text"; text: string; caseMode: CaseMode } | null {
  let tag = raw.trim();
  if (tag.startsWith("#")) tag = tag.slice(1);
  return tag.length === 0 ? null : { kind: "text", text: tag, caseMode: "default" };
}

/** Rebind default-field terms (recursively) to an explicit field. */
function rebindField(expr: SearchExpr, field: SearchField): SearchExpr {
  switch (expr.type) {
    case "term":
      if (expr.field === "default") {
        expr.field = field;
        if (field === "tag" && expr.matcher.kind === "text" && expr.matcher.text.startsWith("#")) {
          expr.matcher.text = expr.matcher.text.slice(1);
        }
      }
      return expr;
    case "not":
    case "line":
      rebindField(expr.child, field);
      return expr;
    case "task":
      if (expr.child) rebindField(expr.child, field);
      return expr;
    case "property":
    case "xref":
    case "backlink":
    case "orphan":
      return expr; // note-level leaf — no default-field term to rebind
    default:
      for (const child of expr.children) rebindField(child, field);
      return expr;
  }
}

function applyCaseToMatcher(m: SearchMatcher, mode: "sensitive" | "insensitive"): void {
  if (m.kind === "text") m.caseMode = mode;
  else if (mode === "sensitive") m.flags = m.flags.replace(/i/g, "");
  else if (!m.flags.includes("i")) m.flags += "i";
}

/** Rebind case mode of every matcher (regex: strip/add the "i" flag). */
function rebindCase(expr: SearchExpr, mode: "sensitive" | "insensitive"): SearchExpr {
  switch (expr.type) {
    case "term":
      applyCaseToMatcher(expr.matcher, mode);
      return expr;
    case "xref":
    case "backlink":
      applyCaseToMatcher(expr.matcher, mode);
      return expr;
    case "orphan":
      if (expr.tag) expr.tag.caseMode = mode;
      return expr;
    case "not":
    case "line":
      rebindCase(expr.child, mode);
      return expr;
    case "task":
      if (expr.child) rebindCase(expr.child, mode);
      return expr;
    case "property":
      if (expr.value) expr.value.caseMode = mode;
      return expr;
    default:
      for (const child of expr.children) rebindCase(child, mode);
      return expr;
  }
}

// ---------------------------------------------------------------------------
// Evaluator

interface NodeResult {
  matched: boolean;
  ranges: SearchMatchRange[];
  nameRanges: SearchMatchRange[];
  /** #473: link-level hits; empty for non-link operators */
  links: SearchLinkMatch[];
}

/** The content slice a subtree is evaluated against (full file or one line). */
interface Scope {
  text: string;
  /** offset of `text` within the full content (ranges stay content-anchored) */
  offset: number;
  isLine: boolean;
  lower: LoweredText | null; // lazy, computed at most once per scope
  lines: Scope[] | null; // lazy, split at most once per scope
}

/**
 * Lowercased haystack plus index maps back to the original string for the
 * rare case where toLowerCase changes the length (U+0130 "İ" → "i̇") — match
 * ranges must stay anchored to the ORIGINAL text. Maps are null in the
 * common same-length case.
 */
interface LoweredText {
  hay: string;
  starts: Int32Array | null; // lowered index -> original start
  ends: Int32Array | null; // lowered index -> original end (exclusive)
}

function lowerText(text: string): LoweredText {
  const hay = text.toLowerCase();
  if (hay.length === text.length) return { hay, starts: null, ends: null };
  const starts = new Int32Array(hay.length);
  const ends = new Int32Array(hay.length);
  let li = 0;
  let i = 0;
  for (const ch of text) {
    // only per-code-point WIDTHS are needed here; `hay` itself keeps the
    // whole-string (context-aware) lowering
    const w = ch.toLowerCase().length;
    for (let k = 0; k < w && li < hay.length; k++) {
      starts[li] = i;
      ends[li] = i + ch.length;
      li++;
    }
    i += ch.length;
  }
  for (; li < hay.length; li++) {
    starts[li] = text.length;
    ends[li] = text.length;
  }
  return { hay, starts, ends };
}

type NameKey = "basename" | "fileName" | "path";
type TextMatcher = Extract<SearchMatcher, { kind: "text" }>;
type RegexMatcher = Extract<SearchMatcher, { kind: "regex" }>;
type TermExpr = Extract<SearchExpr, { type: "term" }>;

/** Per-evaluateSearch-call caches (one input file per call). */
interface EvalCtx {
  input: SearchInput;
  /** R143: the panel's global "Match case" toggle — applies to `default`-mode
   *  terms only (explicit match-case:/ignore-case: operators keep their mode). */
  defaultSensitive: boolean;
  lowerNames: Map<NameKey, LoweredText>;
  lowerTags: readonly string[] | null;
  regexes: Map<SearchMatcher, RegExp>; // compiled once, "g" appended
  lowerNeedles: Map<SearchMatcher, string>;
  /** #381: content offset -> checked state for AsciiDoc `%interactive` items. */
  adocTaskOffsets: Map<number, boolean> | null;
}

/** A text matcher's effective case sensitivity (R143): an explicit
 *  match-case:/ignore-case: operator (CaseMode "sensitive"/"insensitive") always
 *  wins; a "default" term follows the panel's global Match-case toggle. */
function caseSensitive(mode: CaseMode, ctx: EvalCtx): boolean {
  return mode === "sensitive" || (mode === "default" && ctx.defaultSensitive);
}

const NO_RANGES: SearchMatchRange[] = [];
const NO_LINKS: SearchLinkMatch[] = [];
const NO_MATCH: NodeResult = { matched: false, ranges: NO_RANGES, nameRanges: NO_RANGES, links: NO_LINKS };
const MATCH_NO_RANGES: NodeResult = { matched: true, ranges: NO_RANGES, nameRanges: NO_RANGES, links: NO_LINKS };

/** #473: dedupe link hits (a `line:`-wrapped link operator can re-visit the
 *  same note-level link once per line scope). */
function dedupeLinks(links: SearchLinkMatch[]): SearchLinkMatch[] {
  if (links.length <= 1) return links;
  const seen = new Set<string>();
  const out: SearchLinkMatch[] = [];
  for (const link of links) {
    const key = `${link.path}\u0000${link.from}\u0000${link.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

export function evaluateSearch(
  expr: SearchExpr,
  input: SearchInput,
  defaultCaseSensitive = false,
): SearchOutcome {
  const ctx: EvalCtx = {
    input,
    defaultSensitive: defaultCaseSensitive,
    lowerNames: new Map(),
    lowerTags: null,
    regexes: new Map(),
    lowerNeedles: new Map(),
    adocTaskOffsets: null,
  };
  const scope: Scope = { text: input.content, offset: 0, isLine: false, lower: null, lines: null };
  const r = evalExpr(expr, ctx, scope, true);
  if (!r.matched) return { matched: false, ranges: [], nameRanges: [], linkMatches: [] };
  return {
    matched: true,
    ranges: mergeRanges(r.ranges),
    nameRanges: mergeRanges(r.nameRanges),
    linkMatches: dedupeLinks(r.links),
  };
}

/** #473: true when any node in the expression is a link-aware operator
 *  (xref: / backlink: / orphan:). The FTS index cannot evaluate these. */
export function usesLinkOperators(expr: SearchExpr | null): boolean {
  if (!expr) return false;
  switch (expr.type) {
    case "xref":
    case "backlink":
    case "orphan":
      return true;
    case "term":
    case "property":
      return false;
    case "not":
    case "line":
      return usesLinkOperators(expr.child);
    case "task":
      return expr.child ? usesLinkOperators(expr.child) : false;
    case "and":
    case "or":
      return expr.children.some((child) => usesLinkOperators(child));
  }
}

/** `collect=false` = boolean-only evaluation (under `not`, ranges are discarded). */
function evalExpr(expr: SearchExpr, ctx: EvalCtx, scope: Scope, collect: boolean): NodeResult {
  switch (expr.type) {
    case "and": {
      const ranges: SearchMatchRange[] = [];
      const nameRanges: SearchMatchRange[] = [];
      const links: SearchLinkMatch[] = [];
      for (const child of expr.children) {
        const r = evalExpr(child, ctx, scope, collect);
        if (!r.matched) return NO_MATCH;
        ranges.push(...r.ranges);
        nameRanges.push(...r.nameRanges);
        links.push(...r.links);
      }
      return { matched: true, ranges, nameRanges, links };
    }
    case "or": {
      // all matched branches contribute ranges; unmatched branches contribute none
      let matched = false;
      const ranges: SearchMatchRange[] = [];
      const nameRanges: SearchMatchRange[] = [];
      const links: SearchLinkMatch[] = [];
      for (const child of expr.children) {
        const r = evalExpr(child, ctx, scope, collect);
        if (!r.matched) continue;
        matched = true;
        if (!collect) break;
        ranges.push(...r.ranges);
        nameRanges.push(...r.nameRanges);
        links.push(...r.links);
      }
      return matched ? { matched: true, ranges, nameRanges, links } : NO_MATCH;
    }
    case "not": {
      const r = evalExpr(expr.child, ctx, scope, false);
      return r.matched ? NO_MATCH : MATCH_NO_RANGES;
    }
    case "line": {
      if (!scope.lines) scope.lines = splitLines(scope);
      let matched = false;
      const ranges: SearchMatchRange[] = [];
      const nameRanges: SearchMatchRange[] = [];
      const links: SearchLinkMatch[] = [];
      for (const line of scope.lines) {
        const r = evalExpr(expr.child, ctx, line, collect);
        if (!r.matched) continue;
        matched = true;
        if (!collect) break;
        ranges.push(...r.ranges);
        nameRanges.push(...r.nameRanges);
        links.push(...r.links);
      }
      return matched ? { matched: true, ranges, nameRanges, links } : NO_MATCH;
    }
    case "task": {
      // R68 / #381: like `line:`, but each line must be a checkbox item of the
      // right state; an optional child constrains the same line. AsciiDoc files
      // use %interactive scanner items (gated on the block option), Markdown
      // uses TASK_LINE_RE.
      if (!scope.lines) scope.lines = splitLines(scope);
      const isAdoc = formatOfPath(ctx.input.path) === "adoc";
      const adocTasks = isAdoc ? adocTaskOffsets(ctx) : null;
      let matched = false;
      const ranges: SearchMatchRange[] = [];
      const nameRanges: SearchMatchRange[] = [];
      const links: SearchLinkMatch[] = [];
      for (const line of scope.lines) {
        let done: boolean;
        if (adocTasks) {
          const checked = adocTasks.get(line.offset);
          if (checked === undefined) continue;
          done = checked;
        } else {
          const box = TASK_LINE_RE.exec(line.text);
          if (!box) continue;
          done = box[1] !== " ";
        }
        if (expr.state === "todo" && done) continue;
        if (expr.state === "done" && !done) continue;
        const r = expr.child ? evalExpr(expr.child, ctx, line, collect) : MATCH_NO_RANGES;
        if (!r.matched) continue;
        matched = true;
        if (!collect) break;
        ranges.push(...r.ranges);
        nameRanges.push(...r.nameRanges);
        links.push(...r.links);
      }
      return matched ? { matched: true, ranges, nameRanges, links } : NO_MATCH;
    }
    case "property": {
      // R68: note-level frontmatter predicate (scope-independent, like tag).
      const fields = ctx.input.frontmatter;
      if (!fields) return NO_MATCH;
      const realKey = Object.keys(fields).find((k) => k.toLowerCase() === expr.key.toLowerCase());
      if (realKey === undefined) return NO_MATCH;
      if (expr.value === null) return MATCH_NO_RANGES; // key exists
      const sensitive = caseSensitive(expr.value.caseMode, ctx);
      const needle = sensitive ? expr.value.text : expr.value.text.toLowerCase();
      const raw = fields[realKey];
      const values = Array.isArray(raw) ? raw : [raw];
      for (const val of values) {
        const hay = sensitive ? val : val.toLowerCase();
        if (hay.includes(needle)) return MATCH_NO_RANGES;
      }
      return NO_MATCH;
    }
    // #473: link-aware operators are note-level predicates over the link sets
    // that SearchPanel derived from metadata — scope-independent like tag:.
    case "xref": {
      const links = ctx.input.outgoingLinks ?? [];
      let matched = false;
      const hits: SearchLinkMatch[] = [];
      for (const link of links) {
        if (link.syntax !== "xref" && link.syntax !== "xref-short") continue;
        const candidates = [
          link.target,
          decodeTarget(link.target),
          link.alias,
          link.resolvedPath,
        ];
        if (!matcherMatchesAny(expr.matcher, ctx, candidates)) continue;
        matched = true;
        if (!collect) break;
        hits.push({
          path: ctx.input.path,
          from: link.from,
          to: link.to,
          context: link.context ?? "",
        });
      }
      return matched ? { matched: true, ranges: NO_RANGES, nameRanges: NO_RANGES, links: hits } : NO_MATCH;
    }
    case "backlink": {
      const incoming = ctx.input.backlinks ?? [];
      let matched = false;
      const hits: SearchLinkMatch[] = [];
      for (const back of incoming) {
        if (!matcherMatchesAny(expr.matcher, ctx, [back.sourcePath, back.sourceBasename])) continue;
        matched = true;
        if (!collect) break;
        hits.push({
          path: back.sourcePath,
          from: back.from,
          to: back.to,
          context: back.context ?? "",
        });
      }
      return matched ? { matched: true, ranges: NO_RANGES, nameRanges: NO_RANGES, links: hits } : NO_MATCH;
    }
    case "orphan": {
      // Missing backlink data (undefined) is "unknown", not orphan; only an
      // explicit empty incoming set proves orphanhood.
      const incoming = ctx.input.backlinks;
      if (incoming === undefined || incoming.length > 0) return NO_MATCH;
      if (expr.tag) {
        const sensitive = caseSensitive(expr.tag.caseMode, ctx);
        const needle = sensitive ? expr.tag.text : expr.tag.text.toLowerCase();
        if (needle.length > 0) {
          // `orphan:tag/xxx` matches tag `tag/xxx` (verbatim) or `xxx` (filter style)
          const needles = needle.startsWith("tag/") ? [needle, needle.slice(4)] : [needle];
          const tags = sensitive ? ctx.input.tags : lowerTags(ctx);
          const hit = tags.some((tag) => needles.some((n) => n.length > 0 && tagMatches(tag, n)));
          if (!hit) return NO_MATCH;
        }
      }
      return MATCH_NO_RANGES;
    }
    case "term":
      return evalTerm(expr, ctx, scope, collect);
  }
}

function evalTerm(term: TermExpr, ctx: EvalCtx, scope: Scope, collect: boolean): NodeResult {
  const matcher = term.matcher;
  switch (term.field) {
    case "content": {
      const r = matchContent(matcher, ctx, scope, collect);
      return r.matched
        ? { matched: true, ranges: r.ranges, nameRanges: NO_RANGES, links: NO_LINKS }
        : NO_MATCH;
    }
    case "default": {
      // default = content ∪ basename. The basename side is skipped inside
      // line: scopes so the same-line constraint stays meaningful.
      const content = matchContent(matcher, ctx, scope, collect);
      const name = scope.isLine
        ? { matched: false, ranges: NO_RANGES }
        : matchName(matcher, ctx, "basename", collect);
      if (!content.matched && !name.matched) return NO_MATCH;
      return {
        matched: true,
        ranges: content.matched ? content.ranges : NO_RANGES,
        nameRanges: name.matched ? name.ranges : NO_RANGES,
        links: NO_LINKS,
      };
    }
    case "file": {
      const r = matchName(matcher, ctx, "fileName", collect);
      if (!r.matched) return NO_MATCH;
      return {
        matched: true,
        ranges: NO_RANGES,
        nameRanges: clampToBasename(r.ranges, ctx.input.basename.length),
        links: NO_LINKS,
      };
    }
    case "path":
      return matchName(matcher, ctx, "path", false).matched ? MATCH_NO_RANGES : NO_MATCH;
    case "tag":
      return matchTags(matcher, ctx) ? MATCH_NO_RANGES : NO_MATCH;
  }
}

/** #473: decode a link target for matching (percent-encoded paths such as
 *  `10%20Standard/` must match `"10 Standard"`). Malformed escapes stay raw. */
function decodeTarget(target: string): string {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/** #473: does a link matcher hit any of the candidate strings? Text matchers
 *  are case-insensitive unless match-case/the Aa toggle makes them sensitive;
 *  regex matchers test every candidate. */
function matcherMatchesAny(
  matcher: SearchMatcher,
  ctx: EvalCtx,
  values: ReadonlyArray<string | null | undefined>,
): boolean {
  const strings: string[] = [];
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) strings.push(v);
  }
  if (strings.length === 0) return false;
  if (matcher.kind === "regex") {
    const re = getRegex(ctx, matcher);
    for (const s of strings) {
      re.lastIndex = 0;
      if (re.test(s)) return true;
    }
    return false;
  }
  const sensitive = caseSensitive(matcher.caseMode, ctx);
  const needle = sensitive ? matcher.text : lowerNeedle(ctx, matcher);
  if (needle.length === 0) return true;
  for (const s of strings) {
    if ((sensitive ? s : s.toLowerCase()).includes(needle)) return true;
  }
  return false;
}

/** Exact tag, or prefix at a "/" boundary (`work` hits `work/phone`, not `workshop`). */
function tagMatches(tag: string, needle: string): boolean {
  return tag === needle || (tag.startsWith(needle) && tag[needle.length] === "/");
}

function matchContent(
  matcher: SearchMatcher,
  ctx: EvalCtx,
  scope: Scope,
  collect: boolean,
): { matched: boolean; ranges: SearchMatchRange[] } {
  if (matcher.kind === "text") {
    if (caseSensitive(matcher.caseMode, ctx)) {
      return textScan(scope.text, matcher.text, scope.offset, collect);
    }
    const lo = (scope.lower ??= lowerText(scope.text));
    return textScan(lo.hay, lowerNeedle(ctx, matcher), scope.offset, collect, lo.starts, lo.ends);
  }
  return regexScan(getRegex(ctx, matcher), scope.text, scope.offset, collect);
}

function matchName(
  matcher: SearchMatcher,
  ctx: EvalCtx,
  key: NameKey,
  collect: boolean,
): { matched: boolean; ranges: SearchMatchRange[] } {
  if (matcher.kind === "text") {
    if (caseSensitive(matcher.caseMode, ctx)) {
      return textScan(ctx.input[key], matcher.text, 0, collect);
    }
    const lo = lowerName(ctx, key);
    return textScan(lo.hay, lowerNeedle(ctx, matcher), 0, collect, lo.starts, lo.ends);
  }
  return regexScan(getRegex(ctx, matcher), ctx.input[key], 0, collect);
}

function matchTags(matcher: SearchMatcher, ctx: EvalCtx): boolean {
  if (matcher.kind === "regex") {
    const re = getRegex(ctx, matcher);
    for (const tag of ctx.input.tags) {
      re.lastIndex = 0;
      if (re.test(tag)) return true;
    }
    return false;
  }
  const sensitive = caseSensitive(matcher.caseMode, ctx);
  const needle = sensitive ? matcher.text : lowerNeedle(ctx, matcher);
  if (needle.length === 0) return false;
  const tags = sensitive ? ctx.input.tags : lowerTags(ctx);
  // exact tag, or prefix at a "/" boundary (tag:work hits work/phone, not workshop)
  for (const tag of tags) {
    if (tagMatches(tag, needle)) return true;
  }
  return false;
}

function textScan(
  hay: string,
  needle: string,
  offset: number,
  collect: boolean,
  starts: Int32Array | null = null,
  ends: Int32Array | null = null,
): { matched: boolean; ranges: SearchMatchRange[] } {
  if (needle.length === 0) return { matched: true, ranges: [] };
  let idx = hay.indexOf(needle);
  if (idx === -1) return { matched: false, ranges: [] };
  const ranges: SearchMatchRange[] = [];
  while (idx !== -1) {
    const last = idx + needle.length - 1;
    ranges.push({
      from: offset + (starts ? starts[idx] : idx),
      to: offset + (ends ? ends[last] : idx + needle.length),
    });
    if (!collect) break;
    idx = hay.indexOf(needle, idx + needle.length);
  }
  return { matched: true, ranges };
}

function regexScan(
  re: RegExp,
  hay: string,
  offset: number,
  collect: boolean,
): { matched: boolean; ranges: SearchMatchRange[] } {
  const ranges: SearchMatchRange[] = [];
  let matched = false;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(hay)) !== null) {
    matched = true;
    const len = m[0].length;
    if (len > 0) ranges.push({ from: offset + m.index, to: offset + m.index + len });
    if (!collect) break;
    if (len === 0) {
      // zero-length match: step forward to avoid an infinite loop. Step over
      // a full surrogate pair — with /u, a mid-pair lastIndex snaps back to
      // the pair start and the same zero-length match would repeat forever.
      const cc = hay.charCodeAt(m.index);
      re.lastIndex = m.index + (cc >= 0xd800 && cc <= 0xdbff ? 2 : 1);
      if (re.lastIndex > hay.length) break;
    }
  }
  return { matched, ranges };
}

function splitLines(scope: Scope): Scope[] {
  const out: Scope[] = [];
  const text = scope.text;
  let start = 0;
  for (;;) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    let sliceEnd = end;
    if (sliceEnd > start && text[sliceEnd - 1] === "\r") sliceEnd--;
    out.push({
      text: text.slice(start, sliceEnd),
      offset: scope.offset + start,
      isLine: true,
      lower: null,
      lines: null,
    });
    if (end >= text.length) break;
    start = end + 1;
  }
  return out;
}

function lowerName(ctx: EvalCtx, key: NameKey): LoweredText {
  let v = ctx.lowerNames.get(key);
  if (v === undefined) {
    v = lowerText(ctx.input[key]);
    ctx.lowerNames.set(key, v);
  }
  return v;
}

function lowerTags(ctx: EvalCtx): readonly string[] {
  return (ctx.lowerTags ??= ctx.input.tags.map((t) => t.toLowerCase()));
}

/** Map each `%interactive` task's content offset to its checked state.
 *  Keyed by offset (not line index) so nested `line:` scopes stay aligned. */
function adocTaskOffsets(ctx: EvalCtx): Map<number, boolean> {
  if (ctx.adocTaskOffsets !== null) return ctx.adocTaskOffsets;
  const map = new Map<number, boolean>();
  const lines = ctx.input.content.split("\n");
  ctx.adocTaskOffsets = map;
  for (const item of parseAdocChecklist(ctx.input.content)) {
    if (!item.interactive) continue;
    let off = 0;
    for (let i = 0; i < item.line; i++) off += lines[i].length + 1;
    map.set(off, item.checked);
  }
  return map;
}

function lowerNeedle(ctx: EvalCtx, matcher: TextMatcher): string {
  let v = ctx.lowerNeedles.get(matcher);
  if (v === undefined) {
    v = matcher.text.toLowerCase();
    ctx.lowerNeedles.set(matcher, v);
  }
  return v;
}

function getRegex(ctx: EvalCtx, matcher: RegexMatcher): RegExp {
  let re = ctx.regexes.get(matcher);
  if (!re) {
    re = new RegExp(matcher.source, matcher.flags + "g");
    ctx.regexes.set(matcher, re);
  }
  return re;
}

function clampToBasename(ranges: SearchMatchRange[], baseLen: number): SearchMatchRange[] {
  const out: SearchMatchRange[] = [];
  for (const r of ranges) {
    if (r.from < baseLen) out.push({ from: r.from, to: Math.min(r.to, baseLen) });
  }
  return out;
}

function mergeRanges(ranges: SearchMatchRange[]): SearchMatchRange[] {
  if (ranges.length === 0) return [];
  const sorted = ranges.slice().sort((a, b) => a.from - b.from || a.to - b.to);
  const out: SearchMatchRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) {
      if (r.to > last.to) last.to = r.to;
    } else {
      out.push({ from: r.from, to: r.to });
    }
  }
  return out;
}
