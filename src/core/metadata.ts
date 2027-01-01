import type {
  BacklinkEntry,
  BlockRef,
  FileNode,
  FootnoteRef,
  FootnoteRefMark,
  FrontmatterData,
  GraphData,
  GraphEdge,
  GraphNode,
  HeadingRef,
  LinkRef,
  NoteMetadata,
  TagRef,
} from "./types";
import type { Vault } from "./vault";
import { EventBus } from "./events";
import { Store } from "./store";
import {
  formatOfPath,
  formatPreferenceRank,
  isIndexable,
  resolveExtensionOrder,
  stripDocExtension,
} from "./parsers/indexable";
import { parseAsciiDoc } from "./parsers/asciidoc";
import { parsePlainText } from "./parsers/plaintext";
import { parseRst } from "./parsers/rst";
import { parseDjot } from "./parsers/djot";
import { findFrontmatterClose } from "./frontmatter";
import { isAsciiDocPath } from "./parsers/asciidoc";
import { adocAttributeHeaderAsProperties, adocHeaderFields } from "./adocProperties";
import { buildDocIndex, includeEdges, type IncludeEdge } from "./docsAsCode";

const WIKILINK_RE = /\[\[([^\[\]\|#]+)(?:#([^\[\]\|]*))?(?:\|([^\[\]]*))?\]\]/g;
/** Standard markdown inline link/image `[text](href)` / `![alt](href "title")`
 *  (R70). m[1]=optional `!`, m[2]=text, m[3]=href (no whitespace/`)`). Title is
 *  matched-and-discarded. Reference-style `[a][b]` and angle `(<url>)` forms are
 *  out of scope (Obsidian writes bare hrefs, %20-encoding spaces). */
const MARKDOWN_LINK_RE = /(!?)\[([^\]]*)\]\(\s*([^\s)]+)(?:\s+"[^"]*")?\s*\)/g;
/** Inline `#tag` recognition (frozen): a tag follows a line-start/space/`(`
 *  boundary (m[1]) and its body (m[2], no leading #) admits `/` for nesting and
 *  BMP CJK. Exported so `core/tagRewrite.ts` scans tags with the EXACT same
 *  regex the indexer uses — detector/rewriter never diverge (R68 lesson). */
export const TAG_RE = /(^|[\s(])#([A-Za-z0-9_\/\-一-鿿]+)/g;
const HEADING_RE = /^(#{1,6})\s+(.+)$/gm;
const CODE_FENCE_RE = /```[\s\S]*?(```|$)/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;
/** Trailing `^block-id` marker at a line end (R13, frozen contract regex). */
const BLOCK_MARKER_RE = /\s\^([A-Za-z0-9-]+)\s*$/;
/** `[^id]: content` footnote definition line (R65, ㉘). id charset matches the
 *  frozen R18 reading-view contract (markdown.ts FOOTNOTE_DEF_RE); multiline so
 *  matchAll yields every definition with its line-start offset. Column-0 anchored
 *  like HEADING_RE / TAG_RE / BLOCK_MARKER_RE (the codebase convention — indented
 *  defs are out of scope, same as indented headings for the outline pane). */
const FOOTNOTE_DEF_RE = /^\[\^([^\s[\]]+)\]:.*$/gm;
/** R127: an inline `[^id]` footnote REFERENCE marker — same id charset as the definition.
 *  Scanned on `masked` so refs inside code / frontmatter are excluded; matchAll yields every
 *  occurrence (duplicate ids kept). The loop drops only a definition's OWN marker (col-0 `[^id]:`,
 *  matching FOOTNOTE_DEF_RE's anchor) — a mid-line `[^id]:` is a genuine ref (R127 review F1). */
const FOOTNOTE_REF_RE = /\[\^([^\s[\]]+)\]/g;

/**
 * Blank out code-fence and inline-code regions with same-length runs of spaces
 * so links/tags/mentions inside them are ignored while every downstream offset
 * stays byte-aligned with the input (R24 pure extraction — byte-for-byte the
 * same logic `parseNote` used inline since R13). Reused by
 * `core/unlinkedMentions.ts` so fence / inline-code recognition lives in exactly
 * one place and never diverges between the two scanners.
 */
export function maskCodeRegions(s: string): string {
  return s
    .replace(CODE_FENCE_RE, (m) => " ".repeat(m.length))
    .replace(INLINE_CODE_RE, (m) => " ".repeat(m.length));
}

/** Span of a link subpath target inside a note (R14, frozen contract). */
export interface SubpathSpan {
  kind: "heading" | "block";
  /** anchor start (heading line start / block paragraph start) */
  from: number;
  /** range end: heading = section end (start of the next heading with
   *  level <= it, else end of file); block = block paragraph end */
  to: number;
}

/** Markdown-stripped, space-collapsed, lowercased heading text — mirrors
 *  Obsidian's stripHeading link-matching semantics (loose second pass only;
 *  the exact raw-text match always wins first). Moved here from core/embeds.ts
 *  in R14 so resolveSubpath owns all heading-matching logic. */
export function stripHeadingText(text: string): string {
  return text
    .replace(/[*_`~]|\[\[|\]\]|[[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Parse a leading YAML frontmatter block (minimal subset: scalar values,
 * inline lists `[a, b]`, and block lists). Returns null if absent.
 */
export function parseFrontmatter(content: string): FrontmatterData | null {
  if (!content.startsWith("---")) return null;
  const firstLineEnd = content.indexOf("\n");
  if (firstLineEnd === -1 || content.slice(0, firstLineEnd).trim() !== "---") return null;
  const close = findFrontmatterClose(content, firstLineEnd + 1);
  if (close === null) return null;
  const to = close.to;
  const body = content.slice(firstLineEnd + 1, close.bodyTo);

  const fields: Record<string, string | string[]> = {};
  let currentKey: string | null = null;
  for (const rawLine of body.split("\n")) {
    const line = rawLine.replace(/\t/g, "  ");
    if (!line.trim()) continue;
    const itemMatch = /^\s+-\s+(.+)$/.exec(line);
    if (itemMatch && currentKey) {
      const list = fields[currentKey];
      const value = unquote(itemMatch[1]);
      if (Array.isArray(list)) list.push(value);
      else fields[currentKey] = [value];
      continue;
    }
    const kv = /^([A-Za-z0-9_\-. ]+):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    // keys keep their authored case (Obsidian-faithful shape for plugins);
    // well-known fields are looked up case-insensitively via fmField()
    const key = kv[1].trim();
    const raw = kv[2].trim();
    currentKey = key;
    if (!raw) {
      fields[key] = []; // block list (or empty) follows
    } else if (raw.startsWith("[") && raw.endsWith("]")) {
      fields[key] = raw
        .slice(1, -1)
        .split(",")
        .map((s) => unquote(s))
        .filter(Boolean);
    } else {
      fields[key] = unquote(raw);
    }
  }
  return { fields, from: 0, to };
}

function unquote(s: string): string {
  const t = s.trim();
  return /^(['"]).*\1$/.test(t) ? t.slice(1, -1) : t;
}

/** Normalize a frontmatter field value to a trimmed, non-empty string list
 *  (scalar → comma-split). Exported so `core/tagRewrite.ts` reads `tags:` values
 *  through the same lens the indexer uses. */
export function asList(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean);
}

/** Case-insensitive frontmatter field lookup (keys keep their authored case). */
export function fmField(
  fields: Record<string, string | string[]>,
  name: string,
): string | string[] | undefined {
  if (name in fields) return fields[name];
  const lower = name.toLowerCase();
  for (const k of Object.keys(fields)) {
    if (k.toLowerCase() === lower) return fields[k];
  }
  return undefined;
}

/** R73: cssclasses/cssclass frontmatter → sanitized CSS class tokens to apply to
 *  the note view container (Obsidian: per-note theme/snippet targeting). Reads
 *  both the plural `cssclasses` and the legacy singular `cssclass` (case-
 *  insensitive). Accepts a YAML list, a comma string, or a space-separated
 *  string; each entry is further split on whitespace (a class token cannot
 *  contain whitespace). Dedupes, drops empties, preserves order. Read-only — not
 *  indexed; the view layer reads it live off the editor buffer. */
export function getCssClasses(content: string): string[] {
  const fields = parseFrontmatter(content)?.fields;
  if (!fields) return [];
  const raw = [...asList(fmField(fields, "cssclasses")), ...asList(fmField(fields, "cssclass"))];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    for (const token of entry.split(/\s+/)) {
      if (token && !seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
    }
  }
  return out;
}

/**
 * R65/R223: extract `[^id]: content` footnote definitions from already-`masked` text.
 * Matched on `masked` (so defs inside fenced/inline code are excluded and offsets line up
 * with `content`), but the content text is sliced from the ORIGINAL `content` so inline code
 * in the body survives un-masked. The content offset is taken from the `]:` boundary (the id
 * charset excludes `]`, so the FIRST `]:` is the definition's) — NOT from a masked content-
 * group length, which would drop a leading inline-code span (masking blanks it; a greedy
 * `[ \t]*` would then eat the blanks). Duplicate ids keep BOTH (document order). Multi-line
 * continuation lines are not merged (single-line preview); col-0 anchored (see RE). Pure.
 */
export function extractFootnoteDefs(content: string, masked: string): FootnoteRef[] {
  const footnotes: FootnoteRef[] = [];
  for (const m of masked.matchAll(FOOTNOTE_DEF_RE)) {
    const afterColon = m.index! + m[0].indexOf("]:") + 2;
    footnotes.push({
      id: m[1],
      content: content.slice(afterColon, m.index! + m[0].length).trim(),
      from: m.index!,
      to: m.index! + m[0].length,
    });
  }
  return footnotes;
}

/**
 * R223: parse footnote definitions straight from raw note text (frontmatter blanked +
 * code masked first, exactly as parseNote does). Lets the Footnotes pane parse LIVE
 * document text (so edit positions never go stale vs the lagging metadata index) while
 * sharing one parser with the indexer — no drift. Pure.
 */
export function parseFootnoteDefinitions(content: string): FootnoteRef[] {
  const frontmatter = parseFrontmatter(content) ?? undefined;
  const withoutFm = frontmatter
    ? " ".repeat(frontmatter.to) + content.slice(frontmatter.to)
    : content;
  return extractFootnoteDefs(content, maskCodeRegions(withoutFm));
}

/**
 * ADKM: parse one document according to its format.
 *
 * Both formats produce the same `NoteMetadata` shape, so every downstream
 * consumer (graph, backlinks, outline, search, compat layer) stays
 * format-blind — only this dispatch and the resolvers know about extensions.
 */
export function parseDocument(path: string, content: string): NoteMetadata {
  // Format dispatch table — optional RST/Djot never fall through to Markdown
  // or AsciiDoc parsing (issue #266). `.adoc` stays the fixed default format.
  switch (formatOfPath(path)) {
    case "adoc":
      return parseAsciiDoc(path, content);
    case "rst":
      return parseRst(path, content);
    case "djot":
      return parseDjot(path, content);
    // `.txt` 是无结构纯文本：不跑 Markdown 扫描（否则首行 `#`、`[[…]]`、`#tag`
    // 都会被误判成标题/链接/标签），只留正文长度供索引与搜索使用（T-068）。
    case "txt":
      return parsePlainText(path, content);
    default:
      return parseNote(path, content);
  }
}

/** Parse one markdown document into metadata. Exported for tests/reuse. */
export function parseNote(path: string, content: string): NoteMetadata {
  const frontmatter = parseFrontmatter(content) ?? undefined;
  // blank out frontmatter + code regions so links/tags inside are ignored,
  // while keeping offsets stable
  const withoutFm = frontmatter
    ? " ".repeat(frontmatter.to) + content.slice(frontmatter.to)
    : content;
  const masked = maskCodeRegions(withoutFm);

  const links: LinkRef[] = [];
  for (const m of masked.matchAll(WIKILINK_RE)) {
    const target = m[1].trim();
    if (!target) continue;
    links.push({
      target,
      subpath: m[2]?.trim() || undefined,
      alias: m[3]?.trim() || undefined,
      from: m.index!,
      to: m.index! + m[0].length,
      context: makeSnippet(content, m.index!, m.index! + m[0].length),
      kind: "wikilink",
      sourceLine: lineOfOffset(content, m.index!),
    });
  }
  // R70: standard markdown links `[text](href)` — indexed so file renames can
  // rewrite them too (R16 closed only wikilinks). Image embeds `![](…)` (m[1]),
  // external schemes (`https:` / `mailto:` …), protocol-relative `//`, and pure
  // same-file anchors `#x` are NOT vault links → skipped. The raw href is kept
  // verbatim as the target (resolveMarkdownLink decodes/strips at resolution).
  for (const m of masked.matchAll(MARKDOWN_LINK_RE)) {
    const href = m[3];
    if (href.startsWith("#") || href.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    // R243: index image embeds `![](x)` too (needed for accurate attachment orphan detection +
    // so renames rewrite them). The LinkRef span EXCLUDES the leading `!` (from = match + 1) so
    // R16's rewrite preserves the embed marker automatically — it rewrites only `[text](href)`,
    // leaving the `!` before the span untouched (`![](old)` → `![](new)`, never demoted to a link).
    const from = m[1] === "!" ? m.index! + 1 : m.index!;
    links.push({
      target: href,
      alias: m[2] || undefined,
      from,
      to: m.index! + m[0].length,
      context: makeSnippet(content, m.index!, m.index! + m[0].length),
      kind: "markdown",
      sourceLine: lineOfOffset(content, from),
    });
  }

  const tags: TagRef[] = [];
  for (const m of masked.matchAll(TAG_RE)) {
    tags.push({ tag: m[2], from: m.index! + m[1].length });
  }

  const headings: HeadingRef[] = [];
  for (const m of masked.matchAll(HEADING_RE)) {
    headings.push({ level: m[1].length, text: m[2].trim(), from: m.index! });
  }

  // R65: footnote definitions `[^id]: content` (R223: extracted to extractFootnoteDefs,
  // reusing this already-computed `masked` so the indexer and the Footnotes pane share
  // exactly one parser — no double-mask, no drift).
  const footnotes = extractFootnoteDefs(content, masked);
  // R127: inline `[^id]` references in the body (footnoteRefs). Scanned on `masked` (so refs
  // inside fenced/inline code + frontmatter are excluded, like the definitions above). A
  // definition's own marker is a col-0 `[^id]:` (FOOTNOTE_DEF_RE's anchor) — skip exactly those,
  // NOT every `[^id]:` (a mid-line one is a real ref, R127 review F1). Document order; dups kept.
  const footnoteRefs: FootnoteRefMark[] = [];
  for (const m of masked.matchAll(FOOTNOTE_REF_RE)) {
    const to = m.index! + m[0].length;
    const atLineStart = m.index === 0 || masked[m.index! - 1] === "\n";
    if (atLineStart && masked[to] === ":") continue; // this `[^id]:` is a definition, not a ref
    footnoteRefs.push({ id: m[1], from: m.index!, to });
  }

  // `^block-id` markers at line ends (R13). Scanned against `masked` (all
  // replacements are same-length, so offsets line up with `content`), which
  // excludes fences, inline code and the frontmatter block. A block span is
  // the contiguous run of non-blank lines containing the marker line
  // (paragraph approximation), expanded up/down to blank lines or the
  // document edges; the frontmatter region counts as blank so spans never
  // reach into it. Duplicate ids (case-insensitive): the LATER one wins,
  // mirroring the official Record<string, BlockCache> overwrite semantics.
  const blocks: BlockRef[] = [];
  {
    const blockIndexById = new Map<string, number>(); // lowercased id -> index
    // A block marker is `\s^id` at a line END, so a matching line MUST contain
    // a literal '^'. Slicing and regex-testing every line is O(lines) and
    // dominates the parse of a large document (566k lines ~ 40ms). Instead,
    // locate the '^' characters with one native scan and only examine the
    // lines that contain one. Offsets stay aligned because masking replaces
    // matched spans with same-length spaces, and line boundaries still come
    // from `content` (a fenced block's newlines are blanked in `masked`, but
    // the document's own line structure is what the marker sits in).
    const isBlankRange = (from: number, to: number): boolean =>
      withoutFm.slice(from, to).trim() === "";
    // end offset (exclusive) of the line that starts at `from`
    const lineEndAt = (from: number): number => {
      const nl = content.indexOf("\n", from);
      let end = nl === -1 ? content.length : nl;
      if (end > from && content.charCodeAt(end - 1) === 13 /* \r */) end--;
      return end;
    };
    // the line AFTER the one that starts at `from`, or null at the last line
    const nextLine = (from: number): { start: number; end: number } | null => {
      const nl = content.indexOf("\n", from);
      if (nl === -1) return null;
      const start = nl + 1;
      const nl2 = content.indexOf("\n", start);
      let end = nl2 === -1 ? content.length : nl2;
      if (end > start && content.charCodeAt(end - 1) === 13 /* \r */) end--;
      return { start, end };
    };
    // the line BEFORE the one that starts at `from`, or null at the first line
    const prevLine = (from: number): { start: number; end: number } | null => {
      if (from === 0) return null;
      let end = from - 1; // the '\n' that terminates the previous line
      if (end > 0 && content.charCodeAt(end - 1) === 13 /* \r */) end--;
      const start = content.lastIndexOf("\n", end - 1) + 1;
      return { start, end };
    };
    let searchFrom = 0;
    let lastLineStart = -1;
    for (;;) {
      const caret = masked.indexOf("^", searchFrom);
      if (caret === -1) break;
      searchFrom = caret + 1;
      const lineStart = content.lastIndexOf("\n", caret - 1) + 1;
      if (lineStart === lastLineStart) continue; // another '^' on the same line
      lastLineStart = lineStart;
      const m = BLOCK_MARKER_RE.exec(masked.slice(lineStart, lineEndAt(lineStart)));
      if (!m) continue;
      // expand up/down over the contiguous non-blank run (paragraph span)
      let startOffset = lineStart;
      let prev = prevLine(lineStart);
      while (prev !== null && !isBlankRange(prev.start, prev.end)) {
        startOffset = prev.start;
        prev = prevLine(prev.start);
      }
      let endOffset = lineEndAt(lineStart);
      let next = nextLine(lineStart);
      while (next !== null && !isBlankRange(next.start, next.end)) {
        endOffset = next.end;
        next = nextLine(next.start);
      }
      const ref: BlockRef = { id: m[1], from: startOffset, to: endOffset };
      const existing = blockIndexById.get(m[1].toLowerCase());
      if (existing !== undefined) blocks[existing] = ref;
      else {
        blockIndexById.set(m[1].toLowerCase(), blocks.length);
        blocks.push(ref);
      }
    }
  }

  // frontmatter contributes tags + aliases to the index
  const fm = frontmatter?.fields ?? {};
  const aliases = asList(fmField(fm, "aliases") ?? fmField(fm, "alias"));
  for (const raw of asList(fmField(fm, "tags") ?? fmField(fm, "tag"))) {
    // frontmatter can author junk (`["#", "bad space"]`); a real tag is non-empty
    // and whitespace-free — drop the rest so the index / Tags pane / `#` completion
    // never surface broken tag tokens (R41 review).
    const tag = raw.replace(/^#/, "").trim();
    if (tag !== "" && !/\s/.test(tag)) tags.push({ tag, from: 0 });
  }

  return {
    path,
    links,
    tags,
    headings,
    blocks,
    footnotes,
    footnoteRefs,
    frontmatter,
    aliases,
    contentLength: content.length,
  };
}

/**
 * MetadataIndex — maintains parsed metadata for every markdown file and
 * derives: link resolution, backlinks, the global graph, and the tag map.
 * Rebuilds incrementally on vault events; emits "metadata:updated".
 */
export interface HydratedMetadata {
  mtime: number;
  size: number;
  meta: NoteMetadata;
}

/** One file whose read/parse failed during the last index pass (§9.2). Kept in
 *  memory so the failure is queryable and reachable from the UI — a single bad
 *  document must not abort the rest of the index, and the failure must be visible. */
export interface ParseErrorEntry {
  path: string;
  message: string;
}

/** #473: one incoming resolved link — the source note plus the LinkRef
 *  occurrence inside it (offset, context) for search context/jump targets. */
export interface IncomingLinkRef {
  /** the note that links TO the target */
  sourcePath: string;
  /** the link occurrence inside `sourcePath` */
  link: LinkRef;
}

/** Supplies previously-persisted metadata (T-039). Returning an empty map is
 *  fine: every miss simply falls back to reading and parsing the file. */
export type MetadataHydrator = () => Promise<Map<string, HydratedMetadata>>;

export class MetadataIndex {
  /** bumped on every reindex so React views can subscribe cheaply */
  readonly revision = new Store(0);
  private byPath = new Map<string, NoteMetadata>();
  /** Issue #379: header `:attr:` fields for `.adoc` notes (null-proto map). */
  private adocFieldsByPath = new Map<string, Record<string, string>>();
  /** lowercase basename (no ext) -> set of full paths */
  private nameToPaths = new Map<string, Set<string>>();
  /** lowercase full path -> canonical path (O(1) exact-path link resolution) */
  private lowerPathToPath = new Map<string, string>();
  /** lazily built non-markdown attachment lookup; null = stale (rebuild on demand) */
  private attachmentMaps: {
    lowerPathToPath: Map<string, string>;
    lowerBasenameToPaths: Map<string, string[]>;
  } | null = null;
  /** R22: lazy vault-wide frontmatter key list, cached per revision */
  private propertyKeysCache: { rev: number; adocOn: boolean; keys: string[] } | null = null;
  /** R30: lazy vault-wide frontmatter key → file count, cached per revision */
  private propertyKeyCountsCache: {
    rev: number;
    adocOn: boolean;
    counts: Map<string, number>;
  } | null = null;
  /** R41: tag → file-set cache, keyed on the index revision (the `#` completion
   *  hot path + Tags pane both call getTagMap per keystroke/render). */
  private tagMapCache: { rev: number; map: Map<string, Set<string>> } | null = null;
  /** R101 (㊵ 续续续续): attachment path → set of notes referencing it (graph nodes) */
  private attachmentRefMapCache: { rev: number; map: Map<string, Set<string>> } | null = null;
  /** R106 (㉟ 续): note path → its frontmatter aliases (only notes that have any) */
  private aliasMapCache: { rev: number; map: Map<string, string[]> } | null = null;
  /** #473: target path → incoming resolved links (source + LinkRef). Built in
   *  one vault pass per index revision so link-aware search reads a note's
   *  backlinks in O(1) instead of scanning every note per file. */
  private backlinkMapCache: { rev: number; map: Map<string, IncomingLinkRef[]> } | null = null;
  /** #387: resolved `include::` assembly edges, cached per index revision. */
  private includeEdgeCache: { rev: number; edges: IncludeEdge[] } | null = null;
  /** §9.2: path → parse/read failure message for files the last index pass could
   *  not ingest. Cleared on successful rebuild; re-registered on the next failure. */
  private parseErrors = new Map<string, string>();

  /** Set by the search indexer once the persisted store is reachable. */
  private hydrator: MetadataHydrator | null = null;

  constructor(
    private vault: Vault,
    private events: EventBus,
  ) {
    events.on("vault:changed", ({ reason }) => {
      // any tree mutation (load/create/rename/delete/external) may add or remove
      // attachments — drop the lazy maps and rebuild on next resolveAttachment()
      this.attachmentMaps = null;
      if (reason === "load") void this.rebuildAll();
    });
    events.on("file:modified", ({ path }) => void this.reindexFile(path));
    events.on("file:created", ({ path }) => void this.reindexFile(path));
    events.on("file:deleted", ({ path }) => this.dropPath(path));
    events.on("file:renamed", ({ oldPath, newPath }) => {
      if (isIndexable(newPath)) {
        this.dropPath(oldPath, false);
        void this.reindexFile(newPath);
      } else {
        // folder rename: drop the old subtree, re-index everything under newPath
        void this.reindexFolder(oldPath, newPath);
      }
    });
  }

  /* ---------- indexing ---------- */

  /** Issue #379: capture `.adoc` header attributes alongside the index entry so
   *  All Properties / property queries work without re-reading every file. */
  private recordAdocFields(path: string, content: string): void {
    if (!isAsciiDocPath(path)) return;
    const fields = adocHeaderFields(content);
    if (Object.keys(fields).length > 0) this.adocFieldsByPath.set(path, fields);
    else this.adocFieldsByPath.delete(path);
  }

  /** Install (or clear) the persisted-metadata source used by `rebuildAll`. */
  setHydrator(hydrator: MetadataHydrator | null): void {
    this.hydrator = hydrator;
  }

  async rebuildAll(): Promise<void> {
    const t0 = performance.now();
    // Warm start: rows whose mtime/size still match are restored from the
    // persisted index instead of being read and parsed again. Read+parse is
    // ~287 ms on a 415-file vault (69% of it reads), so this is the whole point.
    const hydrated = this.hydrator === null ? null : await this.hydrator().catch(() => null);
    this.byPath.clear();
    this.adocFieldsByPath.clear();
    this.parseErrors.clear();
    this.nameToPaths.clear();
    await this.indexFiles(this.vault.getIndexableFiles(), hydrated);
    perfMark("metadataHydrated", hydrated?.size ?? 0);
    this.rebuildNameMap();
    perfMark("metadataIndexMs", performance.now() - t0);
    perfMark("metadataFiles", this.byPath.size);
    this.bump();
  }

  /** Parse a list of files with a small worker pool (bounded concurrency).
   *  `hydrated` entries that still match the file's mtime/size skip the read. */
  private async indexFiles(
    files: FileNode[],
    hydrated: Map<string, HydratedMetadata> | null = null,
    concurrency = 8,
  ): Promise<void> {
    let next = 0; // index cursor — Array.shift() would be O(n²) on 10k files
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= files.length) return;
        const f = files[i];
        const cached = hydrated?.get(f.path);
        // 1s slack mirrors the backfill's tolerance for coarse timestamps.
        if (
          cached !== undefined &&
          f.mtime !== undefined &&
          Math.abs(cached.mtime - f.mtime) < 1000 &&
          (f.size === undefined || cached.size === f.size)
        ) {
          this.byPath.set(f.path, cached.meta);
          this.clearParseError(f.path);
          continue;
        }
        try {
          const content = await this.vault.read(f.path);
          this.byPath.set(f.path, parseDocument(f.path, content));
          this.recordAdocFields(f.path, content);
          this.clearParseError(f.path);
        } catch (err) {
          // §9.2: one bad file must not abort the rest of the index; the failure
          // is recorded in memory so the UI can surface it (getParseErrors).
          console.warn(`[metadata] failed to index ${f.path}`, err);
          this.recordParseError(f.path, err);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, files.length) }, worker),
    );
  }

  private async reindexFile(path: string): Promise<void> {
    if (!isIndexable(path)) {
      // R101: a non-md file create/modify changes the attachment SET (createBinary +
      // the external fs-watcher both fire file:created for attachments) → bump so
      // attachment-dependent consumers (getAttachmentMap cache, graph rebuild) refresh.
      // Mirrors how delete (dropPath) / rename (reindexFolder) already bump; only the
      // create path was silent. md files fall through to the normal index+bump below.
      this.bump();
      return;
    }
    // guard against late events for files that no longer exist (ghost entries)
    if (!this.vault.fileExists(path)) {
      if (this.byPath.delete(path) || this.parseErrors.delete(path)) {
        this.rebuildNameMap();
        this.bump();
      }
      return;
    }
    try {
      const content = await this.vault.read(path);
      this.byPath.set(path, parseDocument(path, content));
      this.recordAdocFields(path, content);
      this.clearParseError(path);
    } catch (err) {
      this.byPath.delete(path);
      this.adocFieldsByPath.delete(path);
      this.recordParseError(path, err);
    }
    this.rebuildNameMap();
    this.bump();
  }

  /** Folder rename: drop the old subtree, then index every md file under newPath. */
  private async reindexFolder(oldPath: string, newPath: string): Promise<void> {
    this.dropPath(oldPath, false);
    const prefix = newPath + "/";
    const files = this.vault.getIndexableFiles().filter((f) => f.path.startsWith(prefix));
    await this.indexFiles(files);
    this.rebuildNameMap();
    this.bump();
  }

  /** Re-parse the given paths from CURRENT vault content right now (missing
   *  paths skipped and dropped from the index), rebuild the name map, bump
   *  once. Deterministic alternative to waiting for the async event-driven
   *  reindex (R16 link-rewrite capture/verify phases). Non-.md paths ignored.
   *  `readText` (R16 review fix): optional in-memory source — a live editor
   *  buffer must win over disk so capture-phase discovery still converges
   *  when a flush failed (locked/read-only file); persistence may lag, the
   *  index must not. */
  async ensureFresh(
    paths: string[],
    readText?: (path: string) => string | undefined,
  ): Promise<void> {
    for (const path of paths) {
      if (!isIndexable(path)) continue;
      const buffered = readText?.(path);
      if (buffered !== undefined) {
        this.byPath.set(path, parseDocument(path, buffered));
        this.recordAdocFields(path, buffered);
        this.clearParseError(path);
        continue;
      }
      if (!this.vault.fileExists(path)) {
        this.byPath.delete(path);
        this.adocFieldsByPath.delete(path);
        this.parseErrors.delete(path);
        continue;
      }
      try {
        const content = await this.vault.read(path);
        this.byPath.set(path, parseDocument(path, content));
        this.recordAdocFields(path, content);
        this.clearParseError(path);
      } catch (err) {
        console.warn(`[metadata] ensureFresh failed to read ${path}`, err);
        this.byPath.delete(path);
        this.recordParseError(path, err);
      }
    }
    this.rebuildNameMap();
    this.bump();
  }

  private dropPath(path: string, bump = true) {
    // path may be a folder: drop everything under it
    for (const key of [...this.byPath.keys()]) {
      if (key === path || key.startsWith(path + "/")) this.byPath.delete(key);
    }
    for (const key of [...this.adocFieldsByPath.keys()]) {
      if (key === path || key.startsWith(path + "/")) this.adocFieldsByPath.delete(key);
    }
    for (const key of [...this.parseErrors.keys()]) {
      if (key === path || key.startsWith(path + "/")) this.parseErrors.delete(key);
    }
    this.rebuildNameMap();
    if (bump) this.bump();
  }

  /* ---------- §9.2 parse-failure registry ---------- */

  /** Files that failed to read/parse during the last index pass, in registration
   *  order. A single failure never aborts the rest; the list is what the UI (file
   *  tree marker / diagnostic notice) surfaces. */
  getParseErrors(): ParseErrorEntry[] {
    return [...this.parseErrors.entries()].map(([path, message]) => ({ path, message }));
  }

  /** Current failure message for one path, if any; undefined once the file parses. */
  getParseError(path: string): string | undefined {
    return this.parseErrors.get(path);
  }

  private recordParseError(path: string, err: unknown): void {
    this.parseErrors.set(path, err instanceof Error ? err.message : String(err));
  }

  private clearParseError(path: string): void {
    this.parseErrors.delete(path);
  }

  private rebuildNameMap() {
    this.nameToPaths.clear();
    this.lowerPathToPath.clear();
    for (const path of this.byPath.keys()) this.lowerPathToPath.set(path.toLowerCase(), path);
    const add = (name: string, path: string) => {
      const key = name.toLowerCase();
      if (!key) return;
      let set = this.nameToPaths.get(key);
      if (!set) this.nameToPaths.set(key, (set = new Set()));
      set.add(path);
    };
    for (const meta of this.byPath.values()) {
      add(stripDocExtension(meta.path.split("/").pop() ?? meta.path), meta.path);
      // frontmatter aliases resolve like real names (Obsidian behaviour)
      for (const alias of meta.aliases) add(alias, meta.path);
    }
  }

  private bump() {
    this.revision.update((n) => n + 1);
    this.events.emit("metadata:updated", {});
  }

  /* ---------- queries ---------- */

  getMetadata(path: string): NoteMetadata | undefined {
    return this.byPath.get(path);
  }

  getAll(): NoteMetadata[] {
    return [...this.byPath.values()];
  }

  /**
   * Resolve a link subpath (the text after '#', WITHOUT the '#') inside a
   * note to a document span (R14, frozen contract).
   *  - `^id` → block reference: case-insensitive id match against the block
   *    index; span = the whole block (paragraph approximation, marker incl.).
   *  - anything else → heading: exact case-insensitive text match first, then
   *    a stripHeadingText second pass (Obsidian's stripHeading semantics —
   *    "# **Bold**" is referenced as "[[note#Bold]]"); span = from the
   *    heading line up to (exclusive) the next heading of the same or higher
   *    level, else end of file — Obsidian behaviour.
   * Unknown path / empty subpath / no match → null.
   */
  resolveSubpath(path: string, subpath: string): SubpathSpan | null {
    const meta = this.byPath.get(path);
    if (!meta) return null;
    const sub = subpath.trim();
    if (!sub) return null;
    if (sub.startsWith("^")) {
      const lower = sub.slice(1).toLowerCase();
      const hit = meta.blocks.find((b) => b.id.toLowerCase() === lower);
      return hit ? { kind: "block", from: hit.from, to: hit.to } : null;
    }
    const headings = meta.headings;
    const lower = sub.toLowerCase();
    let idx = headings.findIndex((h) => h.text.toLowerCase() === lower);
    if (idx === -1) {
      const stripped = stripHeadingText(sub);
      idx = headings.findIndex((h) => stripHeadingText(h.text) === stripped);
    }
    if (idx === -1) return null;
    const hit = headings[idx];
    let to = meta.contentLength;
    for (let i = idx + 1; i < headings.length; i++) {
      if (headings[i].level <= hit.level) {
        to = headings[i].from;
        break;
      }
    }
    return { kind: "heading", from: hit.from, to };
  }

  /**
   * Obsidian-style link resolution:
   *  - exact vault path (with or without a known document extension)
   *  - else basename match (case-insensitive); prefer file in same folder
   * Returns the resolved vault path or null (unresolved link).
   *
   * ADKM: an explicit suffix is honoured before extension-less fallbacks, so
   * `xref:a/Note.adoc[]` never lands on a same-named `a/Note.md`. Extension-less
   * probes prefer the referrer's own format, then `.adoc` → `.rst` / `.djot` →
   * `.md` → `.txt` (`resolveExtensionOrder`), never defaulting to `.md`.
   */
  resolveLink(target: string, fromPath: string): string | null {
    const raw = target.trim();
    const clean = stripDocExtension(raw);
    if (!clean) return null;
    const explicitExt = clean !== raw;
    const hasDir = clean.includes("/");
    const order = resolveExtensionOrder(fromPath);
    if (hasDir) {
      if (explicitExt) {
        // An explicit suffix is authoritative: never probe another extension
        // or basename-fuzz when the exact vault path is missing.
        return this.lowerPathToPath.get(raw.toLowerCase()) ?? null;
      }
      for (const ext of order) {
        const exact = this.lowerPathToPath.get((clean + ext).toLowerCase());
        if (exact) return exact;
      }
    }
    const byName = this.nameToPaths.get(clean.split("/").pop()!.toLowerCase());
    if (!byName || byName.size === 0) return null;
    // An explicit suffix disambiguates same-named files in different formats.
    // Without one, rank by the referrer's format first, then the AsciiDoc-first
    // order, with same-folder and lexicographic ties broken deterministically.
    const explicitSuffix = explicitExt ? raw.slice(raw.lastIndexOf(".")).toLowerCase() : "";
    let pool = [...byName];
    if (explicitSuffix) {
      pool = pool.filter((p) => p.toLowerCase().endsWith(explicitSuffix));
      if (pool.length === 0) return null;
    }
    if (pool.length === 1) return pool[0];
    const fromFolder = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
    const folderOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
    pool.sort((a, b) => {
      const rankDiff = formatPreferenceRank(a, fromPath) - formatPreferenceRank(b, fromPath);
      if (rankDiff !== 0) return rankDiff;
      const folderA = folderOf(a) === fromFolder ? 0 : 1;
      const folderB = folderOf(b) === fromFolder ? 0 : 1;
      if (folderA !== folderB) return folderA - folderB;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    return pool[0] ?? null;
  }

  /**
   * Normalize a markdown-link href to a vault-relative path STRING (R70) — does
   * NOT consult the index (returns the path even if no file exists there). Decodes
   * `%xx`, drops the `#anchor` / `?query`, resolves `./` `../` against fromPath's
   * folder and a leading `/` against the vault root. Returns null for external
   * schemes (`https:`/`mailto:`/…), protocol-relative `//`, pure anchors, empty,
   * or a `..` that escapes the vault root. Used by resolveMarkdownLink and by the
   * rewrite engine's path-form only-fix-broken check.
   */
  normalizeMdHref(href: string, fromPath: string): string | null {
    let h = href.trim();
    if (h === "" || h.startsWith("#") || h.startsWith("//")) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return null; // external scheme
    h = h.split("#")[0].split("?")[0];
    if (h === "") return null;
    try {
      h = decodeURIComponent(h);
    } catch {
      /* malformed %xx — keep raw */
    }
    // base folder depends ONLY on the prefix (consistent resolution, review R70):
    // `/x` = vault root; `./x` / `../x` = relative to the referrer's folder;
    // everything else = vault-root-relative (matches resolveLink's wikilink rule).
    // The `.`/`..` segment loop then always runs, so `sub/../x.md` and `sub/x.md`
    // resolve under the same base rather than diverging.
    let segs: string[];
    if (h.startsWith("/")) {
      segs = [];
      h = h.slice(1);
    } else if (h.startsWith("./") || h.startsWith("../")) {
      segs = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")).split("/") : [];
    } else {
      segs = [];
    }
    for (const seg of h.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (segs.length === 0) return null; // escaped the vault root
        segs.pop();
        continue;
      }
      segs.push(seg);
    }
    return segs.join("/");
  }

  /**
   * Resolve a markdown-link href to a vault path (R70). Mirrors resolveLink's
   * lenient md-or-attachment resolution but over a normalized markdown href.
   * Returns the resolved vault path or null. NEVER touches resolveLink's frozen
   * signature — markdown's relative/encoded/anchored forms live here.
   */
  resolveMarkdownLink(href: string, fromPath: string): string | null {
    const p = this.normalizeMdHref(href, fromPath);
    if (p === null) return null;
    // A POSITION-bearing href — root-absolute `/x` or explicit-relative `./`/`../`
    // — encodes an exact vault location, so it must resolve by EXACT path, never
    // basename-fuzz to a same-named note in another folder (review R71 major:
    // `/Z.md` from a subfolder was resolving to `subfolder/Z.md`). A bare
    // basename keeps resolveLink's shortest-path/basename behavior.
    const stripped = href.trim().split("#")[0].split("?")[0];
    if (stripped.startsWith("/") || stripped.startsWith("./") || stripped.startsWith("../")) {
      // An explicit document suffix is authoritative (as in resolveLink):
      // probe the exact path only, never strip it and try another extension.
      if (isIndexable(p)) {
        return this.lowerPathToPath.get(p.toLowerCase()) ?? this.resolveAttachment(p, fromPath);
      }
      for (const ext of resolveExtensionOrder(fromPath)) {
        const exact = this.lowerPathToPath.get((p + ext).toLowerCase());
        if (exact) return exact;
      }
      return this.resolveAttachment(p, fromPath);
    }
    return this.resolveLink(p, fromPath) ?? this.resolveAttachment(p, fromPath);
  }

  /**
   * Resolve a LinkRef to a vault path with the resolver matching its kind (R70):
   * markdown hrefs route through resolveMarkdownLink (decode / strip anchor /
   * relative), wikilinks through resolveLink. EVERY meta.links consumer
   * (backlinks / outgoing links / graph / compat resolvedLinks) must use this —
   * resolving a markdown href with the wikilink resolver drops anchored/encoded/
   * relative md links into the unresolved bucket (review R70: ghost graph nodes,
   * missing backlinks).
   */
  resolveByKind(link: LinkRef, fromPath: string): string | null {
    return link.kind === "markdown"
      ? this.resolveMarkdownLink(link.target, fromPath)
      : this.resolveLink(link.target, fromPath);
  }

  /**
   * Resolve a NON-markdown attachment target ("img.png" / "assets/img.png").
   * Mirrors resolveLink: a target containing "/" tries an exact relative-path
   * match first (case-insensitive); otherwise it matches by basename including
   * extension (multiple hits resolve to the lexicographically first path).
   * Lookup maps are built lazily from vault.getFiles() non-md files and are
   * invalidated whenever the vault tree changes ("vault:changed").
   */
  resolveAttachment(target: string, fromPath: string): string | null {
    void fromPath; // part of the frozen signature; current rules do not use it
    const clean = target.trim();
    if (!clean) return null;
    const maps = this.getAttachmentMaps();
    if (clean.includes("/")) {
      const exact = maps.lowerPathToPath.get(clean.toLowerCase());
      if (exact) return exact;
    }
    const candidates = maps.lowerBasenameToPaths.get(clean.split("/").pop()!.toLowerCase());
    if (!candidates || candidates.length === 0) return null;
    return candidates[0];
  }

  private getAttachmentMaps(): NonNullable<MetadataIndex["attachmentMaps"]> {
    if (this.attachmentMaps) return this.attachmentMaps;
    const lowerPathToPath = new Map<string, string>();
    const lowerBasenameToPaths = new Map<string, string[]>();
    for (const f of this.vault.getFiles()) {
      // ADKM: indexable documents resolve as notes, never as attachments
      if (isIndexable(f.path)) continue;
      lowerPathToPath.set(f.path.toLowerCase(), f.path);
      const key = f.name.toLowerCase();
      const list = lowerBasenameToPaths.get(key);
      if (list) list.push(f.path);
      else lowerBasenameToPaths.set(key, [f.path]);
    }
    // deterministic "first" pick for duplicate basenames
    for (const list of lowerBasenameToPaths.values()) list.sort();
    this.attachmentMaps = { lowerPathToPath, lowerBasenameToPaths };
    return this.attachmentMaps;
  }

  /** #473: target path → every incoming link that resolves to it (source path +
   *  the LinkRef occurrence). Built in a single pass over the index and cached
   *  per revision, so link-aware search (`backlink:` / `orphan:`) never scans
   *  the whole vault once per candidate file. Self-links are excluded. */
  getBacklinkMap(): Map<string, IncomingLinkRef[]> {
    const rev = this.revision.get();
    if (this.backlinkMapCache?.rev === rev) return this.backlinkMapCache.map;
    const map = new Map<string, IncomingLinkRef[]>();
    for (const meta of this.byPath.values()) {
      for (const link of meta.links) {
        const target = this.resolveByKind(link, meta.path);
        if (target === null || target === meta.path) continue;
        let list = map.get(target);
        if (!list) map.set(target, (list = []));
        list.push({ sourcePath: meta.path, link });
      }
    }
    // stable order mirroring getBacklinks' sort by source path (links within a
    // source keep document order)
    for (const list of map.values()) {
      list.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
    }
    this.backlinkMapCache = { rev, map };
    return map;
  }

  /** Backlinks: every file that links to `path`, with context snippets. */
  getBacklinks(path: string): BacklinkEntry[] {
    const incoming = this.getBacklinkMap().get(path);
    if (!incoming) return [];
    const out: BacklinkEntry[] = [];
    for (const { sourcePath, link } of incoming) {
      const last = out[out.length - 1];
      const context = { snippet: link.context ?? "", from: link.from };
      if (last && last.sourcePath === sourcePath) last.contexts.push(context);
      else out.push({ sourcePath, contexts: [context] });
    }
    return out;
  }

  /** Outgoing resolved + unresolved links for a file. */
  getOutgoingLinks(path: string): Array<{ link: LinkRef; resolvedPath: string | null }> {
    const meta = this.byPath.get(path);
    if (!meta) return [];
    return meta.links.map((link) => ({ link, resolvedPath: this.resolveByKind(link, path) }));
  }

  /** R65: footnote definitions for a file, in document order. */
  getFootnotes(path: string): FootnoteRef[] {
    return this.byPath.get(path)?.footnotes ?? [];
  }

  /** tag (no '#') -> paths that contain it */
  getTagMap(): Map<string, Set<string>> {
    const rev = this.revision.get();
    if (this.tagMapCache?.rev === rev) return this.tagMapCache.map;
    const map = new Map<string, Set<string>>();
    for (const meta of this.byPath.values()) {
      for (const t of meta.tags) {
        let set = map.get(t.tag);
        if (!set) map.set(t.tag, (set = new Set()));
        set.add(meta.path);
      }
    }
    this.tagMapCache = { rev, map };
    return map;
  }

  /**
   * R106 (㉟ 续): note path → its frontmatter `aliases` (only notes that have any).
   * Aliases already resolve as link targets (rebuildNameMap adds them to nameToPaths);
   * this powers the SUGGESTERS — `[[` autocomplete + QuickSwitcher surface aliases.
   * Lazily computed, cached per index revision (mirrors getTagMap).
   */
  getAliasMap(): Map<string, string[]> {
    const rev = this.revision.get();
    if (this.aliasMapCache?.rev === rev) return this.aliasMapCache.map;
    const map = new Map<string, string[]>();
    for (const meta of this.byPath.values()) {
      // copy: never hand out the index's internal array (a consumer that sorts/mutates it
      // would corrupt the index + this cache). Cheap — only rebuilt when the revision changes.
      if (meta.aliases.length > 0) map.set(meta.path, meta.aliases.slice());
    }
    this.aliasMapCache = { rev, map };
    return map;
  }

  /**
   * R101 (㊵ 续续续续): every non-md attachment referenced by a note → the set of
   * notes that reference it. Captures `[[img.png]]` / `![[img.png]]` (wikilink
   * embeds), `[txt](doc.pdf)` (markdown links) AND `![](img.png)` (markdown image
   * embeds — indexed since R243 so attachment orphan detection is complete).
   * Lazily computed, cached per index revision (mirrors getTagMap). Drives the
   * graph "Attachments" nodes — every value is a real vault path (a node id is
   * `attachment:<path>`; openNode strips the prefix to open the actual file).
   */
  getAttachmentMap(): Map<string, Set<string>> {
    const rev = this.revision.get();
    if (this.attachmentRefMapCache?.rev === rev) return this.attachmentRefMapCache.map;
    const map = new Map<string, Set<string>>();
    for (const meta of this.byPath.values()) {
      for (const link of meta.links) {
        // mirror getGraph's resolution so the attachment SET matches getGraph's skip
        // set exactly: a markdown link decodes/strips via resolveByKind (a non-note
        // result is the attachment path); a bare wikilink (resolveLink→null) needs the
        // explicit resolveAttachment. Using the raw target for both would miss
        // percent-encoded / relative markdown hrefs (or fuzz-match the wrong file).
        const resolvedRaw = this.resolveByKind(link, meta.path);
        const att =
          resolvedRaw !== null && !this.byPath.has(resolvedRaw)
            ? resolvedRaw
            : this.resolveAttachment(link.target, meta.path);
        if (!att) continue;
        let set = map.get(att);
        if (!set) map.set(att, (set = new Set()));
        set.add(meta.path);
      }
    }
    this.attachmentRefMapCache = { rev, map };
    return map;
  }

  /**
   * R244: given a set of note paths about to be deleted, return the attachment paths that
   * would become orphans — whose COMPLETE referrer set is non-empty and lies entirely
   * within `deletedNotePaths`. "Complete" = body links (getAttachmentMap) UNION frontmatter
   * `[[att]]` references. The frontmatter half is the R243 blind spot: parseNote blanks the
   * whole frontmatter before scanning, so meta.links omits `cover: "[[pic.png]]"`; trusting
   * getAttachmentMap alone would mis-flag an attachment still referenced by ANOTHER note's
   * frontmatter as an orphan and delete it = data loss (breaks底线①). Bare strings
   * (`image: pic.png`) are NOT references (faithful to Obsidian: property links need `[[]]`).
   * Drives delete-attachment handling (core/attachmentDeletion.ts). Not cached — delete is
   * infrequent and this layers a full frontmatter pass over the (cached) body map.
   */
  getOrphanedAttachments(deletedNotePaths: Set<string>): string[] {
    // Start from the cached body-reference map, then layer frontmatter `[[att]]` refs on top
    // so each attachment's referrer set is complete BEFORE judging orphanhood.
    const referrers = new Map<string, Set<string>>();
    for (const [att, set] of this.getAttachmentMap()) referrers.set(att, new Set(set));
    for (const meta of this.byPath.values()) {
      const fields = this.getPropertyFields(meta.path);
      if (!fields) continue;
      for (const value of Object.values(fields)) {
        const texts = typeof value === "string" ? [value] : value;
        for (const text of texts) {
          for (const m of text.matchAll(WIKILINK_RE)) {
            const target = m[1].trim();
            if (target === "") continue;
            const att = this.resolveAttachment(target, meta.path);
            // only count attachments — a frontmatter `[[SomeNote]]` resolves to a note (or
            // null) and must never be treated as a deletable attachment.
            if (att === null || this.byPath.has(att)) continue;
            let set = referrers.get(att);
            if (!set) referrers.set(att, (set = new Set()));
            set.add(meta.path);
          }
        }
      }
    }
    const orphans: string[] = [];
    for (const [att, set] of referrers) {
      // referenced by ≥1 deleted note AND by no surviving note → orphaned by the delete.
      let referencedByDeleted = false;
      let allDeleted = true;
      for (const r of set) {
        if (deletedNotePaths.has(r)) referencedByDeleted = true;
        else {
          allDeleted = false;
          break;
        }
      }
      if (referencedByDeleted && allDeleted) orphans.push(att);
    }
    return orphans;
  }

  /**
   * Issue #379: property fields for one indexed note — YAML frontmatter for
   * `.md` (and other formats), `:attr:` header fields for `.adoc` when the
   * `adocAttributeHeaderAsProperties` switch is ON. Returns undefined when off.
   */
  getPropertyFields(path: string): Record<string, string | string[]> | undefined {
    if (!this.byPath.has(path)) return undefined;
    if (isAsciiDocPath(path)) {
      return adocAttributeHeaderAsProperties.get()
        ? this.adocFieldsByPath.get(path)
        : undefined;
    }
    return this.byPath.get(path)?.frontmatter?.fields;
  }

  /**
   * R22: every frontmatter key used anywhere in the vault — authored casing,
   * case-insensitively deduplicated (first occurrence wins), sorted
   * lexicographically. Lazily computed and cached per index revision.
   */
  getPropertyKeys(): string[] {
    const rev = this.revision.get();
    const adocOn = adocAttributeHeaderAsProperties.get();
    if (this.propertyKeysCache?.rev === rev && this.propertyKeysCache.adocOn === adocOn) {
      return this.propertyKeysCache.keys;
    }
    const seen = new Map<string, string>(); // lowercased → first-seen casing
    for (const meta of this.byPath.values()) {
      const fields = this.getPropertyFields(meta.path);
      if (!fields) continue;
      for (const key of Object.keys(fields)) {
        const lower = key.toLowerCase();
        if (!seen.has(lower)) seen.set(lower, key);
      }
    }
    const keys = [...seen.values()].sort();
    this.propertyKeysCache = { rev, adocOn, keys };
    return keys;
  }

  /**
   * R30: every frontmatter key → number of files that use it. Authored casing
   * (first-seen wins, case-insensitively deduplicated like getPropertyKeys);
   * a file using the same key twice (impossible in a parsed map, but defensive)
   * counts once. Lazily computed and cached per index revision.
   */
  getPropertyKeyCounts(): Map<string, number> {
    const rev = this.revision.get();
    const adocOn = adocAttributeHeaderAsProperties.get();
    if (this.propertyKeyCountsCache?.rev === rev && this.propertyKeyCountsCache.adocOn === adocOn) {
      return this.propertyKeyCountsCache.counts;
    }
    const casing = new Map<string, string>(); // lowercased → first-seen casing
    const counts = new Map<string, number>(); // authored casing → file count
    for (const meta of this.byPath.values()) {
      const fields = this.getPropertyFields(meta.path);
      if (!fields) continue;
      const seenInFile = new Set<string>(); // lowercased keys counted in THIS file
      for (const key of Object.keys(fields)) {
        const lower = key.toLowerCase();
        if (seenInFile.has(lower)) continue;
        seenInFile.add(lower);
        let authored = casing.get(lower);
        if (authored === undefined) {
          authored = key;
          casing.set(lower, authored);
        }
        counts.set(authored, (counts.get(authored) ?? 0) + 1);
      }
    }
    this.propertyKeyCountsCache = { rev, adocOn, counts };
    return counts;
  }

  /**
   * R30: distinct frontmatter VALUES used for `key` anywhere in the vault, for
   * value-suggestion datalists. Key matched case-insensitively; values rendered
   * as authored strings, value-level case-sensitively deduplicated (Obsidian
   *口径), sorted lexicographically. Not cached (per-key, small call surface).
   */
  getPropertyValues(key: string): string[] {
    const lower = key.toLowerCase();
    const seen = new Set<string>();
    for (const meta of this.byPath.values()) {
      const fields = this.getPropertyFields(meta.path);
      if (!fields) continue;
      for (const k of Object.keys(fields)) {
        if (k.toLowerCase() !== lower) continue;
        const v = fields[k];
        if (Array.isArray(v)) {
          for (const item of v) if (item !== "") seen.add(item);
        } else if (v !== "") {
          seen.add(v);
        }
      }
    }
    return [...seen].sort();
  }

  /**
   * #387: resolved `include::` assembly edges (from → to), cached per index
   * revision. Uses the strict AsciiDoc include resolver (file-relative / root)
   * rather than the wiki link resolver so unresolved includes produce no edge.
   */
  getIncludeEdges(): IncludeEdge[] {
    const rev = this.revision.get();
    if (this.includeEdgeCache?.rev === rev) return this.includeEdgeCache.edges;
    const notes = [...this.byPath.values()].map((meta) => ({
      path: meta.path,
      links: meta.links,
    }));
    const edges = includeEdges(notes, buildDocIndex(notes.map((n) => n.path)));
    this.includeEdgeCache = { rev, edges };
    return edges;
  }

  /** Global graph including unresolved (phantom) nodes. */
  getGraph(): GraphData {
    const t0 = performance.now();
    const nodes = new Map<string, GraphNode>();
    const edges: GraphEdge[] = [];
    const edgeSeen = new Set<string>();

    // #324 P3: carry the vault file modification time onto each note node so the
    // graph can color/filter by recency. Built from the cached indexable file
    // listing; nodes whose time is absent/0 fall back to the "unknown" bucket
    // in the feature layer (never silently dropped).
    const mtimeByPath = new Map<string, number>();
    for (const f of this.vault.getIndexableFiles()) {
      if (typeof f.mtime === "number" && f.mtime > 0) mtimeByPath.set(f.path, f.mtime);
    }

    for (const path of this.byPath.keys()) {
      const label = stripDocExtension(path.split("/").pop() ?? path);
      const mtime = mtimeByPath.get(path);
      nodes.set(path, mtime === undefined
        ? { id: path, label, resolved: true, degree: 0 }
        : { id: path, label, resolved: true, degree: 0, mtime });
    }
    for (const meta of this.byPath.values()) {
      for (const link of meta.links) {
        // graph nodes are notes only (byPath). resolveByKind yields a note path, an
        // ATTACHMENT path (markdown→resolveAttachment fallback), or null.
        const resolvedRaw = this.resolveByKind(link, meta.path);
        const resolved = resolvedRaw !== null && nodes.has(resolvedRaw) ? resolvedRaw : null;
        // R101: an attachment reference is NOT an unresolved *note* — skip it so it doesn't
        // masquerade as a ghost note (matching Obsidian, where attachments are a separate
        // class shown only via the graph "Attachments" toggle, which adds them as their own
        // yellow nodes through buildAttachmentGraph). Markdown attachment links surface as a
        // non-note resolvedRaw; bare-wikilink attachments (resolveLink→null) need the
        // explicit resolveAttachment probe. Genuine missing notes still ghost below.
        if (
          resolved === null &&
          (resolvedRaw !== null || this.resolveAttachment(link.target, meta.path) !== null)
        ) {
          continue;
        }
        // R101 parallel (#322): a link to an EXISTING vault directory (e.g.
        // `link:10%20Standard/`) names a folder, not a missing note — do not mint
        // an `unresolved:` ghost node and red broken spoke for it.
        if (resolved === null) {
          const folderPath = this.normalizeMdHref(link.target, meta.path);
          if (
            folderPath !== null &&
            typeof this.vault.folderExists === "function" &&
            this.vault.folderExists(folderPath)
          ) {
            continue;
          }
        }
        const targetId = resolved ?? `unresolved:${link.target.toLowerCase()}`;
        if (!resolved && !nodes.has(targetId)) {
          nodes.set(targetId, { id: targetId, label: link.target, resolved: false, degree: 0 });
        }
        const key = `${meta.path}\u0000${targetId}`;
        if (edgeSeen.has(key) || meta.path === targetId) continue;
        edgeSeen.add(key);
        // T-070 (D-19 B): edges to a ghost (missing / unresolved) target carry
        // kind "broken"; resolved-to-resolved edges keep the plain shape. This
        // is the only extra edge member this round.
        const edge: GraphEdge = { source: meta.path, target: targetId };
        if (resolved === null) edge.kind = "broken";
        edges.push(edge);
      }
    }
    for (const e of edges) {
      nodes.get(e.source)!.degree++;
      nodes.get(e.target)!.degree++;
    }
    perfMark("graphBuildMs", performance.now() - t0);
    return { nodes: [...nodes.values()], edges };
  }
}

/** Stash a perf number on window.__geodePerf (dev/bench inspection only). */
function perfMark(key: string, value: number): void {
  const g = globalThis as unknown as { __geodePerf?: Record<string, number> };
  g.__geodePerf = { ...g.__geodePerf, [key]: Math.round(value * 100) / 100 };
}

/** 1-based source line of a char offset (T-070). Recorded at parse time so the
 *  report never has to reverse-search the target string (which misaligns on
 *  repeated lines). Pure. */
export function lineOfOffset(content: string, offset: number): number {
  let line = 1;
  const end = Math.max(0, Math.min(offset, content.length));
  for (let i = 0; i < end; i += 1) {
    if (content[i] === "\n") line += 1;
  }
  return line;
}

function makeSnippet(content: string, from: number, to: number, radius = 60): string {
  const start = Math.max(0, content.lastIndexOf("\n", from) + 1);
  let end = content.indexOf("\n", to);
  if (end === -1) end = content.length;
  let line = content.slice(start, end).trim();
  if (line.length > radius * 2) {
    const center = from - start;
    const s = Math.max(0, center - radius);
    line = (s > 0 ? "…" : "") + line.slice(s, Math.min(line.length, center + radius)) + "…";
  }
  return line;
}
