/**
 * Strict allowlist sanitizer for plugin-contributed `<svg>` icon markup.
 *
 * `SidebarPanelIcon` mounts `iconSvg` via `dangerouslySetInnerHTML`. Checking
 * only that the root parses as `<svg>` let `onload`/`onerror`, `href` /
 * `xlink:href`, `<foreignObject>`, `<style>` and `style` attributes through,
 * which execute under the app's CSP `'unsafe-inline'`. Instead of injecting
 * the input markup, we rebuild a fresh SVG tree from allowlisted tags and
 * attributes only: nothing survives except literal geometry/paint values that
 * match the patterns below (so `url(...)`, `javascript:` and attribute
 * breakout attempts cannot survive either).
 */
const SVG_NS = "http://www.w3.org/2000/svg";

const ALLOWED_TAGS = new Set(["svg", "path", "rect", "circle", "line", "polyline", "g"]);

/** Lowercase attribute name -> canonical SVG attribute name. */
const ALLOWED_ATTR_NAMES: Readonly<Record<string, string>> = {
  d: "d",
  x: "x",
  y: "y",
  width: "width",
  height: "height",
  rx: "rx",
  ry: "ry",
  x1: "x1",
  y1: "y1",
  x2: "x2",
  y2: "y2",
  cx: "cx",
  cy: "cy",
  r: "r",
  points: "points",
  viewbox: "viewBox",
  preserveaspectratio: "preserveAspectRatio",
  transform: "transform",
  fill: "fill",
  "fill-opacity": "fill-opacity",
  "fill-rule": "fill-rule",
  stroke: "stroke",
  "stroke-width": "stroke-width",
  "stroke-linecap": "stroke-linecap",
  "stroke-linejoin": "stroke-linejoin",
  "stroke-miterlimit": "stroke-miterlimit",
  "stroke-dasharray": "stroke-dasharray",
  "stroke-dashoffset": "stroke-dashoffset",
  "stroke-opacity": "stroke-opacity",
  opacity: "opacity",
  "clip-rule": "clip-rule",
};

const COORD = /^[0-9eE+\-.,\s%]+$/;
const PATH = /^[0-9eE+\-.,\sMmLlHhVvCcSsQqTtAaZz]+$/;
const NUMBER = /^[0-9eE+\-.%\s]+$/;
const TRANSFORM = /^(?:(?:translate|scale|rotate|skewX|skewY|matrix)\s*\(\s*[0-9eE+\-.,\s]+\s*\)\s*)+$/;
const ASPECT_RATIO = /^[A-Za-z\s]+$/;
/** Plain colors only — no `url(...)`, `image(...)`, `var(...)` or script schemes. */
const PAINT = /^(?:none|currentcolor|transparent|inherit|[a-z]{3,20}|#[0-9a-f]{3,8}|(?:rgba?|hsla?)\(\s*[-+0-9.,%\s/]+\s*\))$/i;
const FILL_RULE = /^(?:nonzero|evenodd)$/;
const LINE_CAP = /^(?:butt|round|square)$/;
const LINE_JOIN = /^(?:miter|round|bevel)$/;

const ATTRIBUTE_PATTERNS: Readonly<Record<string, RegExp>> = {
  d: PATH,
  x: COORD,
  y: COORD,
  width: COORD,
  height: COORD,
  rx: COORD,
  ry: COORD,
  x1: COORD,
  y1: COORD,
  x2: COORD,
  y2: COORD,
  cx: COORD,
  cy: COORD,
  r: COORD,
  points: COORD,
  viewbox: COORD,
  preserveaspectratio: ASPECT_RATIO,
  transform: TRANSFORM,
  fill: PAINT,
  "fill-opacity": NUMBER,
  "fill-rule": FILL_RULE,
  stroke: PAINT,
  "stroke-width": NUMBER,
  "stroke-linecap": LINE_CAP,
  "stroke-linejoin": LINE_JOIN,
  "stroke-miterlimit": NUMBER,
  "stroke-dasharray": COORD,
  "stroke-dashoffset": NUMBER,
  "stroke-opacity": NUMBER,
  opacity: NUMBER,
  "clip-rule": FILL_RULE,
};

function copyAllowedAttributes(source: Element, target: Element): void {
  for (const attr of Array.from(source.attributes)) {
    const lower = attr.name.toLowerCase();
    if (!Object.hasOwn(ALLOWED_ATTR_NAMES, lower)) continue;
    const value = attr.value.trim();
    if (!ATTRIBUTE_PATTERNS[lower].test(value)) continue;
    target.setAttribute(ALLOWED_ATTR_NAMES[lower], value);
  }
}

function copyAllowedChildren(source: Element, target: Element): void {
  for (const child of Array.from(source.children)) {
    const tag = child.localName.toLowerCase();
    if (tag === "svg" || !ALLOWED_TAGS.has(tag) || child.namespaceURI !== SVG_NS) continue;
    const cleanChild = document.createElementNS(SVG_NS, tag);
    copyAllowedAttributes(child, cleanChild);
    copyAllowedChildren(child, cleanChild);
    target.appendChild(cleanChild);
  }
}

/**
 * Return safe, rebuilt `<svg>` markup for `dangerouslySetInnerHTML`, or `null`
 * when the input is not a single `<svg>` root (caller falls back to a letter).
 */
export function sanitizeSvgIconMarkup(markup: string): string | null {
  try {
    const body = new DOMParser().parseFromString(markup, "text/html").body;
    const nodes = Array.from(body.childNodes).filter(
      (n) => !(n.nodeType === Node.TEXT_NODE && !(n.textContent ?? "").trim()),
    );
    if (nodes.length !== 1) return null;
    const root = nodes[0];
    if (!(root instanceof Element)) return null;
    if (root.localName.toLowerCase() !== "svg" || root.namespaceURI !== SVG_NS) return null;

    const clean = document.createElementNS(SVG_NS, "svg");
    copyAllowedAttributes(root, clean);
    copyAllowedChildren(root, clean);
    return clean.outerHTML;
  } catch {
    return null;
  }
}
