import { markChecklistSource, type ChecklistMarker } from "./adocChecklist";
import { sanitizeHtml } from "./htmlSanitize";
import { workerPool } from "./workers/workerPool";
import type { WorkerSpec } from "./workers/types";
import { expandIncludes, type IncludeWarning } from "./includeExpand";
import { restrictAdocPassthrough } from "./adocPassthrough";
import { restrictAdocPassthrough as restrictPassthroughSetting } from "./security";
import {
  buildAdocAttributes,
  extractAdocHeaderAttributes,
  resolveAdocCaptionLocale,
  type AdocCaptionLocale,
} from "./asciidoctorAttributes";
import { respectHeaderAttributes as respectHeaderAttributesSetting } from "./adocRenderSettings";
import { annotatePlantUmlBlocks, transformAdocRenderBlocks } from "./adocRenderBlocks";
import { locale } from "./i18n";
import { replaceShieldsBadgeImage } from "./shieldsBadge";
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

/** Extra convert options the caller may supply (additive over the defaults). */
export interface AdocConvertOptions {
  attributes?: Record<string, string>;
}

/** Literal `new Worker(new URL(...))` stays in this module so Vite bundles the
 *  worker entry (see scripts/check-worker-assets.mjs). */
function adocWorkerSpec(): WorkerSpec {
  return {
    kind: "adoc",
    url: new URL("./asciidoctor.worker.ts", import.meta.url),
    create: () =>
      new Worker(new URL("./asciidoctor.worker.ts", import.meta.url), { type: "module" }),
  };
}

interface AdocModule {
  convert(source: string, options?: Record<string, unknown>): Promise<string> | string;
}

let inPageModulePromise: Promise<AdocModule> | null = null;
function loadInPageAsciidoctor(): Promise<AdocModule> {
  if (!inPageModulePromise) {
    inPageModulePromise = import("@asciidoctor/core")
      .then((m) => m as unknown as AdocModule)
      .catch((err: unknown) => {
        inPageModulePromise = null;
        throw err;
      });
  }
  return inPageModulePromise;
}

/* ------------------------------------------------------------------------- *
 * Issue #277 P1 — idle warmup of the lazy @asciidoctor/core module.
 *
 * The converter is loaded on the first preview. Warming it during an idle
 * slice (either inside the pooled worker lane or, on tier C, in-page) moves
 * that cost off the first-preview critical path without blocking the first
 * paint. Repeated calls share one promise (idempotent); a failure resets the
 * state so a later call can retry.
 * ------------------------------------------------------------------------- */

let warmupPromise: Promise<void> | null = null;
let warmupCompleted = false;

/** True once the idle warmup actually loaded the converter module. */
export function isAsciidoctorWarmupComplete(): boolean {
  return warmupCompleted;
}

/** True once warmup has been scheduled (even if still waiting for idle time). */
export function isAsciidoctorWarmupScheduled(): boolean {
  return warmupPromise !== null;
}

/** Test-only: reset singleton warmup state between isolated test cases. */
export function resetAsciidoctorWarmupForTests(): void {
  warmupPromise = null;
  warmupCompleted = false;
}

function scheduleIdle(fn: () => void): () => void {
  const g = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof g.requestIdleCallback === "function") {
    const id = g.requestIdleCallback(fn, { timeout: 2000 });
    return () => g.cancelIdleCallback?.(id);
  }
  const id = setTimeout(fn, 0);
  return () => clearTimeout(id);
}

/** Idempotent, non-blocking preload. Safe to call from app bootstrap. */
export function warmAsciidoctorPreview(): Promise<void> {
  if (warmupPromise !== null) return warmupPromise;
  warmupPromise = new Promise<void>((resolve) => {
    let cancel: () => void = () => {};
    cancel = scheduleIdle(() => {
      cancel();
      void (async () => {
        try {
          if (workerPool.isWorkerEnabled()) {
            await workerPool.submit<void>({
              spec: adocWorkerSpec(),
              payload: { warmup: true },
              priority: "background",
              decode: (reply) => {
                if (reply.warmed !== true) throw new Error("AsciiDoc warmup did not complete");
              },
            });
          } else {
            await loadInPageAsciidoctor();
          }
          warmupCompleted = true;
        } catch {
          // Best-effort: previews still load the converter on demand.
          warmupPromise = null;
          warmupCompleted = false;
        } finally {
          resolve();
        }
      })();
    });
  });
  return warmupPromise;
}

