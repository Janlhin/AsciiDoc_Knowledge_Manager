import { markChecklistSource, type ChecklistMarker } from "./adocChecklist";
import DOMPurify from "dompurify";
import { workerPool } from "./workers/workerPool";
import { expandIncludes, type IncludeWarning } from "./includeExpand";
import { restrictAdocPassthrough } from "./adocPassthrough";
import { restrictAdocPassthrough as restrictPassthroughSetting } from "./security";
// Re-exported so export/print callers can pass the current setting explicitly.
export { restrictPassthroughSetting };

/**
 * ADKM L3: AsciiDoc reading-view renderer.
 *
 * The index path deliberately does NOT use Asciidoctor (see
 * docs/plans/L2-asciidoc-indexing.adoc, P3) — it is a pure regex scan so the
 * vault stays fast. The READING view needs full AsciiDoc semantics, so it
 * loads the official browser build lazily on the first `.adoc` preview.
 *
 * Verified 2026-11-13 on `@asciidoctor/core@4.2.1` (lockfile now pins 4.3.0;
 * re-verification of the export shape on 4.3.0 is still pending) — that version
 * exposes `exports["."].browser = build/browser/index.js`. It has NAMED exports only
 * (no default), and Vite externalizes its `node:fs`/`node:path` imports; those
 * code paths are never hit by `convert(source, ...)`.
 */

/*
 * T-063: the converter module runs through the shared WorkerPool (P1-3). The
 * editor only renders the ACTIVE preview and stale results are ignored by the
 * caller; requests are routed by id so a slow conversion cannot answer the
 * wrong request. On environments without Worker (unit tests / older
 * webviews) the pool reports tier C and we fall back to the original in-page
 * dynamic import so previews still work.
 */

/** Shared Asciidoctor convert attributes for both the preview and the export
 *  pipeline. `icons: font` renders admonition icons as glyphs (no icon image
 *  fetch); `outfilesuffix` keeps cross-reference links in `.adoc` form. */
const BASE_ATTRIBUTES: Record<string, string> = {
  showtitle: "true",
  outfilesuffix: ".adoc",
  icons: "font",
  sectanchors: "false",
};

/** Extra convert options the caller may supply (additive over the defaults). */
export interface AdocConvertOptions {
  attributes?: Record<string, string>;
}

async function convertInWorker(
  source: string,
  options?: AdocConvertOptions,
  baseDir?: string,
): Promise<string> {
  return workerPool.submit<string>({
    spec: {
      kind: "adoc",
      url: new URL("./asciidoctor.worker.ts", import.meta.url),
      create: () =>
        new Worker(new URL("./asciidoctor.worker.ts", import.meta.url), { type: "module" }),
    },
    payload: { source, options: options ?? {}, baseDir },
    priority: "visible",
    // The dedupe key carries the expansion context: the same source expanded
    // from a different file must never reuse the other file's fragment.
    dedupeKey: `adoc:${baseDir ?? ""}:${source}`,
    decode: (reply) => {
      if (typeof reply.html === "string") return reply.html;
      throw new Error(
        typeof reply.error === "string" && reply.error !== ""
          ? reply.error
          : "AsciiDoc worker returned no HTML",
      );
    },
  });
}

async function convertInPage(
  source: string,
  options?: AdocConvertOptions,
  baseDir?: string,
): Promise<string> {
  const mod = (await import("@asciidoctor/core")) as unknown as {
    convert(source: string, options?: Record<string, unknown>): Promise<string> | string;
  };
  return String(await mod.convert(source, {
    standalone: false,
    safe: "secure",
    // Vault-relative base dir so relative image/resource paths resolve against
    // the including file rather than the webview root.
    ...(baseDir !== undefined ? { base_dir: baseDir } : {}),
    attributes: { ...BASE_ATTRIBUTES, ...(options?.attributes ?? {}) },
  }));
}

/* ------------------------------------------------------------------------- *
 * Issue #31 — HTML sanitization / link localization
 *
 * `safe: "secure"` disables includes, but Asciidoctor's raw HTML passthrough
 * still emits arbitrary markup: `pass:[<a href='javascript:alert(1)'>x</a>]`
 * survives with a SINGLE-quoted href. The previous regex sanitizer only
 * matched double quotes, and `localizeLinks` only matched double quotes too.
 *
 * We now use DOMPurify (a real allowlist HTML parser) before anything touches
 * the DOM, then rewrite vault-local links on the sanitized DOM. The parser
 * decodes HTML entities and normalizes single/double/unquoted attributes, so
 * `&#x6a;avascript:`, `JaVaScRiPt:` and whitespace-prefixed variants are all
 * handled as the same value instead of being matched by string regexes.
 * ------------------------------------------------------------------------- */

