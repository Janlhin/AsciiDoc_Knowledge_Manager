/**
 * ADKM: AsciiDoc 解析器 —— 产出与 Markdown 一致的 NoteMetadata
 *
 * 设计边界（见 ADR-0001）：
 *  - 索引阶段不依赖 Asciidoctor.js（它是 Node 依赖，且体积大），改用受控文本扫描
 *  - 块级结构（章节层级）用行首标记判定，行内引用在块内容上扫描
 *  - 属性替换必须求值，否则 xref:{attr} 无法解析
 *  - 渲染阶段再按需懒加载 Asciidoctor.js
 *
 * A4 语义模型 v2（Tier 1 正则层，见审读文档 §A4）：
 *  - 收集显式锚点 `[[id]]` / 块属性行 `[#id]` / `anchor:id[]`，带行号；
 *  - 记录正文属性行与 `:attr!:` unset（可选字段，缺省为空数组，向后兼容）；
 *  - 条件栈扫描 `ifdef/ifndef/ifeval/endif`，状态 `active/inactive/unknown`，
 *    不静态求值表达式；判不了就 `unknown`；
 *  - `include::` 保留宏属性（tag/tags/lines/leveloffset 等），不整段丢弃；
 *  - Tier 2（按需跑 AST 取 getCatalog().getRefs()、exact 校正）只在
 *    worker/类型层预留通道，本切片不落地。
 *
 * 与渲染路径的已知偏差：跨文件属性不猜；被 include 文件里定义的属性 Tier 1 看不到；
 * ifeval 表达式一律 `unknown`；索引结果不得声称等同渲染结果。
 */
import type {
  AnchorRef,
  AttributeUse,
  ConditionState,
  HeadingRef,
  LinkRef,
  NoteMetadata,
  TagRef,
} from "../types";