async function convertInWorker(
  source: string,
  options: AdocConvertOptions | undefined,
  baseDir: string | undefined,
  attributes: Record<string, string>,
): Promise<string> {
  return workerPool.submit<string>({
    spec: adocWorkerSpec(),
    payload: {
      source,
      options: { ...(options ?? {}), attributes },
      baseDir,
    },
    priority: "visible",
    // The dedupe key carries the full expansion + render context: the same
    // source expanded from a different file, or converted with a different
    // attribute set (locale captions / header render attributes), must never
    // reuse another request's fragment.
    dedupeKey: `adoc:${baseDir ?? ""}:${JSON.stringify(attributes)}:${source}`,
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
  options: AdocConvertOptions | undefined,
  baseDir: string | undefined,
  attributes: Record<string, string>,
): Promise<string> {
  const mod = await loadInPageAsciidoctor();
  return String(await mod.convert(source, {
    standalone: false,
    safe: "secure",
    // Vault-relative base dir so relative image/resource paths resolve against
    // the including file rather than the webview root.
    ...(baseDir !== undefined ? { base_dir: baseDir } : {}),
    attributes: { ...attributes, ...(options?.attributes ?? {}) },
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

/** Per-call sanitizer tuning. `restrict` tightens the allowlist for untrusted
 *  documents (see the restricted-passthrough pipeline); the default keeps the
 *  prior permissive posture so existing vaults render unchanged. */
export interface SanitizeOptions {
  restrict?: boolean;
  /** Replace CSP-blocked remote `<img src="https://…">` with a readable
   *  placeholder instead of a browser broken-image glyph (default true).
   *  Export passes false so standalone HTML can still load remote images. */
  degradeRemoteImages?: boolean;
  /** Notice text shown inside the remote-image placeholder. */
  remoteImageNotice?: string;
}

/** `img-src 'self' data: blob:` in src-tauri/tauri.conf.json blocks every
 *  remote image (http:, https:, protocol-relative //). */
const CSP_BLOCKED_IMAGE_SRC_RE = /^(?:https?:)?\/\//i;

/**
 * Handle remote images that CSP will block: static shields.io badge URLs become
 * locally constructed SVG badges, everything else degrades to an inert `<span>`
 * carrying the alt text plus a short notice. Neither triggers a network request
 * or a native broken-image icon; local and `data:` images are untouched.
 */
function degradeRemoteImages(doc: Document, notice: string): void {
  for (const img of Array.from(doc.body.querySelectorAll<HTMLImageElement>("img[src]"))) {
    const src = (img.getAttribute("src") ?? "").trim();
    if (!CSP_BLOCKED_IMAGE_SRC_RE.test(src)) continue;
    if (replaceShieldsBadgeImage(img, doc)) continue;
    const placeholder = doc.createElement("span");
    placeholder.className = "adoc-remote-image-placeholder";
    placeholder.setAttribute("data-testid", "adoc-remote-image-placeholder");
    placeholder.setAttribute("data-remote-src", src);
    const alt = doc.createElement("span");
    alt.className = "adoc-remote-image-alt";
    alt.textContent = img.getAttribute("alt")?.trim() || "image";
    const note = doc.createElement("span");
    note.className = "adoc-remote-image-note";
    note.textContent = notice;
    placeholder.append(alt, note);
    img.replaceWith(placeholder);
  }
}

/**
 * #387: Asciidoctor emits `[source,query]` as a listing block with
 * `<code class="language-query" data-lang="query">`. Rewrite it into the same
 * `.geode-query[data-query]` placeholder that `core/markdown.ts` emits for
 * ```` ```query ```` fences, so the shared `hydrateEmbeds` query pass fills it
 * with live search results (and keeps the source as a readable fallback).
 */
function convertQueryBlocks(doc: Document): void {
  for (const code of Array.from(
    doc.body.querySelectorAll<HTMLElement>('code.language-query, code[data-lang="query"]'),
  )) {
    const pre = code.closest("pre");
    const host = pre?.closest(".listingblock") ?? pre ?? code;
    const query = code.textContent ?? "";
    const placeholder = doc.createElement("div");
    placeholder.className = "geode-query";
    placeholder.setAttribute("data-query", query);
    const source = doc.createElement("pre");
    source.className = "geode-query-source";
    const fallback = doc.createElement("code");
    fallback.textContent = query;
    source.appendChild(fallback);
    placeholder.appendChild(source);
    host.replaceWith(placeholder);
  }
}

/**
 * Sanitize Asciidoctor output with the shared DOMPurify policy, then rewrite
 * vault-local xrefs and `#387` query blocks on the resulting DOM (never on the
 * raw string). Exported for the issue #31 regression suite.
 */
export function sanitizeAsciiDocHtml(html: string, options: SanitizeOptions = {}): string {
  if (typeof window === "undefined" || typeof DOMParser === "undefined") {
    throw new Error("AsciiDoc preview sanitization requires a DOM environment");
  }
  const clean = sanitizeHtml(html, { restrict: options.restrict });
  const doc = new DOMParser().parseFromString(clean, "text/html");
  convertQueryBlocks(doc);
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
  if (options.degradeRemoteImages !== false) {
    const notice =
      options.remoteImageNotice ??
      (locale.get() === "zh" ? "外链图片未加载" : "External image not loaded");
    degradeRemoteImages(doc, notice);
  }
  return doc.body.innerHTML;
}

export interface AsciiDocPreviewResult {
  html: string;
  checklistMarkers: ChecklistMarker[];
  /** conversion + post-processing time, for the perf probe */
  elapsedMs: number;
  /** A6: warnings collected while pre-expanding includes; the reading view
   *  renders them through `IncludeWarningBar` above the preview. */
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
  /** Override the admonition caption locale; defaults to the current UI locale. */
  captionLocale?: AdocCaptionLocale;
  /** Degrade CSP-blocked remote images into placeholders (default true). */
  degradeRemoteImages?: boolean;
  /** Issue #477: merge whitelisted document-header render attributes
   *  (`:toc:`, `:sectnums:`, `:icons:`, `:stem:`, …) into the converter
   *  attributes. Defaults to the `adkm.asciidoctor.respectHeaderAttributes`
   *  setting (OFF — prior render output unchanged). */
  respectHeaderAttributes?: boolean;
}

/** Issue #277 P1: bounded LRU of sanitized HTML keyed by `cacheKey`, so
 *  switching between recently viewed notes avoids re-running Asciidoctor while
 *  memory stays bounded (both entry count and per-entry HTML size). */
export const PREVIEW_CACHE_LIMIT = 12;
const MAX_CACHED_HTML_CHARS = 512 * 1024;
const htmlCache = new Map<string, string>();

function getCachedHtml(key: string): string | undefined {
  const hit = htmlCache.get(key);
  if (hit === undefined) return undefined;
  // Refresh recency in insertion order (Map iterates oldest → newest).
  htmlCache.delete(key);
  htmlCache.set(key, hit);
  return hit;
}

function setCachedHtml(key: string, html: string): void {
  if (html.length > MAX_CACHED_HTML_CHARS) return;
  htmlCache.delete(key);
  htmlCache.set(key, html);
  while (htmlCache.size > PREVIEW_CACHE_LIMIT) {
    const oldest = htmlCache.keys().next().value;
    if (oldest === undefined) break;
    htmlCache.delete(oldest);
  }
}

/** Diagnostic / test surface for the bounded preview cache. */
export function getPreviewCacheStats(): { size: number; limit: number; keys: string[] } {
  return { size: htmlCache.size, limit: PREVIEW_CACHE_LIMIT, keys: [...htmlCache.keys()] };
}

/** Clear cached HTML (test isolation / memory reclaim on vault switch). */
export function clearPreviewCache(): void {
  htmlCache.clear();
}

// Bounded root preparation cache: stable IDs for unchanged root text, while
// includes are still read and expanded on every call before checking HTML.
let preparedRoot: { source: string; marked: ReturnType<typeof markChecklistSource> } | null = null;

/** Compact digest of the expanded source. The expansion already encodes which
 *  `files` were resolvable, so the vault path table never needs to be sorted and
 *  serialized into the cache key on every preview keystroke. Two 32-bit lanes +
 *  length make accidental key collisions negligible for a bounded HTML cache. */
function digestExpandedSource(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${text.length.toString(36)}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

/** Render one AsciiDoc source string into an HTML fragment for the reading view. */
export async function renderAsciiDocPreview(
  source: string,
  options: AsciiDocPreviewOptions = {},
): Promise<AsciiDocPreviewResult> {
  return renderAsciiDoc(source, options, true, options.degradeRemoteImages ?? true);
}

async function renderAsciiDoc(
  source: string,
  options: AsciiDocPreviewOptions,
  checklistControls: boolean,
  degradeRemoteImages = true,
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

  const captionLocale =
    options.captionLocale ?? resolveAdocCaptionLocale(locale.get());
  // Issue #477: opt-in document-header render attributes (default OFF). Only
  // whitelisted render attributes survive extraction; unsafe names such as
  // `:include-dir:` never reach the converter.
  const respectHeader =
    options.respectHeaderAttributes ?? respectHeaderAttributesSetting.get();
  const headerAttributes = respectHeader ? extractAdocHeaderAttributes(expanded) : {};
  const attributes = buildAdocAttributes(captionLocale, headerAttributes);

  // Cache key carries a digest of the expanded source (which already reflects
  // the vault path set), source path, warnings count, caption locale, and the
  // header render-attribute inputs. Without the path two different files could
  // share one fragment and show each other's partial content; locale changes
  // affect admonition captions; header attributes change toc/numbering/icons,
  // so they must not reuse a fragment rendered without them.
  const cacheKey = JSON.stringify({
    source: digestExpandedSource(expanded),
    path: options.path ?? null,
    warnings: warnings.length,
    restrict: options.restrict === true,
    captionLocale,
    respectHeaderAttributes: respectHeader,
    headerAttributes,
  });

  if (checklistControls && !options.skipCache) {
    const cached = getCachedHtml(cacheKey);
    if (cached !== undefined) {
      return { html: cached, elapsedMs: 0, warnings, checklistMarkers };
    }
  }
  // Issue #477: annotate `[plantuml…]` block styles outside verbatim blocks so
  // the converted listing carries the marker role (line count is unchanged).
  const convertSource = annotatePlantUmlBlocks(expanded);
  const t0 = performance.now();
  let raw: string;
  try {
    raw = options.forceInPage
      ? await convertInPage(convertSource, undefined, options.path, attributes)
      : await convertInWorker(convertSource, undefined, options.path, attributes);
  } catch {
    // Worker creation/module load can fail in restricted webviews; the preview
    // must still render (with the old thread profile) rather than show an error.
    raw = await convertInPage(convertSource, undefined, options.path, attributes);
  }
  // Issue #477: rewrite mermaid / KaTeX / PlantUML blocks into the shared
  // hydration placeholders after sanitization (DOM API only, no raw re-inject).
  const html = transformAdocRenderBlocks(
    sanitizeAsciiDocHtml(raw, {
      restrict: options.restrict === true,
      degradeRemoteImages,
    }),
  );
  if (checklistControls && !options.skipCache) {
    setCachedHtml(cacheKey, html);
  }
  return { html, elapsedMs: performance.now() - t0, warnings, checklistMarkers };
}

/**
 * Render one AsciiDoc source into a sanitized HTML fragment for EXPORT / print.
 * Reuses the preview's Worker→in-page fallback and sanitize pipeline (no second
 * converter), but always bypasses the preview's bounded LRU cache so a stale
 * fragment can never land in the exported file. Local image inlining and
 * application-link neutralization happen in the export layer after this returns.
 */
export async function renderAsciiDocForExport(
  source: string,
  options: {
    forceInPage?: boolean;
    restrict?: boolean;
    respectHeaderAttributes?: boolean;
  } = {},
): Promise<string> {
  // A11: the export/print path inherits the restricted-preview setting unless
  // the caller overrides it explicitly. It reuses the same converter +
  // sanitize pipeline as the preview (no second sanitizer).
  const restrict = options.restrict ?? restrictPassthroughSetting.get();
  // Export produces a standalone HTML file (no WebView CSP), so keep remote
  // image URLs intact there; only the in-app preview degrades them.
  const result = await renderAsciiDoc(
    source,
    { skipCache: true, ...options, restrict },
    false,
    false,
  );
  return result.html;
}

/** True once a pooled Worker lane for AsciiDoc conversion has been spawned.
 *  Exposed for the perf probe so an E2E case can prove which path ran. */
export function isAsciiDocWorkerActive(): boolean {
  return workerPool.hasActiveKind("adoc");
}

/** True when the path should use the AsciiDoc reading-view pipeline.
 *  Re-exported from the parser layer (issue #683) so preview callers keep
 *  their existing import path while the predicate has a single definition. */
export { isAsciiDocPath } from "./parsers/asciidoc";
