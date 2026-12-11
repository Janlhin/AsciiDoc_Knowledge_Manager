/**
 * ADKM: AsciiDoc 解析器 —— 产出与 Markdown 一致的 NoteMetadata
 *
 * 设计边界（见 ADR-0001）：
 *  - 索引阶段不依赖 Asciidoctor.js（它是 Node 依赖，且体积大），改用受控文本扫描
 *  - 块级结构（章节层级）用行首标记判定，行内引用在块内容上扫描
 *  - 属性替换必须求值，否则 xref:{attr} 无法解析
 *  - 渲染阶段再按需懒加载 Asciidoctor.js
 *
 * 与渲染路径的已知偏差（计划 P3）：条件包含 `ifdef`、变量默认值、跨文件属性
 * 一律按文本原样处理。索引结果不得声称等同渲染结果。
 */
import type { HeadingRef, LinkRef, NoteMetadata, TagRef } from "../types";

const XREF = /xref:([^\[\s]+)\[([^\]]*)\]/g;
const LINK_MACRO = /(?<!x)link:([^\[\s]+)\[([^\]]*)\]/g;
const SHORT_XREF = /<<([^<>\n]+)>>/g;
const INCLUDE = /^include::([^\[]+)\[/;
const ATTR_LINE = /^:([A-Za-z0-9_-]+):\s*(.*)$/;
const HEADING = /^(={1,6})\s+(.+)$/;
/**
 * 只有「逐字块」内部的文本不参与链接扫描。
 *
 * 这里曾经把 `====`（示例块）、`****`（侧栏）、`____`（引用）、`--`（开放块）
 * 也一并屏蔽，结果 `[WARNING]\n====\n…\n====` 里的 xref 被静默丢弃。
 * 那四种块的内部仍是正常 AsciiDoc，必须照常扫描；但块内一行以 `=` 开头
 * 的文本不是标题，标题识别要在这些块内部静默。
 */
const VERBATIM_FENCE = /^(\/{4}|-{4,}|\.{4,}|\+{4,}|\${4})$/;

/** Compound block delimiters: example `====`, sidebar `****`, quote `____`, open `--`. */
const COMPOUND_FENCES: ReadonlyArray<{ delim: string; re: RegExp }> = [
  { delim: "====", re: /^====\s*$/ },
  { delim: "****", re: /^\*{4}\s*$/ },
  { delim: "____", re: /^_{4}\s*$/ },
  { delim: "--", re: /^--\s*$/ },
];

/** Setext underline: a plain text line followed by a `===` (H1) or `---` (H2) rule. */
const SETEXT_EQUALS = /^={3,}\s*$/;
const SETEXT_DASH = /^-{3,}\s*$/;
/** The same run-lengths used by real fences, so a fence line is never an underline. */
const EXAMPLE_FENCE = /^====\s*$/;
const LISTING_FENCE = /^-{4,}\s*$/;

interface SourceLine {
  /** line text with the CR of a CRLF pair removed */
  text: string;
  /** exact character offset of the line start in the source */
  start: number;
}

/**
 * ADKM: split preserving exact offsets.
 *
 * `content.split("\n")` cannot be used: every line then keeps a trailing `\r`
 * on CRLF files, which breaks the `$`-anchored block delimiter match (a
 * `----\r` line would no longer be recognised as a block fence) and would let
 * listing-block content leak into the link scan. Offsets come from the real
 * index rather than `length + 1`, so LF and CRLF both stay exact.
 */
function splitLines(content: string): SourceLine[] {
  const out: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) !== 10) continue;
    const end = i > start && content.charCodeAt(i - 1) === 13 ? i - 1 : i;
    out.push({ text: content.slice(start, end), start });
    start = i + 1;
  }
  out.push({ text: content.slice(start), start });
  return out;
}