const XREF = /xref:([^\[\s]+)\[([^\]]*)\]/g;
const LINK_MACRO = /(?<!x)link:([^\[\s]+)\[([^\]]*)\]/g;
const SHORT_XREF = /<<([^<>\n]+)>>/g;
const INCLUDE = /^include::([^\[]*)\[(.*)\]\s*$/;
const ATTR_LINE = /^:([A-Za-z0-9_-]+):\s*(.*)$/;
const ATTR_UNSET = /^:([A-Za-z0-9_-]+)!\s*:$/;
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

/** Standalone anchor `[[id]]` (explicit). */
const ANCHOR_STANDALONE = /\[\[([A-Za-z0-9_:-]+)\]\]/g;
/** Block id on an attribute line: `[#id]`, `[#id, role=x]`. */
const BLOCK_ID_LINE = /^\[#([A-Za-z0-9_:-]+)(?:[,\s\]].*)?$/;
/** Inline anchor macro `anchor:id[]`. */
const ANCHOR_MACRO = /anchor:([A-Za-z0-9_:-]+)\[\]/g;
/** `ifdef::name[]` / `ifndef::name[]` — expression is the bare attribute name. */
const COND_ATTR = /^(ifdef|ifndef)::([^\[]*)\[\]?$/;
/** `ifeval::[expr]` — the comparison expression lives inside square brackets. */
const COND_EVAL = /^ifeval::\[(.*)\]$/;
const COND_END = /^endif::\[\]?/;
/** `{attribute}` placeholder in body text. */
const ATTR_REF = /\{([A-Za-z0-9_-]+)\}/g;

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

/** Resolve a condition directive's scan-time state. */
function resolveConditionState(
  kind: ConditionState["kind"],
  expression: string,
  attrs: Record<string, string>,
): ConditionState["state"] {
  // ifeval expressions are comparison expressions; Tier 1 never evaluates them.
  if (kind === "ifeval") return "unknown";
  const key = expression.trim().toLowerCase();
  const defined = Object.prototype.hasOwnProperty.call(attrs, key);
  if (kind === "ifdef") return defined ? "active" : "unknown";
  return defined ? "inactive" : "unknown";
}

/** Parse an `include::path[attrs]` line, keeping the macro attributes. */
function parseIncludeMacro(line: string): { path: string; attrs: Record<string, string> } | null {
  const m = INCLUDE.exec(line);
  if (!m) return null;
  const path = m[1].trim();
  const attrs: Record<string, string> = {};
  for (const part of m[2].split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    let v = part.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k) attrs[k] = v;
  }
  return { path, attrs };
}

interface ConditionFrame {
  kind: ConditionState["kind"];
  state: ConditionState["state"];
}

export function parseAsciiDoc(path: string, content: string): NoteMetadata {
  const lines = splitLines(content);
  const attrs = collectAttributes(lines);
  /** Declared attribute trace: seeded from the header, updated by body lines. */
  const declared: Record<string, string> = { ...attrs };

  const links: LinkRef[] = [];
  const headings: HeadingRef[] = [];
  const tags: TagRef[] = [];
  const anchors: AnchorRef[] = [];
  const conditions: ConditionState[] = [];
  const attributeUses: AttributeUse[] = [];
  const unsetAttributes: string[] = [];

  let inBlock = false;
  let blockChar = "";
  const conditionStack: ConditionFrame[] = [];

  const inActiveScope = (): boolean => conditionStack.every((f) => f.state === "active");

  let inCompound = false;
  let compoundDelim = "";

  // Per-line flags for the setext second pass: `skip` = inside a verbatim fence,
  // block comment or delimiter line; `atx` = already an ATX heading; `attr` = an
  // attribute line. None of those can be the text half of an underline heading.
  // Every `continue` branch below must push exactly one flag to keep indices aligned.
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
    // ---------- 条件指令（先于注释跳过处理） ----------
    const endMatch = COND_END.exec(line);
    if (endMatch) {
      conditionStack.pop();
      lineFlags.push({ skip: true, atx: false, attr: false });
      continue;
    }
    const condAttr = COND_ATTR.exec(line);
    const condEval = COND_EVAL.exec(line);
    if (condAttr) {
      const kind = condAttr[1] as ConditionState["kind"];
      const expression = condAttr[2].trim();
      const state = resolveConditionState(kind, expression, declared);
      conditions.push({ kind, expression, state, from: lineStart, line: sourceLine });
      conditionStack.push({ kind, state });
      lineFlags.push({ skip: true, atx: false, attr: false });
      continue;
    }
    if (condEval) {
      const expression = condEval[1].trim();
      // Tier 1 never evaluates comparison expressions: always `unknown`.
      const state: ConditionState["state"] = "unknown";
      conditions.push({ kind: "ifeval", expression, state, from: lineStart, line: sourceLine });
      conditionStack.push({ kind: "ifeval", state });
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
      let searchFrom = lineStart + attr[0].length - value.length;
      for (const raw of value.split(",")) {
        const tag = raw.trim();
        if (tag) tags.push({ tag, from: searchFrom + raw.indexOf(tag) });
        searchFrom += raw.length + 1;
      }
    } else if (attr) {
      // 正文属性行（除 tags 外）：按行序更新生效属性表，供后续行的替换、条件求值与属性引用使用。
      declared[attr[1].toLowerCase()] = attr[2].trim();
    }

    // ---------- unset 属性行 ----------
    const unset = ATTR_UNSET.exec(line);
    if (unset) {
      const key = unset[1].toLowerCase();
      delete declared[key];
      if (!unsetAttributes.includes(key)) unsetAttributes.push(key);
    }

    // ---------- xref:target[text] ----------
    for (const m of line.matchAll(XREF)) {
      const from = lineStart + m.index!;
      const target = substitute(m[1], declared);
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
      const target = substitute(m[1], declared);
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
      const target = substitute(targetPart, declared);
      // 纯锚点（无路径分隔符、无已知扩展名）是文档内引用，不建跨文档边
      const isCrossDoc = /[\/\\]/.test(target) || /\.(adoc|md|html?)$/i.test(target.split("#")[0]);
      if (!isCrossDoc) continue;
      const from = lineStart + m.index!;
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

    // ---------- include::path[attrs] ----------
    const inc = parseIncludeMacro(line);
    if (inc) {
      const target = substitute(inc.path, declared);
      links.push({
        target,
        from: lineStart,
        to: lineStart + line.length,
        context: makeSnippet(content, lineStart, lineStart + line.length),
        kind: "markdown",
        syntax: "include",
        sourceLine,
        macroAttrs: inc.attrs,
      });
    }

    // ---------- 显式锚点 ----------
    const conditional = !inActiveScope();
    for (const m of line.matchAll(ANCHOR_STANDALONE)) {
      anchors.push({
        id: m[1],
        from: lineStart + m.index!,
        line: sourceLine,
        kind: "explicit",
        exact: false,
        ...(conditional ? { conditional: true } : {}),
      });
    }
    const blockId = BLOCK_ID_LINE.exec(line);
    if (blockId) {
      anchors.push({
        id: blockId[1],
        from: lineStart,
        line: sourceLine,
        kind: "block",
        exact: false,
        ...(conditional ? { conditional: true } : {}),
      });
    }
    for (const m of line.matchAll(ANCHOR_MACRO)) {
      anchors.push({
        id: m[1],
        from: lineStart + m.index!,
        line: sourceLine,
        kind: "block",
        exact: false,
        ...(conditional ? { conditional: true } : {}),
      });
    }

    // ---------- 花括号属性引用留痕 ----------
    for (const m of line.matchAll(ATTR_REF)) {
      const name = m[1];
      const value = declared[name.toLowerCase()];
      attributeUses.push({
        name,
        ...(value === undefined ? {} : { value }),
        from: lineStart + m.index!,
        line: sourceLine,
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
    anchors,
    conditions,
    adocAttributes: declared,
    attributeUses,
    unsetAttributes,
  };
}

/**
 * Canonical AsciiDoc path predicate (single source of truth, issue #683):
 * every caller — indexing, review write-back, ref-check, preview routing —
 * shares this one definition so a rule change (extension set, case folding)
 * only touches this spot.
 */
export function isAsciiDocPath(path: string): boolean {
  return path.toLowerCase().endsWith(".adoc");
}
