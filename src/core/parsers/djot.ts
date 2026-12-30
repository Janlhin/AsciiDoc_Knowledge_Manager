/**
 * Optional Djot (`.djot`) support — deterministic minimal subset, zero new
 * dependencies (issue #266).
 *
 * ONE scanner produces both the unified `NoteMetadata` for the index and the
 * HTML for the reading view / export, so the two ends cannot drift. Djot syntax
 * is never handed to markdown-it or Asciidoctor.js. Everything emitted goes
 * through the shared DOMPurify gate at the common render exit.
 *
 * Supported subset: `= ...` headings, `:key=value` / `{#id}` / `{.class}`
 * attributes, `*strong*` / `_em_` / `` `code` ``, `[text](url)` /
 * `[text][ref]` / `![alt](url)` links, fenced code blocks, block quotes,
 * lists, and `[^id]` / `[^id]:` footnotes.
 */
import type {
  AnchorRef,
  FootnoteRef,
  FootnoteRefMark,
  HeadingRef,
  LinkRef,
  NoteMetadata,
  TagRef,
} from "../types";
import { sanitizeHtml } from "../htmlSanitize";
import {
  FootnoteCollector,
  escapeHtml,
  footnoteDefFromLine,
  footnoteRefMark,
  isExternalHref,
  isFragmentHref,
  makeSnippet,
  renderLinkHtml,
  splitSourceLines,
  type SourceLine,
} from "./formatCommon";

const HEADING_RE = /^(={1,6})\s+(.+)$/;
const ATTR_LINE_RE = /^:([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(.*)$/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const FOOTNOTE_DEF_RE = /^\[\^([^\s[\]]+)\]:\s*(.*)$/;
const REF_DEF_RE = /^\[([^\]]+)\]:\s*(\S+)/;
const BLOCK_ATTR_RE = /^\{([#.][^}]*)\}\s*$/;
const TRAILING_ATTR_RE = /\s*\{([#.][^}]*)\}\s*$/;

/** Inline Djot constructs, most specific first. */
const DJOT_INLINE_RE =
  /!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]*)\]\[([^\]]*)\]|\[\^([^\s[\]]+)\]|`([^`]+)`|\*([^*]+)\*|_([^_]+)_|<(https?:\/\/[^>]+)>/g;

export type DjotResolveLink = (target: string) => string | null;

interface DjotAttrs {
  id?: string;
  class?: string;
  lang?: string;
}

interface DjotScan {
  meta: NoteMetadata;
  html: string;
}

function parseAttrs(spec: string): DjotAttrs {
  const attrs: DjotAttrs = {};
  for (const token of spec.split(/\s+/)) {
    if (!token) continue;
    if (token.startsWith("#")) {
      const id = token.slice(1);
      if (/^[A-Za-z0-9_.:-]+$/.test(id)) attrs.id = id;
    } else if (token.startsWith(".")) {
      const cls = token.slice(1);
      if (/^[A-Za-z0-9_:-]+$/.test(cls)) {
        attrs.class = attrs.class ? `${attrs.class} ${cls}` : cls;
      }
    }
  }
  return attrs;
}

function attrString(attrs: DjotAttrs): string {
  let out = "";
  if (attrs.id) out += ` id="${escapeHtml(attrs.id)}"`;
  if (attrs.class) out += ` class="${escapeHtml(attrs.class)}"`;
  return out;
}

function isFenceClose(line: string, char: string, len: number): boolean {
  const m = /^(`{3,}|~{3,})[ \t]*$/.exec(line);
  return m !== null && m[1][0] === char && m[1].length >= len;
}

function pushLink(
  links: LinkRef[],
  content: string,
  target: string,
  alias: string | undefined,
  from: number,
  to: number,
  line: number,
): void {
  if (isExternalHref(target) || isFragmentHref(target) || !target.trim()) return;
  const hash = target.indexOf("#");
  links.push({
    target,
    alias,
    subpath: hash >= 0 ? target.slice(hash + 1) : undefined,
    from,
    to,
    context: makeSnippet(content, from, to),
    kind: "markdown",
    sourceLine: line,
  });
}

