/**
 * Local rendering for static shields.io badge URLs in the reading view.
 *
 * Everything here runs on the DOM after sanitization: no network request, no
 * external font/script, no new dependency. Badge text is written only through
 * SVG text nodes, and the colour is checked against a fixed allowlist before
 * it ever reaches a fill attribute.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const BADGE_PATH_PREFIX = "/badge/";
const BADGE_HOST = "img.shields.io";
const MAX_TEXT_LENGTH = 160;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Controlled named colours (shields.io palette + common CSS named colours). */
const NAMED_COLORS: Readonly<Record<string, string>> = {
  brightgreen: "#4c1",
  green: "#97ca00",
  yellowgreen: "#a4a61d",
  yellow: "#dfb317",
  orange: "#fe7d37",
  red: "#e05d44",
  blue: "#007ec6",
  blueviolet: "#8a2be2",
  lightgrey: "#9f9f9f",
  lightgray: "#9f9f9f",
  grey: "#9f9f9f",
  gray: "#9f9f9f",
  black: "#000000",
  white: "#ffffff",
  silver: "#c0c0c0",
  maroon: "#800000",
  olive: "#808000",
  lime: "#00ff00",
  aqua: "#00ffff",
  cyan: "#00ffff",
  teal: "#008080",
  navy: "#000080",
  purple: "#800080",
  fuchsia: "#ff00ff",
  magenta: "#ff00ff",
  gold: "#ffd700",
  indigo: "#4b0082",
  coral: "#ff7f50",
  salmon: "#fa8072",
  crimson: "#dc143c",
  darkgreen: "#006400",
  darkblue: "#00008b",
  darkred: "#8b0000",
  darkorange: "#ff8c00",
  steelblue: "#4682b4",
  success: "#4c1",
  important: "#dfb317",
  critical: "#e05d44",
  informational: "#007ec6",
  inactive: "#9f9f9f",
};

export interface ShieldsBadge {
  label: string;
  message: string;
  /** Validated hex colour, either #rgb or #rrggbb. */
  color: string;
}

/** Decode one URL path segment; `_` stands for a space, `%5F` for a literal `_`. */
function decodeSegment(raw: string): string | null {
  const withSpaces = raw.replace(/_/g, " ");
  let decoded: string;
  try {
    decoded = decodeURIComponent(withSpaces);
  } catch {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  return decoded;
}

/** Accept only an allowlisted named colour or a strict #rgb / #rrggbb value. */
function parseColor(raw: string): string | null {
  const decoded = decodeSegment(raw);
  if (decoded === null || decoded.length > 24) return null;
  const hex = HEX_COLOR_RE.exec(decoded);
  if (hex) return hex[0].toLowerCase();
  const key = decoded.toLowerCase();
  if (!Object.hasOwn(NAMED_COLORS, key)) return null;
  const color: unknown = NAMED_COLORS[key];
  return typeof color === "string" && HEX_COLOR_RE.test(color) ? color : null;
}

/**
 * Parse `https://img.shields.io/badge/<label>-<message>-<color>` using the
 * static badge escaping rules: `--` is a literal `-`, `_` is a space, and a
 * single `-` separates the fields. Returns null for anything outside the
 * allowlisted shape so the caller can fall back to the generic placeholder.
 */
export function parseShieldsBadgeUrl(rawUrl: string): ShieldsBadge | null {
  if (!/^https:\/\/img\.shields\.io\/badge\//i.test(rawUrl)) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== BADGE_HOST ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.pathname.startsWith(BADGE_PATH_PREFIX)
  ) {
    return null;
  }
  const path = url.pathname.slice(BADGE_PATH_PREFIX.length);
  if (path.length === 0 || path.length > 512 || /[/?#\s\u0000-\u001f\u007f]/.test(path)) {
    return null;
  }

  const segments: string[] = [];
  let current = "";
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if (ch !== "-") {
      current += ch;
      continue;
    }
    if (path[i + 1] === "-") {
      current += "-";
      i++;
    } else {
      segments.push(current);
      current = "";
    }
  }
  segments.push(current);
  if (segments.length < 2 || segments.length > 3 || segments.some((s) => s === "")) {
    return null;
  }

  const fieldCount = segments.length;
  const rawColor = segments.pop()!;
  const color = parseColor(rawColor);
  if (color === null) return null;

  const rawLabel = fieldCount === 3 ? segments[0] : "";
  const rawMessage = fieldCount === 3 ? segments[1] : segments[0];
  const label = decodeSegment(rawLabel);
  const message = decodeSegment(rawMessage);
  if (
    label === null || message === null ||
    label.length > MAX_TEXT_LENGTH || message.length > MAX_TEXT_LENGTH
  ) {
    return null;
  }
  return { label, message, color };
}

/** Approximate rendered width (px) so the two SVG segments fit their text. */
function approximateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    width += cp >= 0x2e80 ? 11 : 6;
  }
  return width + 12;
}

