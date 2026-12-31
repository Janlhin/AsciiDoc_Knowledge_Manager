/**
 * Optional reStructuredText (`.rst`) support — deterministic minimal subset,
 * zero new dependencies (issue #266).
 *
 * ONE scanner produces both the unified `NoteMetadata` for the index and the
 * HTML for the reading view / export, so the two ends cannot drift. RST syntax
 * is never handed to markdown-it or Asciidoctor.js. Everything emitted goes
 * through the shared DOMPurify gate at the common render exit.
 *
 * Supported subset: section titles (underline / overline adornments), strong /
 * emphasis / inline literal / roles, RST directives (including `code-block`,
 * `code`, `sourcecode` and `include`), inline & named hyperlink targets,
 * footnotes (`.. [id]` + `[id]_`), explicit anchors (`.. _id:`), and `::`
 * literal blocks.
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

const ADORNMENTS = new Set(["=", "-", "~", "^", '"', "'", "`", ":", ".", "_", "*", "+", "#"]);
const CODE_DIRECTIVE = /^\.\.\s+(code-block|code|sourcecode|literalinclude)::\s*(.*)$/;
const DIRECTIVE = /^\.\.\s+([A-Za-z][A-Za-z0-9_-]*)::\s*(.*)$/;
const NAMED_TARGET = /^\.\.\s+_([^:]+):\s*(.*)$/;
const ANON_TARGET = /^\.\.\s+__:\s*(.*)$/;
const FOOTNOTE_DEF = /^\.\.\s+\[([^\s\]]+)\]\s*(.*)$/;
const INCLUDE_DIRECTIVE = /^\.\.\s+include::\s*(\S+)/;

/** Inline RST constructs, longest / most specific first. */
const RST_INLINE_RE =
  /``([^`]+)``|`([^`<>]+?)\s*<([^>]+)>`__?|`([^`]+)`:([A-Za-z0-9_+-]+)|`([^`]+?)`__?|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\s\[\]]+)\]_/g;

export type RstResolveLink = (target: string) => string | null;

interface RstScan {
  meta: NoteMetadata;
  html: string;
}

interface DirectiveInfo {
  index: number;
  name: string;
  arg: string;
  body: SourceLine[];
  closingIndex: number;
  code: boolean;
}

function isAdornment(line: string, titleLen: number): string | null {
  const trimmed = line.trim();
  if (trimmed.length < 2 || trimmed.length < titleLen) return null;
  const ch = trimmed[0];
  if (!ADORNMENTS.has(ch)) return null;
  for (let i = 1; i < trimmed.length; i += 1) {
    if (trimmed[i] !== ch) return null;
  }
  return ch;
}

function isBlockLine(line: string): boolean {
  return (
    CODE_DIRECTIVE.test(line) ||
    DIRECTIVE.test(line) ||
    NAMED_TARGET.test(line) ||
    ANON_TARGET.test(line) ||
    FOOTNOTE_DEF.test(line)
  );
}

/** Indentation of a line (tabs count as 4 spaces). */
function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

/** Collect directive bodies (indented lines following a `.. name::` line). */
function collectDirectives(
  lines: readonly SourceLine[],
  consumed: Set<number>,
): Map<number, DirectiveInfo> {
  const byIndex = new Map<number, DirectiveInfo>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const code = CODE_DIRECTIVE.exec(line.text);
    const generic = code ? null : DIRECTIVE.exec(line.text);
    const match = code ?? generic;
    if (!match) continue;
    const baseIndent = indentOf(line.text);
    const body: SourceLine[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j];
      if (next.text.trim() === "") {
        body.push(next);
        consumed.add(j);
        j += 1;
        continue;
      }
      if (indentOf(next.text) <= baseIndent) break;
      body.push(next);
      consumed.add(j);
      j += 1;
    }
    // trailing blank lines belong to the previous block, not this directive
    while (body.length > 0 && body[body.length - 1].text.trim() === "") {
      const popped = body.pop()!;
      consumed.delete(popped.line - 1);
      j -= 1;
    }
    consumed.add(i);
    byIndex.set(i, {
      index: i,
      name: match[1],
      arg: match[2].trim(),
      body,
      closingIndex: j - 1,
      code: code !== null,
    });
    i = j - 1;
  }
  return byIndex;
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

