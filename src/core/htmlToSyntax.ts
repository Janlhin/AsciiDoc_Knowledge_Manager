/**
 * Issue #394 — convert clipboard HTML into the target note format's syntax.
 *
 * The HTML is ALWAYS passed through the shared `sanitizeHtml` policy first
 * (same allowlist as preview rendering: no scripts, event handlers, style/link/
 * iframe tags, SVG or dangerous URL schemes). Only the resulting inert DOM is
 * walked; `<img>` never emits a URL (no external resource embedding), and
 * `<a href>` emits link syntax only when `normalizeAttributeUrl` accepts the
 * scheme. Conversion is deliberately lossy — unknown tags degrade to their
 * text content. If the sanitized HTML has no syntax to preserve (plain text
 * wrapped in `<p>`), the function returns `null` so CM's default plain-text
 * paste stays untouched.
 */
import { normalizeAttributeUrl, sanitizeHtml } from "./htmlSanitize";
import type { DocFormat } from "./parsers/indexable";

type SyntaxFormat = "adoc" | "md";

interface Context {
  format: SyntaxFormat;
}

const SKIP_TAGS = new Set([
  "script", "style", "iframe", "object", "embed", "form", "button", "select",
  "textarea", "input", "meta", "base", "link", "svg", "math", "animate",
  "animateMotion", "animateTransform", "set", "noscript", "template",
]);

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const CONTAINER_TAGS = new Set([
  "div", "section", "article", "main", "header", "footer", "nav", "aside",
  "figure", "figcaption", "address", "details", "summary", "fieldset",
  "legend", "dl", "dt", "dd", "p", "li",
]);
const BLOCK_TAGS = new Set([
  ...HEADING_TAGS, ...CONTAINER_TAGS, "ul", "ol", "pre", "blockquote",
  "table", "hr",
]);
const PRE_CHILD_TAGS = new Set(["pre", "code", "kbd", "samp", "tt"]);

function normalizeWhitespace(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/[\t\r\n ]+/g, " ");
}

function renderInlineChildren(node: Node, ctx: Context, preserveSpace = false): string {
  let out = "";
  for (const child of Array.from(node.childNodes)) {
    out += renderInline(child, ctx, preserveSpace);
  }
  return out;
}

function renderInline(node: Node, ctx: Context, preserveSpace = false): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const raw = node.textContent ?? "";
    return preserveSpace ? raw : normalizeWhitespace(raw);
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) return "";
  if (tag === "br") return "\n";

  // Inline emphasis / monospace
  if (tag === "strong" || tag === "b") {
    const inner = renderInlineChildren(el, ctx, preserveSpace).trim();
    return inner ? (ctx.format === "adoc" ? `*${inner}*` : `**${inner}**`) : "";
  }
  if (tag === "em" || tag === "i") {
    const inner = renderInlineChildren(el, ctx, preserveSpace).trim();
    return inner ? (ctx.format === "adoc" ? `_${inner}_` : `*${inner}*`) : "";
  }
  if (tag === "s" || tag === "del" || tag === "strike") {
    const inner = renderInlineChildren(el, ctx, preserveSpace).trim();
    return inner ? (ctx.format === "adoc" ? `[.line-through]#${inner}#` : `~~${inner}~~`) : "";
  }
  if (PRE_CHILD_TAGS.has(tag)) {
    const inner = renderInlineChildren(el, ctx, true);
    return inner ? `\`${inner}\`` : "";
  }
  if (tag === "a") {
    const label = renderInlineChildren(el, ctx, preserveSpace).trim();
    const href = el.getAttribute("href") ?? "";
    const url = normalizeAttributeUrl(href, "href");
    if (!url || url === "#" || !label) return label;
    if (ctx.format === "adoc") {
      const safeUrl = url.replace(/([\[\]])/g, "\\$1");
      const safeLabel = label.replace(/\]/g, "\\]");
      return `${safeUrl}[${safeLabel}]`;
    }
    return `[${label}](${url.replace(/\)/g, "\\)")})`;
  }
  if (tag === "img") {
    // Never emit an external image resource; preserve only the alt text.
    return normalizeWhitespace(el.getAttribute("alt") ?? "");
  }
  // Block elements appearing inside an inline context are rare (malformed
  // markup); degrade them to their text rather than dropping content.
  if (BLOCK_TAGS.has(tag)) return renderBlock(el, ctx);
  return renderInlineChildren(el, ctx, preserveSpace);
}

function renderList(el: HTMLElement, ctx: Context, depth: number): string {
  const ordered = el.tagName.toLowerCase() === "ol";
  const indent = ctx.format === "md" ? "  ".repeat(depth - 1) : "";
  const nestedIndent = indent + (ctx.format === "md" ? "  " : "");
  const lines: string[] = [];
  const items = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === "li");
  for (const [index, li] of items.entries()) {
    const inline: string[] = [];
    const nestedLists: string[] = [];
    const nestedBlocks: string[] = [];
    for (const child of Array.from(li.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = (child as HTMLElement).tagName.toLowerCase();
        if (tag === "ul" || tag === "ol") {
          // Nested lists carry their own indentation via their markers/indent.
          nestedLists.push(renderList(child as HTMLElement, ctx, depth + 1));
          continue;
        }
        if (BLOCK_TAGS.has(tag)) {
          const block = renderBlock(child as HTMLElement, ctx);
          if (block) nestedBlocks.push(block.split("\n").map((l) => (l ? nestedIndent + l : "")).join("\n"));
          continue;
        }
      }
      inline.push(renderInline(child, ctx));
    }
    const marker =
      ctx.format === "adoc"
        ? ordered
          ? ".".repeat(depth)
          : "*".repeat(depth)
        : ordered
          ? `${index + 1}.`
          : "-";
    const text = normalizeWhitespace(inline.join("")).trim();
    lines.push(indent + marker + (text ? " " + text : ""));
    for (const block of nestedBlocks) {
      for (const line of block.split("\n")) lines.push(line);
    }
    for (const list of nestedLists) {
      for (const line of list.split("\n")) lines.push(line);
    }
  }
  return lines.join("\n").trimEnd();
}

