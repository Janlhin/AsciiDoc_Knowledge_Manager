/**
 * Shared HTML sanitization policy for rendered note preview output.
 *
 * Both the AsciiDoc pipeline and the Markdown pipeline land rendered HTML in
 * the DOM (innerHTML / dangerouslySetInnerHTML). They now run it through the
 * same DOMPurify allowlist here, so the two render paths cannot diverge on
 * tag/event/URL posture. AsciiDoc keeps its existing vault-local xref rewrite
 * on top of this shared sanitizer; Markdown passes its output through once at
 * the common render exit.
 */
import DOMPurify from "dompurify";
import { SAFE_URL_SCHEMES, decodeCharacterReferences } from "./urlSafety";

/** Tags that can execute script or navigate/replace the page. */
export const BASE_FORBIDDEN_TAGS: readonly string[] = [
  "script",
  "iframe",
  "object",
  "embed",
  "form",
  "button",
  "select",
  "textarea",
  "meta",
  "base",
  "link",
  // A <style> tag can restyle or overlay the whole app UI; remove explicitly
  // instead of relying on DOMPurify's defaults.
  "style",
  // SVG/MathML animation can rewrite an already-sanitized href after load
  // (mutation-XSS), so drop those elements as well.
  "animate",
  "animateMotion",
  "animateTransform",
  "set",
];

/** Attributes that carry a URL and therefore need scheme filtering. */
export const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "xlink:href",
  "action",
  "formaction",
  "poster",
  "background",
  "cite",
  "longdesc",
]);

/**
 * Return an allowlisted URL, or `null` for a dangerous scheme.
 *
 * Browsers strip ASCII control characters while parsing URLs, so
 * `" \tjava\nscript:alert(1)"` is still `javascript:` to the click handler.
 * We compact those characters before looking at the scheme.
 */
export function normalizeAttributeUrl(raw: string, attrName: string): string | null {
  const decoded = decodeCharacterReferences(raw);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]/g, "");
  const lower = compact.toLowerCase();
  if (lower === "" || lower === "#") return "#";
  // Same-document anchor and protocol-relative network URL: no script scheme.
  if (lower.startsWith("#") || lower.startsWith("//")) return compact;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/.exec(lower);
  // No scheme ⇒ app-relative path / vault xref, which is safe.
  if (!schemeMatch) return compact;
  const scheme = schemeMatch[1];
  // Shared scheme allowlist with the livePreview click gate (urlSafety):
  // http / https / mailto / tel. One source of truth so the sanitizer never
  // downgrades a scheme the click handler would allow.
  if (SAFE_URL_SCHEMES.has(scheme)) return compact;
  // Raster data images are inert in WebView2; SVG/HTML data URIs are not.
  if (
    scheme === "data" &&
    (attrName === "src" || attrName === "poster") &&
    /^data:image\/(?:png|gif|jpe?g|webp);base64,/i.test(compact)
  ) {
    return compact;
  }
  // javascript:, vbscript:, data:text/html, file:, about:, blob:, ...
  return null;
}

let urlHookInstalled = false;

function installUrlHook(): void {
  if (urlHookInstalled) return;
  DOMPurify.addHook("uponSanitizeAttribute", (_node, data) => {
    const name = data.attrName.toLowerCase();
    if (!URL_ATTRIBUTES.has(name)) return;
    const normalized = normalizeAttributeUrl(data.attrValue, name);
    // Downgrade to an inert fragment rather than leaving a clickable link.
    data.attrValue = normalized ?? "#";
  });
  urlHookInstalled = true;
}

export interface SanitizeHtmlOptions {
  /** restrict mode: drop the <svg> subtree too (untrusted AsciiDoc docs). */
  restrict?: boolean;
  /**
   * Keep `<input>` allowed: Markdown task-list checkboxes are legitimate
   * rendered output. AsciiDoc forbids `<input>` (its only possible source is
   * raw HTML passthrough), so it leaves this off.
   */
  allowInput?: boolean;
  /** Extra forbidden tags merged over the base list. */
  extraForbiddenTags?: string[];
  /**
   * Relax DOMPurify's XML attribute-breakout regex (`-->`, `]>`, …).
   * Markdown-generated `data-*` hydration placeholders (mermaid/query source)
   * legitimately carry arrow tokens like `-->`; the DOM parser already quotes
   * attribute values on serialization, so the legacy regex would otherwise
   * strip the very attribute the hydration pass reads. AsciiDoc leaves this
   * off to keep its prior XML-context posture.
   */
  relaxXmlBreakout?: boolean;
}

/**
 * Sanitize a rendered HTML fragment with the shared DOMPurify policy.
 *
 * Returns sanitized HTML suitable for innerHTML. A defense-in-depth pass here
 * strips every `on*` attribute even if a DOMPurify default/version drift ever
 * let one through.
 */
export function sanitizeHtml(html: string, options: SanitizeHtmlOptions = {}): string {
  installUrlHook();
  const forbidTags = [...BASE_FORBIDDEN_TAGS];
  if (!options.allowInput) forbidTags.push("input");
  if (options.restrict) forbidTags.push("svg");
  if (options.extraForbiddenTags) forbidTags.push(...options.extraForbiddenTags);

  const clean = DOMPurify.sanitize(html, {
    FORBID_TAGS: forbidTags,
    // `style` attributes can lay out overlays or hide content; srcdoc embeds a
    // full nested document. Both are stripped unconditionally.
    FORBID_ATTR: ["srcdoc", "style"],
    ALLOW_DATA_ATTR: true,
    ADD_ATTR: ["data-target", "data-subpath", "target", "rel"],
    // Markdown placeholders carry diagram/query source with arrow tokens; see
    // SanitizeHtmlOptions.relaxXmlBreakout. AsciiDoc keeps the XML-context check.
    SAFE_FOR_XML: !options.relaxXmlBreakout,
  });

  const doc = new DOMParser().parseFromString(clean, "text/html");
  // Defense in depth: DOMPurify normally strips `on*` handlers, but an explicit
  // pass here guards against a defaults/version drift. Any attribute whose
  // name starts with `on` is removed from every element.
  for (const el of Array.from(doc.body.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
    }
  }
  return doc.body.innerHTML;
}