function scanRst(
  path: string,
  content: string,
  resolveLink?: RstResolveLink,
): RstScan {
  const lines = splitSourceLines(content);
  const links: LinkRef[] = [];
  const headings: HeadingRef[] = [];
  const tags: TagRef[] = [];
  const anchors: AnchorRef[] = [];
  const footnotes: FootnoteRef[] = [];
  const footnoteRefs: FootnoteRefMark[] = [];
  const fn = new FootnoteCollector();
  const namedTargets = new Map<string, string>();
  const adornmentLevels = new Map<string, number>();
  const consumed = new Set<number>();
  const out: string[] = [];

  const levelOf = (ch: string): number => {
    let level = adornmentLevels.get(ch);
    if (level === undefined) {
      level = Math.min(6, adornmentLevels.size + 1);
      adornmentLevels.set(ch, level);
    }
    return level;
  };

  // Pass 1: named targets, footnote definitions, directives.
  for (let i = 0; i < lines.length; i += 1) {
    const { text, start, line } = lines[i];
    const target = NAMED_TARGET.exec(text);
    if (target) {
      const name = target[1].trim();
      const dest = target[2].trim();
      namedTargets.set(name.toLowerCase(), dest);
      if (!dest) {
        anchors.push({
          id: name,
          from: start + target[0].indexOf(name),
          line,
          kind: "explicit",
          exact: true,
        });
      }
      continue;
    }
    const anon = ANON_TARGET.exec(text);
    if (anon && anon[1].trim()) {
      // anonymous target has no id — nothing to index as an anchor
      continue;
    }
    const fdef = FOOTNOTE_DEF.exec(text);
    if (fdef) {
      const body: string[] = [fdef[2]];
      let j = i + 1;
      while (j < lines.length && lines[j].text.trim() !== "" && indentOf(lines[j].text) >= 3) {
        body.push(lines[j].text.trim());
        consumed.add(j);
        j += 1;
      }
      const def = footnoteDefFromLine(fdef[1], body.join(" "), start, start + text.length);
      footnotes.push(def);
      fn.define(def.id, def.content);
      consumed.add(i);
      i = j - 1;
    }
  }
  const directives = collectDirectives(lines, consumed);

  /** Inline scan on raw text; escapes plain segments and returns rendered HTML. */
  const renderInline = (
    raw: string,
    baseOffset: number,
    lineNo: number,
    collectMeta: boolean,
  ): string => {
    let html = "";
    let last = 0;
    RST_INLINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RST_INLINE_RE.exec(raw)) !== null) {
      html += escapeHtml(raw.slice(last, m.index));
      const from = baseOffset + m.index;
      const to = from + m[0].length;
      if (m[1] !== undefined) {
        // ``literal``
        html += `<code>${escapeHtml(m[1])}</code>`;
      } else if (m[2] !== undefined && m[3] !== undefined) {
        // `text <target>`_
        const dest = m[3].trim();
        html += renderLinkHtml(dest, m[2], resolveLink);
        if (collectMeta) pushLink(links, content, dest, m[2].trim(), from, to, lineNo);
      } else if (m[4] !== undefined && m[5] !== undefined) {
        // `text`:role
        const role = m[5];
        const inner = escapeHtml(m[4]);
        html +=
          role === "code" || role === "literal"
            ? `<code>${inner}</code>`
            : `<span class="rst-role rst-role-${escapeHtml(role)}">${inner}</span>`;
      } else if (m[6] !== undefined) {
        // `name`_ — resolve against named targets
        const dest = namedTargets.get(m[6].trim().toLowerCase());
        if (dest === undefined) {
          html += escapeHtml(m[0]);
        } else {
          html += renderLinkHtml(dest, m[6], resolveLink);
          if (collectMeta) pushLink(links, content, dest, m[6].trim(), from, to, lineNo);
        }
      } else if (m[7] !== undefined) {
        html += `<strong>${escapeHtml(m[7])}</strong>`;
      } else if (m[8] !== undefined) {
        html += `<em>${escapeHtml(m[8])}</em>`;
      } else if (m[9] !== undefined) {
        html += fn.ref(m[9], m[0]);
        if (collectMeta) footnoteRefs.push(footnoteRefMark(m[9], from, to));
      }
      last = m.index + m[0].length;
    }
    html += escapeHtml(raw.slice(last));
    return html;
  };

  const renderDirectiveBody = (dir: DirectiveInfo): string => {
    if (dir.code) {
      const lang = dir.arg.split(/\s+/)[0] ?? "";
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      const code = dir.body.map((l) => l.text).join("\n").replace(/^\n+|\n+$/g, "");
      return `<pre><code${cls}>${escapeHtml(code)}</code></pre>`;
    }
    const para = dir.body.map((l) => l.text.trim()).filter(Boolean).join("\n");
    const title = dir.arg || dir.name.replace(/[-_]/g, " ");
    return `<div class="rst-directive rst-directive-${escapeHtml(dir.name)}"><p class="rst-directive-title">${escapeHtml(title)}</p>${para ? `<p>${renderInline(para, dir.body[0]?.start ?? 0, dir.body[0]?.line ?? 1, true)}</p>` : ""}</div>`;
  };

  /** Flush a paragraph; if it ends with `::`, consume the following indented
   *  literal block and return the next unread line index. */
  const flushParagraph = (buf: SourceLine[], nextIndex: number): number => {
    if (buf.length === 0) return nextIndex;
    const text = buf.map((l) => l.text.trimEnd()).join("\n").trimEnd();
    const literal = /::\s*$/.test(text);
    const body = literal ? text.replace(/::\s*$/, "") : text;
    if (body.trim()) {
      out.push(`<p data-line="${buf[0].line - 1}">${renderInline(body, buf[0].start, buf[0].line, true)}</p>`);
    }
    buf.length = 0;
    if (!literal) return nextIndex;
    let j = nextIndex;
    const code: string[] = [];
    while (j < lines.length) {
      if (lines[j].text.trim() === "") {
        j += 1;
        continue;
      }
      if (indentOf(lines[j].text) === 0) break;
      code.push(lines[j].text.trimEnd());
      j += 1;
    }
    if (code.length > 0) {
      out.push(`<pre><code>${escapeHtml(code.join("\n").trimEnd())}</code></pre>`);
    }
    return j;
  };

  let jumpTo = -1;
  const flushAt = (nextIndex: number): void => {
    const after = flushParagraph(paragraph, nextIndex);
    if (after > nextIndex) jumpTo = after - 1;
  };
  const takeJump = (minimum: number): void => {
    if (jumpTo >= minimum) {
      i = jumpTo;
      jumpTo = -1;
    }
  };

  const paragraph: SourceLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (jumpTo > i) {
      i = jumpTo;
      jumpTo = -1;
      continue;
    }
    const { text, start, line } = lines[i];
    if (consumed.has(i)) {
      if (directives.has(i)) {
        flushAt(i + 1);
        const dir = directives.get(i)!;
        out.push(renderDirectiveBody(dir));
        const inc = INCLUDE_DIRECTIVE.exec(text);
        if (inc) {
          pushLink(links, content, inc[1], undefined, start, start + text.length, line);
        }
        i = dir.closingIndex + 1;
        takeJump(i);
      } else {
        i += 1;
      }
      continue;
    }
    if (text.trim() === "") {
      flushAt(i + 1);
      i += 1;
      continue;
    }
    if (NAMED_TARGET.test(text) || ANON_TARGET.test(text) || FOOTNOTE_DEF.test(text)) {
      flushAt(i + 1);
      i += 1;
      continue;
    }

    // Section heading: overline + title + underline, or title + underline.
    const chOver = isAdornment(text, 0);
    if (chOver && i + 2 < lines.length) {
      const titleLine = lines[i + 1];
      const chUnder = isAdornment(lines[i + 2].text, titleLine.text.trim().length);
      if (chUnder === chOver && titleLine.text.trim() && !isBlockLine(titleLine.text)) {
        flushAt(i + 1);
        const level = levelOf(chOver);
        const title = titleLine.text.trim();
        headings.push({ level, text: title, from: titleLine.start });
        out.push(`<h${level} data-line="${i + 1}">${renderInline(title, titleLine.start, titleLine.line, true)}</h${level}>`);
        i += 3;
        takeJump(i);
        continue;
      }
    }
    const isAdornmentLine = chOver !== null;
    const under = !isAdornmentLine && i + 1 < lines.length
      ? isAdornment(lines[i + 1].text, text.trim().length)
      : null;
    if (under && !isBlockLine(text)) {
      flushAt(i + 1);
      const level = levelOf(under);
      const title = text.trim();
      headings.push({ level, text: title, from: start });
      out.push(`<h${level} data-line="${i}">${renderInline(title, start, line, true)}</h${level}>`);
      i += 2;
      takeJump(i);
      continue;
    }
    // RST comment (`.. plain text` that is not a directive / target / footnote)
    if (text.startsWith(".. ") && !DIRECTIVE.test(text)) {
      flushAt(i + 1);
      i += 1;
      continue;
    }
    paragraph.push(lines[i]);
    i += 1;
  }
  flushParagraph(paragraph, lines.length);

  const tail = fn.tail((body) => renderInline(body, 0, 1, false));
  if (tail) out.push(tail);
  const html = sanitizeHtml(out.join("\n"));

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
    html,
  };
}

/** Index-time RST metadata parse (no link resolver needed). */
export function parseRst(path: string, content: string): NoteMetadata {
  return scanRst(path, content).meta;
}

/** Reading-view / export HTML render from the same RST scanner. */
export function renderRstToHtml(source: string, resolveLink?: RstResolveLink): string {
  return scanRst("", source, resolveLink).html;
}