function scanDjot(
  path: string,
  content: string,
  resolveLink?: DjotResolveLink,
): DjotScan {
  const lines = splitSourceLines(content);
  const links: LinkRef[] = [];
  const headings: HeadingRef[] = [];
  const tags: TagRef[] = [];
  const anchors: AnchorRef[] = [];
  const footnotes: FootnoteRef[] = [];
  const footnoteRefs: FootnoteRefMark[] = [];
  const fn = new FootnoteCollector();
  const refDefs = new Map<string, string>();
  const consumed = new Set<number>();
  const fences = new Map<number, { close: number; char: string; len: number; info: string }>();
  const out: string[] = [];

  const recordAnchor = (id: string | undefined, from: number, line: number, kind: AnchorRef["kind"]): void => {
    if (!id) return;
    anchors.push({ id, from, line, kind, exact: true });
  };

  // Pass 1: link reference definitions, footnote definitions, code fences.
  for (let i = 0; i < lines.length; i += 1) {
    const { text, start } = lines[i];
    const fdef = FOOTNOTE_DEF_RE.exec(text);
    if (fdef) {
      const body: string[] = [fdef[2]];
      let j = i + 1;
      while (j < lines.length && lines[j].text.trim() !== "" && /^\s{2,}/.test(lines[j].text)) {
        body.push(lines[j].text.trim());
        consumed.add(j);
        j += 1;
      }
      const def = footnoteDefFromLine(fdef[1], body.join(" "), start, start + text.length);
      footnotes.push(def);
      fn.define(def.id, def.content);
      consumed.add(i);
      i = j - 1;
      continue;
    }
    const ref = REF_DEF_RE.exec(text);
    if (ref) {
      refDefs.set(ref[1].toLowerCase(), ref[2]);
      consumed.add(i);
      continue;
    }
    const fence = FENCE_OPEN_RE.exec(text);
    if (fence) {
      const char = fence[1][0];
      const len = fence[1].length;
      consumed.add(i);
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        consumed.add(j);
        if (isFenceClose(lines[j].text, char, len)) break;
      }
      fences.set(i, { close: j, char, len, info: fence[2].trim() });
      i = j;
    }
  }

  /** Inline scan on raw text; escapes plain segments and returns rendered HTML. */
  const renderInline = (
    raw: string,
    baseOffset: number,
    lineNo: number,
    collectMeta: boolean,
  ): string => {
    let html = "";
    let last = 0;
    DJOT_INLINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DJOT_INLINE_RE.exec(raw)) !== null) {
      html += escapeHtml(raw.slice(last, m.index));
      const from = baseOffset + m.index;
      const to = from + m[0].length;
      if (m[1] !== undefined && m[2] !== undefined) {
        // ![alt](url) — the leading `!` sits at the end of the plain segment
        if (html.endsWith("!")) html = html.slice(0, -1);
        html += `<img src="${escapeHtml(m[2])}" alt="${escapeHtml(m[1])}">`;
        if (collectMeta) pushLink(links, content, m[2], m[1], from + 1, to, lineNo);
      } else if (m[3] !== undefined && m[4] !== undefined) {
        // [text](url)
        html += renderLinkHtml(m[4], m[3], resolveLink);
        if (collectMeta) pushLink(links, content, m[4], m[3], from, to, lineNo);
      } else if (m[5] !== undefined && m[6] !== undefined) {
        // [text][ref]
        const dest = refDefs.get(m[6].toLowerCase());
        if (dest === undefined) {
          html += escapeHtml(m[0]);
        } else {
          html += renderLinkHtml(dest, m[5], resolveLink);
          if (collectMeta) pushLink(links, content, dest, m[5], from, to, lineNo);
        }
      } else if (m[7] !== undefined) {
        // [^id]
        html += fn.ref(m[7], m[0]);
        if (collectMeta) footnoteRefs.push(footnoteRefMark(m[7], from, to));
      } else if (m[8] !== undefined) {
        html += `<code>${escapeHtml(m[8])}</code>`;
      } else if (m[9] !== undefined) {
        html += `<strong>${escapeHtml(m[9])}</strong>`;
      } else if (m[10] !== undefined) {
        html += `<em>${escapeHtml(m[10])}</em>`;
      } else if (m[11] !== undefined) {
        html += renderLinkHtml(m[11], m[11], resolveLink);
      }
      last = m.index + m[0].length;
    }
    html += escapeHtml(raw.slice(last));
    return html;
  };

  const splitTrailingAttrs = (text: string): { text: string; attrs: DjotAttrs } => {
    const m = TRAILING_ATTR_RE.exec(text);
    if (!m) return { text, attrs: {} };
    return { text: text.slice(0, m.index).trimEnd(), attrs: parseAttrs(m[1]) };
  };

  let pendingAttrs: DjotAttrs = {};
  let i = 0;
  while (i < lines.length) {
    const { text, start, line } = lines[i];
    const fenceBlock = fences.get(i);
    if (fenceBlock) {
      const tail = splitTrailingAttrs(fenceBlock.info);
      const attrs = { ...pendingAttrs, ...tail.attrs };
      const lang = attrs.lang ?? (tail.text ? tail.text.split(/\s+/)[0] : "");
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      const code: string[] = [];
      for (let j = i + 1; j < fenceBlock.close; j += 1) code.push(lines[j].text);
      out.push(`<pre${attrString(attrs)}><code${cls}>${escapeHtml(code.join("\n").trimEnd())}</code></pre>`);
      if (attrs.id) recordAnchor(attrs.id, start, line, "block");
      pendingAttrs = {};
      i = fenceBlock.close + 1;
      continue;
    }
    if (consumed.has(i)) {
      i += 1;
      continue;
    }
    if (text.trim() === "") {
      pendingAttrs = {};
      i += 1;
      continue;
    }
    // `:key=value` block attributes apply to the next block
    const attr = ATTR_LINE_RE.exec(text);
    if (attr) {
      const key = attr[1].toLowerCase();
      const value = attr[2].trim().replace(/^["']|["']$/g, "");
      if (key === "id" && /^[A-Za-z0-9_.:-]+$/.test(value)) pendingAttrs.id = value;
      else if (key === "class") pendingAttrs.class = pendingAttrs.class ? `${pendingAttrs.class} ${value}` : value;
      else if (key === "lang") pendingAttrs.lang = value;
      i += 1;
      continue;
    }
    const standalone = BLOCK_ATTR_RE.exec(text.trim());
    if (standalone) {
      const parsed = parseAttrs(standalone[1]);
      pendingAttrs = { ...pendingAttrs, ...parsed };
      recordAnchor(parsed.id, start, line, "block");
      i += 1;
      continue;
    }

    // Heading `= Title` .. `====== Title`
    const heading = HEADING_RE.exec(text);
    if (heading) {
      const tail = splitTrailingAttrs(heading[2]);
      const attrs = { ...pendingAttrs, ...tail.attrs };
      const level = heading[1].length;
      const title = tail.text.trim();
      headings.push({ level, text: title, from: start });
      recordAnchor(attrs.id, start, line, "block");
      out.push(`<h${level}${attrString(attrs)} data-line="${line - 1}">${renderInline(title, start, line, true)}</h${level}>`);
      pendingAttrs = {};
      i += 1;
      continue;
    }

    // Blockquote `> ...`
    if (/^>\s?/.test(text)) {
      const quote: string[] = [];
      const first = lines[i];
      while (i < lines.length && /^>\s?/.test(lines[i].text) && !consumed.has(i)) {
        quote.push(lines[i].text.replace(/^>\s?/, ""));
        i += 1;
      }
      const body = quote.join("\n").trim();
      out.push(`<blockquote${attrString(pendingAttrs)} data-line="${first.line - 1}"><p>${renderInline(body, first.start, first.line, true)}</p></blockquote>`);
      recordAnchor(pendingAttrs.id, first.start, first.line, "block");
      pendingAttrs = {};
      continue;
    }

    // Bullet / ordered list
    const bullet = /^([-*+])\s+(.+)$/.exec(text);
    const ordered = /^(\d+)\.\s+(.+)$/.exec(text);
    if (bullet || ordered) {
      const isOrdered = ordered !== null;
      const tag = isOrdered ? "ol" : "ul";
      const first = lines[i];
      const items: string[] = [];
      const itemRe = isOrdered ? /^\d+\.\s+(.+)$/ : /^[-*+]\s+(.+)$/;
      while (i < lines.length) {
        const m = itemRe.exec(lines[i].text);
        if (!m || consumed.has(i)) break;
        items.push(`<li>${renderInline(m[1].trim(), lines[i].start, lines[i].line, true)}</li>`);
        i += 1;
      }
      out.push(`<${tag}${attrString(pendingAttrs)} data-line="${first.line - 1}">${items.join("")}</${tag}>`);
      recordAnchor(pendingAttrs.id, first.start, first.line, "block");
      pendingAttrs = {};
      continue;
    }

    // Paragraph — join consecutive plain lines until a blank or another block
    const para: SourceLine[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (
        consumed.has(i) ||
        cur.text.trim() === "" ||
        ATTR_LINE_RE.test(cur.text) ||
        BLOCK_ATTR_RE.test(cur.text.trim()) ||
        FENCE_OPEN_RE.test(cur.text) ||
        HEADING_RE.test(cur.text) ||
        /^>\s?/.test(cur.text) ||
        /^([-*+])\s+/.test(cur.text) ||
        /^\d+\.\s+/.test(cur.text)
      ) {
        break;
      }
      para.push(cur);
      i += 1;
    }
    if (para.length === 0) {
      i += 1;
      continue;
    }
    const tail = splitTrailingAttrs(para[para.length - 1].text);
    para[para.length - 1] = { ...para[para.length - 1], text: tail.text };
    const attrs = { ...pendingAttrs, ...tail.attrs };
    const body = para.map((l) => l.text.trim()).join("\n").trim();
    out.push(`<p${attrString(attrs)} data-line="${para[0].line - 1}">${renderInline(body, para[0].start, para[0].line, true)}</p>`);
    recordAnchor(attrs.id, para[0].start, para[0].line, "block");
    pendingAttrs = {};
  }

  const tail = fn.tail((body) => renderInline(body, 0, 1, false));
  if (tail) out.push(tail);
  return {
    meta: {
      path,
      links,
      tags,
      headings,
      blocks: [],
      footnotes,
      footnoteRefs,
      aliases: [],
      contentLength: content.length,
      anchors,
    },
    html: sanitizeHtml(out.join("\n")),
  };
}

/** Index-time Djot metadata parse (no link resolver needed). */
export function parseDjot(path: string, content: string): NoteMetadata {
  return scanDjot(path, content).meta;
}

/** Reading-view / export HTML render from the same Djot scanner. */
export function renderDjotToHtml(source: string, resolveLink?: DjotResolveLink): string {
  return scanDjot("", source, resolveLink).html;
}