/** Tags that can execute script or navigate/replace the page. */
const FORBIDDEN_TAGS = [
  "script",
  "iframe",
  "object",
  "embed",
  "form",
  "input",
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
const URL_ATTRIBUTES = new Set([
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

function fromCodePointSafe(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/** Defense-in-depth entity decoding (DOMPurify's parser already decodes once). */
function decodeCharacterReferences(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);?/g, (_full, hex: string) =>
      fromCodePointSafe(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]+);?/g, (_full, dec: string) =>
      fromCodePointSafe(Number.parseInt(dec, 10)),
    )
    .replace(/&(?:tab|newline|colon|sol|ast|amp);/gi, (full) => {
      switch (full.toLowerCase()) {
        case "&tab;":
        case "&newline;":
          return "\t";
        case "&colon;":
          return ":";
        case "&sol;":
          return "/";
        case "&ast;":
          return "*";
        default:
          return "&";
      }
    });
}

/**
 * Return an allowlisted URL, or `null` for a dangerous scheme.
 *
 * Browsers strip ASCII control characters while parsing URLs, so
 * `" \tjava\nscript:alert(1)"` is still `javascript:` to the click handler.
 * We compact those characters before looking at the scheme.
 */
function normalizeAttributeUrl(raw: string, attrName: string): string | null {
  const decoded = decodeCharacterReferences(raw);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]/g, "");
  const lower = compact.toLowerCase();
  if (lower === "" || lower === "#") return "#";
  // Same-document anchor and protocol-relative network URL: no script scheme.
  if (lower.startsWith("#") || lower.startsWith("//")) return compact;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/.exec(lower);
  // No scheme => app-relative path / vault xref, which is safe.
  if (!schemeMatch) return compact;
  const scheme = schemeMatch[1];
  if (scheme === "http" || scheme === "https" || scheme === "mailto") return compact;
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

/** Per-call sanitizer tuning. `restrict` tightens the allowlist for untrusted
 *  documents (see the restricted-passthrough pipeline); the default keeps the
 *  prior permissive posture so existing vaults render unchanged. */
export interface SanitizeOptions {
  restrict?: boolean;
}

/**
 * Sanitize Asciidoctor output with a real HTML parser, then rewrite
 * vault-local xrefs on the resulting DOM (never on the raw string).
 * Exported for the issue #31 regression suite.
 */
