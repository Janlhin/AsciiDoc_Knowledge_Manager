/**
 * DOCX HTML sanitizer — the gate between mammoth's output and `innerHTML`.
 *
 * mammoth's `convertToHtml()` is a semantic converter, NOT a sanitizer: a
 * malicious .docx can carry raw HTML, `javascript:` links, event handlers and
 * external image sources straight through. The attachment viewer therefore has
 * to scrub the string before it reaches the live document.
 *
 * Differs from `compat/obsidian/sanitize.ts` in exactly one rule: `img[src]`
 * may also be a `data:image/<raster>;base64,` URI, because that is how mammoth
 * inlines pictures from the package. SVG (and every other data: MIME) is
 * rejected — `data:image/svg+xml` can execute script when navigated to.
 */

const DROP = new Set([
  "script", "style", "iframe", "object", "embed", "noscript", "template", "link", "meta", "base",
  "head", "title", "svg", "math", "applet", "frame", "frameset", "form", "input", "button",
  "textarea", "select", "option", "audio", "video", "source", "track",
]);

const ALLOWED = new Set([
  "a", "abbr", "b", "bdi", "bdo", "blockquote", "br", "caption", "cite", "code", "col", "colgroup",
  "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3",
  "h4", "h5", "h6", "hr", "i", "img", "ins", "kbd", "li", "mark", "ol", "p", "pre", "q", "rp", "rt",
  "ruby", "s", "samp", "small", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td",
  "tfoot", "th", "thead", "time", "tr", "u", "ul", "var", "wbr",
]);

const ALLOWED_ATTRS = new Set([
  "class", "id", "title", "alt", "dir", "lang", "role", "colspan", "rowspan", "span", "start",
  "reversed", "datetime", "cite", "type", "width", "height", "align", "valign", "scope", "headers",
  "abbr",
]);

/** Raster-only inline image: the one `data:` form DOCX previews legitimately need. */
const SAFE_RASTER_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|bmp|webp);base64,[a-z0-9+/=]+$/;

/** Fixed origin used only to normalize candidate relative URLs. */
const SAME_ORIGIN = "https://adkm.invalid";
const NORMALIZE_BASE = `${SAME_ORIGIN}/`;

/** True when a scheme-less URL stays on the current origin after WHATWG normalization.
 *  In special schemes `\` is equivalent to `/`, so `//evil.test`, `\\evil.test`,
 *  `/\evil.test` and `\/evil.test` all declare an external authority despite having
 *  no scheme; plain `/`, `./`, `../`, `#` and in-document relative paths do not. */
function isSameOriginRelative(v: string): boolean {
  if (v.startsWith("\\")) return false;
  const slashed = v.replace(/\\/g, "/");
  if (slashed.startsWith("//")) return false; // protocol-relative authority
  try {
    return new URL(slashed, NORMALIZE_BASE).origin === SAME_ORIGIN;
  } catch {
    return false;
  }
}

/** True when a URL attribute may survive. Control chars and whitespace are stripped
 *  first — browsers ignore them inside a scheme (`java\tscript:` still executes) and
 *  between the two slashes of an authority (`/ \ /evil.test`). `href` allows the safe
 *  scheme allowlist plus same-origin relative paths; `src` allows only same-origin
 *  relative paths or whitelisted raster `data:` images (offline boundary). */
function isSafeUrl(value: string, isSrc: boolean): boolean {
  const v = value.replace(/[\x00-\x20\u00a0]+/g, "");
  if (v === "") return true;
  const lower = v.toLowerCase();
  if (isSrc && SAFE_RASTER_DATA_IMAGE.test(lower)) return true;
  const m = /^([a-z][a-z0-9+.-]*):/.exec(lower);
  if (m) {
    if (isSrc) return false;
    const scheme = m[1];
    return scheme === "http" || scheme === "https" || scheme === "mailto" || scheme === "tel";
  }
  return isSameOriginRelative(v);
}

/** Sanitize mammoth's HTML into a string that is safe to assign via innerHTML. */
export function sanitizeDocxHtml(html: string): string {
  if (html === "") return "";
  const template = document.createElement("template");
  template.innerHTML = html; // inert: scripts do not run, resources do not load
  const frag = template.content;
  const drop: Element[] = [];
  const unwrap: Element[] = [];
  const comments: ChildNode[] = [];
  const walker = document.createTreeWalker(frag, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_COMMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.COMMENT_NODE) {
      comments.push(n as ChildNode); // mammoth emits Word conditional comments
      continue;
    }
    const el = n as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP.has(tag)) {
      drop.push(el);
      continue;
    }
    if (!ALLOWED.has(tag)) {
      unwrap.push(el);
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
      } else if (name === "href") {
        if (!isSafeUrl(attr.value, false)) el.removeAttribute(attr.name);
      } else if (name === "src") {
        if (!isSafeUrl(attr.value, true)) el.removeAttribute(attr.name);
      } else if (name.startsWith("data-") || name.startsWith("aria-")) {
        // allowed prefixes
      } else if (!ALLOWED_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  // Structural edits happen only after the walk: removing the walker's current
  // node mid-iteration makes it skip the following siblings.
  for (const comment of comments) comment.remove();
  for (const el of drop) el.remove();
  for (const el of unwrap) {
    if (el.parentNode) el.replaceWith(...el.childNodes);
  }
  return template.innerHTML;
}