/** 文档头属性：只取正文之前的连续属性行 */
function collectAttributes(lines: SourceLine[]): Record<string, string> {
  const attrs: Record<string, string> = {};
  let seenTitle = false;
  for (const { text: line } of lines) {
    if (!seenTitle && HEADING.test(line)) {
      seenTitle = true;
      continue;
    }
    const m = ATTR_LINE.exec(line);
    if (m) {
      attrs[m[1].toLowerCase()] = m[2].trim();
      continue;
    }
    if (line.trim() === "" || line.startsWith("//")) continue;
    // 首个非标题、非属性、非空行即正文起点，文档头结束
    break;
  }
  return attrs;
}

/** 属性替换：{name} → value，递归求值并带深度上限 */
function substitute(input: string, attrs: Record<string, string>): string {
  let cur = input;
  let prev = "";
  let guard = 0;
  while (cur !== prev && guard < 10) {
    prev = cur;
    cur = cur.replace(/\{([A-Za-z0-9_-]+)\}/g, (m, k: string) => attrs[k.toLowerCase()] ?? m);
    guard++;
  }
  return cur;
}

function makeSnippet(content: string, from: number, to: number): string {
  const lineStart = content.lastIndexOf("\n", from) + 1;
  let lineEnd = content.indexOf("\n", to);
  if (lineEnd === -1) lineEnd = content.length;
  const text = content.slice(lineStart, lineEnd).trim();
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

export function parseAsciiDoc(path: string, content: string): NoteMetadata {
  const lines = splitLines(content);
  const attrs = collectAttributes(lines);

  const links: LinkRef[] = [];
  const headings: HeadingRef[] = [];
  const tags: TagRef[] = [];

  let inBlock = false;
  let blockChar = "";
  let inCompound = false;
  let compoundDelim = "";

  // Per-line flags for the setext second pass: `skip` = inside a verbatim fence,
  // block comment or delimiter line; `atx` = already an ATX heading; `attr` = an
  // attribute line. None of those can be the text half of an underline heading.
  const lineFlags: Array<{ skip: boolean; atx: boolean; attr: boolean }> = [];

  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const { text: line, start: lineStart } = lines[lineNo];
    const sourceLine = lineNo + 1;
    const delim = VERBATIM_FENCE.exec(line);
    if (delim) {
      const ch = delim[1];
      if (!inBlock) {
        inBlock = true;
        blockChar = ch;
      } else if (blockChar === ch) {
        inBlock = false;
        blockChar = "";
      }
      lineFlags.push({ skip: true, atx: false, attr: false });
      continue;
    }
    if (inBlock) {
      lineFlags.push({ skip: true, atx: false, attr: false });
      continue;
    }

    // Compound block opener / closer. Bodies keep link scanning; headings inside
    // are suppressed (see VERBATIM_FENCE note above).
    if (inCompound) {
      if (line.replace(/\s+$/, "") === compoundDelim) {
        inCompound = false;
        compoundDelim = "";
        lineFlags.push({ skip: true, atx: false, attr: false });
        continue;
      }
    } else {
      const opener = COMPOUND_FENCES.find((f) => f.re.test(line));
      if (opener) {
        inCompound = true;
        compoundDelim = opener.delim;
        lineFlags.push({ skip: true, atx: false, attr: false });
        continue;
      }
    }

    if (line.startsWith("//")) {
      lineFlags.push({ skip: true, atx: false, attr: false });
      continue;
    }

    // ---------- 标题 ----------
    const h = HEADING.exec(line);
    const isAtxHeading = h !== null && !inCompound;
    if (isAtxHeading) {
      // adoc 的 `=` 对应 markdown 的 `#`，层级直接取等号个数
      headings.push({ level: h![1].length, text: h![2].trim(), from: lineStart });
    }

    const attr = ATTR_LINE.exec(line);
    lineFlags.push({ skip: false, atx: isAtxHeading, attr: attr !== null });

    // ---------- 标签 ----------
    if (attr && attr[1].toLowerCase() === "tags") {
      const value = attr[2];
      let searchFrom = lineStart + attr[0].indexOf(value);
      for (const raw of value.split(",")) {
        const tag = raw.trim();
        if (!tag) continue;
        tags.push({ tag, from: searchFrom });
        searchFrom += raw.length + 1;
      }
    }

    // ---------- xref:target[text] ----------
    for (const m of line.matchAll(XREF)) {
      const from = lineStart + m.index!;
      const target = substitute(m[1], attrs);
      links.push({
        target,
        alias: m[2] || undefined,
        from,
        to: from + m[0].length,
        context: makeSnippet(content, from, from + m[0].length),
        kind: "markdown",
        syntax: "xref",
        sourceLine,
      });
    }

    // ---------- link:target[text] ----------
    for (const m of line.matchAll(LINK_MACRO)) {
      if (/^https?:/i.test(m[1])) continue;
      const from = lineStart + m.index!;
      const target = substitute(m[1], attrs);
      links.push({
        target,
        alias: m[2] || undefined,
        from,
        to: from + m[0].length,
        context: makeSnippet(content, from, from + m[0].length),
        kind: "markdown",
        syntax: "link-macro",
        sourceLine,
      });
    }

    // ---------- <<target,text>> ----------
    for (const m of line.matchAll(SHORT_XREF)) {
      const inner = m[1];
      const comma = inner.indexOf(",");
      const targetPart = (comma >= 0 ? inner.slice(0, comma) : inner).trim();
      const reftext = comma >= 0 ? inner.slice(comma + 1).trim() : "";
      // 纯锚点（无路径分隔符、无已知扩展名）是文档内引用，不建跨文档边
      const isCrossDoc = /[\/\\]/.test(targetPart) || /\.(adoc|md|html?)$/i.test(targetPart.split("#")[0]);
      if (!isCrossDoc) continue;
      const from = lineStart + m.index!;
      const target = substitute(targetPart, attrs);
      links.push({
        target,
        alias: reftext || undefined,
        from,
        to: from + m[0].length,
        context: makeSnippet(content, from, from + m[0].length),
        kind: "markdown",
        syntax: "xref-short",
        sourceLine,
      });
    }

    // ---------- include::path[] ----------
    const inc = INCLUDE.exec(line);
    if (inc) {
      const target = substitute(inc[1], attrs);
      links.push({
        target,
        from: lineStart,
        to: lineStart + line.length,
        context: makeSnippet(content, lineStart, lineStart + line.length),
        kind: "markdown",
        syntax: "include",
        sourceLine,
      });
    }
  }

  // Setext underline headings: a plain text line whose next line is a `===` (H1)
  // or `---` (H2) rule. The heading's span starts on the text line; the rule line
  // itself is never a fence or a compound delimiter (those were flagged `skip`).
  for (let i = 0; i < lines.length - 1; i += 1) {
    const cur = lines[i];
    const next = lines[i + 1];
    const flag = lineFlags[i];
    if (!flag || flag.skip || flag.atx || flag.attr) continue;
    if (cur.text.trim() === "") continue;
    const nextFlag = lineFlags[i + 1];
    if (nextFlag?.skip) continue;
    let level = 0;
    if (SETEXT_EQUALS.test(next.text) && !EXAMPLE_FENCE.test(next.text)) level = 1;
    else if (SETEXT_DASH.test(next.text) && !LISTING_FENCE.test(next.text)) level = 2;
    if (level === 0) continue;
    if (headings.some((h) => h.from === cur.start)) continue;
    headings.push({ level, text: cur.text.trim(), from: cur.start });
  }

  return {
    path,
    links,
    tags,
    headings,
    blocks: [],
    footnotes: [],
    footnoteRefs: [],
    aliases: [],
    contentLength: content.length,
  };
}

/** ADKM: 该路径是否参与索引 */
export function isAsciiDoc(path: string): boolean {
  return path.toLowerCase().endsWith(".adoc");
}
