/**
 * Shared deterministic helpers for the optional RST / Djot parsers and
 * renderers (issue #266, zero new dependencies).
 *
 * Both formats share the same `NoteMetadata` shape and the same HTML
 * sanitization exit as Markdown/AsciiDoc, but their grammars are NEVER
 * interpreted by markdown-it or Asciidoctor.js.
 */
import type { FootnoteRef, FootnoteRefMark } from "../types";

export interface SourceLine {
  /** line text with the CR of a CRLF pair removed */
  text: string;
  /** exact character offset of the line start in the source */
  start: number;
  /** 1-based source line */
  line: number;
}

/** Split preserving exact source offsets for both LF and CRLF. */
export function splitSourceLines(content: string): SourceLine[] {
  const out: SourceLine[] = [];
  let start = 0;
  let line = 1;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) !== 10) continue;
    const end = i > start && content.charCodeAt(i - 1) === 13 ? i - 1 : i;
    out.push({ text: content.slice(start, end), start, line });
    start = i + 1;
    line += 1;
  }
  out.push({ text: content.slice(start), start, line });
  return out;
}

/** Escape all characters that could introduce markup in generated HTML. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** External URL scheme or protocol-relative URL — never a vault link. */
export function isExternalHref(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//");
}

/** A pure anchor/# fragment (no vault path component). */
export function isFragmentHref(href: string): boolean {
  return href.startsWith("#");
}

export function makeSnippet(content: string, from: number, to: number): string {
  const start = Math.max(0, content.lastIndexOf("\n", from - 1) + 1);
  let end = content.indexOf("\n", to);
  if (end === -1) end = content.length;
  let line = content.slice(start, end).trim();
  if (line.length > 160) line = `${line.slice(0, 157)}…`;
  return line;
}

/** Render a safe anchor for RST / Djot links. Raw HTML is always escaped before
 *  this point; the shared DOMPurify gate runs once on the finished fragment. */
export function renderLinkHtml(
  href: string,
  display: string,
  resolveLink?: (target: string) => string | null,
): string {
  const label = escapeHtml(display);
  const url = escapeHtml(href);
  if (isExternalHref(href)) {
    return `<a href="${url}" target="_blank" rel="noopener" class="external-link">${label}</a>`;
  }
  if (resolveLink) {
    const resolved = resolveLink(href);
    if (resolved !== null) {
      return `<a class="internal-link" data-target="${escapeHtml(resolved)}" href="#">${label}</a>`;
    }
    return `<a class="internal-link is-unresolved" data-target="${url}" href="#">${label}</a>`;
  }
  return `<a href="${url}">${label}</a>`;
}

/** Per-render footnote id prefix (same PIPE-06 invariant as markdown.ts's
 *  `footnoteRenderSeq`): two separately rendered notes embedded in one host
 *  document must never share a footnote DOM id. */
let footnoteRenderSeq = 0;

/** Footnote definitions + first-reference-order numbering, shared by both renderers. */
export class FootnoteCollector {
  readonly defs = new Map<string, string>();
  readonly order = new Map<string, number>();
  readonly list: string[] = [];
  private readonly seq: number;
  private readonly refCounts = new Map<number, number>();

  constructor() {
    this.seq = footnoteRenderSeq++;
  }

  define(id: string, body: string): void {
    if (!this.defs.has(id)) this.defs.set(id, body);
  }

  /** Render an inline reference marker; undefined ids stay literal. */
  ref(id: string, raw: string): string {
    const body = this.defs.get(id);
    if (body === undefined) return raw;
    let n = this.order.get(id);
    if (n === undefined) {
      this.list.push(body);
      n = this.list.length;
      this.order.set(id, n);
    }
    const count = (this.refCounts.get(n) ?? 0) + 1;
    this.refCounts.set(n, count);
    // All references to the same footnote share the stable footer target
    // `#fn-${seq}-${n}`; only the first keeps the backref target id.
    const fnrefId = count === 1 ? `fnref-${this.seq}-${n}` : `fnref-${this.seq}-${n}-${count}`;
    return `<sup class="footnote-ref"><a id="${fnrefId}" href="#fn-${this.seq}-${n}" class="footnote-link" data-footnote="${n}">[${n}]</a></sup>`;
  }

  /** The footer section (only referenced definitions render), or "" when empty. */
  tail(inlineRenderer: (body: string) => string): string {
    if (this.list.length === 0) return "";
    const parts = [`<hr class="footnotes-sep"><section class="footnotes"><ol class="footnotes-list">`];
    for (let i = 0; i < this.list.length; i += 1) {
      const n = i + 1;
      parts.push(`<li id="fn-${this.seq}-${n}" class="footnote-item">${inlineRenderer(this.list[i])} <a href="#fnref-${this.seq}-${n}" class="footnote-backref">↩</a></li>`);
    }
    parts.push(`</ol></section>`);
    return parts.join("");
  }
}

/** Extract footnote definition metadata from a `[^id]: body` line. */
export function footnoteDefFromLine(
  id: string,
  body: string,
  from: number,
  to: number,
  continuation: string[] = [],
): FootnoteRef {
  return {
    id,
    content: [body, ...continuation].join(" ").trim(),
    from,
    to,
  };
}

/** Inline footnote reference marker. */
export function footnoteRefMark(id: string, from: number, to: number): FootnoteRefMark {
  return { id, from, to };
}