function svgElement<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
): SVGElementTagNameMap[K] {
  return doc.createElementNS(SVG_NS, tag);
}

function addText(doc: Document, svg: SVGSVGElement, text: string, x: number, testId: string): void {
  const node = svgElement(doc, "text");
  node.setAttribute("x", String(x));
  node.setAttribute("y", "14");
  node.setAttribute("fill", "#fff");
  node.setAttribute("font-family", "Verdana,Geneva,DejaVu Sans,sans-serif");
  node.setAttribute("font-size", "11");
  node.setAttribute("text-anchor", "middle");
  node.setAttribute("data-testid", testId);
  node.textContent = text;
  svg.appendChild(node);
}

/** Build a self-contained two-part rounded SVG badge from parsed fields. */
function buildShieldsBadgeSvg(badge: ShieldsBadge, alt: string, doc: Document): SVGSVGElement {
  const labelWidth = badge.label ? Math.max(22, approximateTextWidth(badge.label)) : 0;
  const messageWidth = Math.max(22, approximateTextWidth(badge.message));
  const totalWidth = labelWidth + messageWidth;
  const svg = svgElement(doc, "svg");
  svg.setAttribute("viewBox", `0 0 ${totalWidth} 20`);
  svg.setAttribute("width", String(totalWidth));
  svg.setAttribute("height", "20");
  svg.setAttribute("role", "img");
  svg.setAttribute("class", "adoc-shields-badge");
  svg.setAttribute("data-testid", "adoc-shields-badge");
  svg.setAttribute("aria-label", alt.trim() || `${badge.label} ${badge.message}`.trim());

  const rightPath = labelWidth > 0
    ? `M ${labelWidth},1 H ${totalWidth - 4} Q ${totalWidth - 1},1 ${totalWidth - 1},4 ` +
      `V 16 Q ${totalWidth - 1},19 ${totalWidth - 4},19 H ${labelWidth} Z`
    : `M 4,1 H ${totalWidth - 4} Q ${totalWidth - 1},1 ${totalWidth - 1},4 ` +
      `V 16 Q ${totalWidth - 1},19 ${totalWidth - 4},19 H 4 ` +
      `Q 1,19 1,16 V 4 Q 1,1 4,1 Z`;

  if (labelWidth > 0) {
    const left = svgElement(doc, "path");
    left.setAttribute("d", `M 4,1 H ${labelWidth} V 19 H 4 Q 1,19 1,16 V 4 Q 1,1 4,1 Z`);
    left.setAttribute("fill", "var(--adoc-badge-label-bg, #555)");
    svg.appendChild(left);
  }
  const right = svgElement(doc, "path");
  right.setAttribute("d", rightPath);
  right.setAttribute("fill", badge.color);
  svg.appendChild(right);
  const overlay = svgElement(doc, "path");
  overlay.setAttribute("d", rightPath);
  overlay.setAttribute("fill", "#000");
  overlay.setAttribute("fill-opacity", "0.1");
  svg.appendChild(overlay);

  if (badge.label) addText(doc, svg, badge.label, labelWidth / 2, "adoc-shields-badge-label");
  addText(doc, svg, badge.message, labelWidth + messageWidth / 2, "adoc-shields-badge-message");
  return svg;
}

/**
 * Replace one `<img>` with a locally constructed SVG badge when its src is a
 * valid static shields.io badge URL. Returns false for every other source, so
 * the caller can apply its generic remote-image degradation.
 */
export function replaceShieldsBadgeImage(img: HTMLImageElement, doc: Document): boolean {
  const src = (img.getAttribute("src") ?? "").trim();
  const badge = parseShieldsBadgeUrl(src);
  if (badge === null) return false;
  img.replaceWith(buildShieldsBadgeSvg(badge, img.getAttribute("alt") ?? "", doc));
  return true;
}