function cellText(el: Element): string {
  return renderInlineChildren(el, { format: "md" })
    .replace(/\r?\n/g, " ")
    .trim()
    .replace(/\|/g, "\\|");
}

function rowCells(row: Element): HTMLElement[] {
  return Array.from(row.children).filter(
    (c): c is HTMLElement =>
      c.tagName.toLowerCase() === "td" || c.tagName.toLowerCase() === "th",
  );
}

function renderTable(el: HTMLElement, ctx: Context): string {
  const headSection = Array.from(el.children).find((c) => c.tagName.toLowerCase() === "thead");
  const rows: HTMLElement[][] = [];
  const collectRows = (parent: Element) => {
    for (const child of Array.from(parent.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === "tr") rows.push(rowCells(child));
      else if (tag === "thead" || tag === "tbody" || tag === "tfoot") collectRows(child);
    }
  };
  collectRows(el);
  const nonEmpty = rows.filter((r) => r.length > 0);
  if (nonEmpty.length === 0) return "";
  const headRow = headSection
    ? Array.from(headSection.children).find((c) => c.tagName.toLowerCase() === "tr")
    : undefined;
  const header = headRow ? rowCells(headRow) : nonEmpty[0]!;
  const body = nonEmpty.slice(1);

  if (ctx.format === "adoc") {
    const out = ["|===", header.map((c) => `|${cellText(c)}`).join("")];
    if (body.length > 0) {
      out.push("");
      for (const row of body) out.push(row.map((c) => `|${cellText(c)}`).join(""));
    }
    out.push("|===");
    return out.join("\n");
  }
  const cols = Math.max(header.length, ...body.map((r) => r.length));
  const pad = (row: HTMLElement[]) => {
    const cells = row.map(cellText);
    while (cells.length < cols) cells.push("");
    return `| ${cells.join(" | ")} |`;
  };
  const out = [pad(header), `| ${Array(cols).fill("---").join(" | ")} |`];
  for (const row of body) out.push(pad(row));
  return out.join("\n");
}

function renderPre(el: HTMLElement, ctx: Context): string {
  const code = Array.from(el.children).find((c) => c.tagName.toLowerCase() === "code") ?? el;
  const cls = code.className || code.getAttribute("class") || "";
  const langMatch = /(?:language|lang)-([A-Za-z0-9_+-]+)/.exec(cls);
  const lang = langMatch?.[1] ?? code.getAttribute("data-language") ?? "";
  const text = (code.textContent ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (ctx.format === "adoc") {
    return `[source${lang ? `,${lang}` : ""}]\n----\n${text}\n----`;
  }
  return `\`\`\`${lang}\n${text}\n\`\`\``;
}

function renderBlock(el: HTMLElement, ctx: Context): string {
  const tag = el.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) return "";
  if (HEADING_TAGS.has(tag)) {
    const level = Number(tag.slice(1));
    const text = normalizeWhitespace(renderInlineChildren(el, ctx)).trim();
    if (!text) return "";
    const prefix = ctx.format === "adoc" ? "=".repeat(level) : "#".repeat(level);
    return `${prefix} ${text}`;
  }
  if (tag === "ul" || tag === "ol") return renderList(el, ctx, 1);
  if (tag === "pre") return renderPre(el, ctx);
  if (tag === "table") return renderTable(el, ctx);
  if (tag === "hr") return ctx.format === "adoc" ? "''''" : "---";
  if (tag === "blockquote") {
    const inner = renderBlocks(el, ctx).join("\n\n");
    if (!inner) return "";
    if (ctx.format === "adoc") return `[quote]\n____\n${inner}\n____`;
    return inner.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
  }
  if (CONTAINER_TAGS.has(tag)) return renderBlocks(el, ctx).join("\n\n");
  return normalizeWhitespace(renderInlineChildren(el, ctx)).trim();
}

function renderBlocks(container: Node, ctx: Context): string[] {
  const blocks: string[] = [];
  let inline: string[] = [];
  const flush = () => {
    const text = normalizeWhitespace(inline.join("")).trim();
    if (text) blocks.push(text);
    inline = [];
  };
  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      inline.push(renderInline(child, ctx));
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (BLOCK_TAGS.has(tag)) {
      flush();
      const block = renderBlock(el, ctx);
      if (block) blocks.push(block);
    } else {
      inline.push(renderInline(el, ctx));
    }
  }
  flush();
  return blocks;
}

/**
 * Convert clipboard HTML to AsciiDoc (`adoc`) or Markdown (`md`) syntax.
 * Returns `null` when the format is unsupported, the content is empty, or the
 * HTML carries no syntax beyond its plain text (so paste can fall back to CM's
 * default text/plain path with zero regression).
 */
export function convertHtmlToSyntax(html: string, format: DocFormat): string | null {
  if (format !== "adoc" && format !== "md") return null;
  if (!html || !html.trim()) return null;
  const clean = sanitizeHtml(html, { restrict: true, allowInput: false });
  const doc = new DOMParser().parseFromString(clean, "text/html");
  const syntax = renderBlocks(doc.body, { format }).filter(Boolean).join("\n\n").trim();
  const plain = normalizeWhitespace(doc.body.textContent ?? "").trim();
  if (!syntax || syntax === plain) return null;
  return syntax;
}