export function sanitizeAsciiDocHtml(html: string, options: SanitizeOptions = {}): string {
  if (typeof window === "undefined" || typeof DOMParser === "undefined") {
    throw new Error("AsciiDoc preview sanitization requires a DOM environment");
  }
  installUrlHook();
  const forbidTags = options.restrict ? [...FORBIDDEN_TAGS, "svg"] : FORBIDDEN_TAGS;
  const clean = DOMPurify.sanitize(html, {
    FORBID_TAGS: forbidTags,
    // `style` attributes can lay out overlays or hide content; srcdoc embeds a
    // full nested document. Both are stripped unconditionally.
    FORBID_ATTR: ["srcdoc", "style"],
    ALLOW_DATA_ATTR: true,
    ADD_ATTR: ["data-target", "data-subpath", "target", "rel"],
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
  for (const anchor of Array.from(doc.body.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
    const href = anchor.getAttribute("href") ?? "";
    // Same-document anchor (AsciiDoc :toc: / intra-page xref): keep as-is.
    if (href.startsWith("#")) continue;
    // External scheme or protocol-relative URL: keep as-is.
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
    const hash = href.indexOf("#");
    const path = hash >= 0 ? href.slice(0, hash) : href;
    const subpath = hash >= 0 ? href.slice(hash + 1) : "";
    anchor.classList.add("internal-link");
    anchor.setAttribute("data-target", path);
    if (subpath) anchor.setAttribute("data-subpath", subpath);
    else anchor.removeAttribute("data-subpath");
    anchor.setAttribute("href", "#");
  }
  return doc.body.innerHTML;
}

export interface AsciiDocPreviewResult {
  html: string;
  checklistMarkers: ChecklistMarker[];
  /** conversion + post-processing time, for the perf probe */
  elapsedMs: number;
  /** A6: warnings collected while pre-expanding includes. The warning bar UI
   *  is not wired yet; the warnings are passed back on the result for later. */
  warnings: IncludeWarning[];
}

/** Preview call options. A6 expansion fields are optional: callers that do not
 *  supply `path`/`read` keep the old no-include behaviour. */
export interface AsciiDocPreviewOptions {
  forceInPage?: boolean;
  skipCache?: boolean;
  /** Vault-relative path of the source, included in the expansion cache key. */
  path?: string;
  /** Vault-relative file reader (vault.read). Required to expand includes. */
  read?: (path: string) => Promise<string>;
  /** Every vault-relative indexable path, for include resolution. */
  files?: ReadonlyArray<string>;
  /** A11: neutralize raw-HTML passthrough before conversion and tighten the
   *  post-render allowlist. Default OFF (prior permissive posture). */
  restrict?: boolean;
}

let lastKey: string | null = null;
let lastHtml: string | null = null;
// Bounded root preparation cache: stable IDs for unchanged root text, while
// includes are still read and expanded on every call before checking HTML.
let preparedRoot: { source: string; marked: ReturnType<typeof markChecklistSource> } | null = null;

/** Render one AsciiDoc source string into an HTML fragment for the reading view. */
export async function renderAsciiDocPreview(
  source: string,
  options: AsciiDocPreviewOptions = {},
): Promise<AsciiDocPreviewResult> {
  return renderAsciiDoc(source, options, true);
}

async function renderAsciiDoc(
  source: string,
  options: AsciiDocPreviewOptions,
  checklistControls: boolean,
): Promise<AsciiDocPreviewResult> {
  // A6: pre-expand resolvable includes before the source reaches the converter.
  // Unresolved / rejected includes keep their original line and warn back.
  let marked: ReturnType<typeof markChecklistSource>;
  if (checklistControls) {
    if (preparedRoot?.source !== source) {
      preparedRoot = { source, marked: markChecklistSource(source) };
    }
    marked = preparedRoot.marked;
  } else {
    marked = { source, markers: [] };
  }
  const checklistMarkers = marked.markers.map(marker => ({ ...marker }));
  let expanded = marked.source;
  let warnings: IncludeWarning[] = [];
  if (options.path !== undefined && options.read !== undefined) {
    const expandedResult = await expandIncludes({
      fromPath: options.path,
      source: marked.source,
      files: options.files ?? [],
      read: options.read,
    });
    expanded = expandedResult.text;
    warnings = expandedResult.warnings;
  }

  // A11 restricted preview: neutralize raw-HTML passthrough before conversion.
  // This only transforms the render-pipeline copy; the source buffer and vault
  // file are untouched.
  if (options.restrict) {
    expanded = restrictAdocPassthrough(expanded);
  }

  // Cache key carries the expansion context: source text, source path and the
  // vault path set. Without the path two different files could share one
  // fragment and show each other's partial content.
  const cacheKey = JSON.stringify({
    source: expanded,
    path: options.path ?? null,
    files: (options.files ?? []).slice().sort(),
    warnings: warnings.length,
    restrict: options.restrict === true,
  });

  if (checklistControls && !options.skipCache && cacheKey === lastKey && lastHtml !== null) {
    return { html: lastHtml, elapsedMs: 0, warnings, checklistMarkers };
  }
  const t0 = performance.now();
  let raw: string;
  try {
    raw = options.forceInPage
      ? await convertInPage(expanded, undefined, options.path)
      : await convertInWorker(expanded, undefined, options.path);
  } catch {
    // Worker creation/module load can fail in restricted webviews; the preview
    // must still render (with the old thread profile) rather than show an error.
    raw = await convertInPage(expanded, undefined, options.path);
  }
  const html = sanitizeAsciiDocHtml(raw, { restrict: options.restrict === true });
  if (checklistControls && !options.skipCache) {
    lastKey = cacheKey;
    lastHtml = html;
  }
  return { html, elapsedMs: performance.now() - t0, warnings, checklistMarkers };
}

/**
 * Render one AsciiDoc source into a sanitized HTML fragment for EXPORT / print.
 * Reuses the preview's Worker→in-page fallback and sanitize pipeline (no second
 * converter), but always bypasses the preview's one-entry cache so a stale
 * fragment can never land in the exported file. Local image inlining and
 * application-link neutralization happen in the export layer after this returns.
 */
export async function renderAsciiDocForExport(
  source: string,
  options: { forceInPage?: boolean; restrict?: boolean } = {},
): Promise<string> {
  // A11: the export/print path inherits the restricted-preview setting unless
  // the caller overrides it explicitly. It reuses the same converter +
  // sanitize pipeline as the preview (no second sanitizer).
  const restrict = options.restrict ?? restrictPassthroughSetting.get();
  const result = await renderAsciiDoc(source, {
    skipCache: true,
    ...options,
    restrict,
  }, false);
  return result.html;
}

/** True once a pooled Worker lane for AsciiDoc conversion has been spawned.
 *  Exposed for the perf probe so an E2E case can prove which path ran. */
export function isAsciiDocWorkerActive(): boolean {
  return workerPool.hasActiveKind("adoc");
}

/** True when the path should use the AsciiDoc reading-view pipeline. */
export function isAsciiDocPath(path: string): boolean {
  return path.toLowerCase().endsWith(".adoc");
}
