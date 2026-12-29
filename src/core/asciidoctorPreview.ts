import { markChecklistSource, type ChecklistMarker } from "./adocChecklist";
import { sanitizeHtml } from "./htmlSanitize";
import { workerPool } from "./workers/workerPool";
import type { WorkerSpec } from "./workers/types";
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
  options?: AdocConvertOptions,
  baseDir?: string,
): Promise<string> {
  return workerPool.submit<string>({
    spec: adocWorkerSpec(),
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
  const mod = await loadInPageAsciidoctor();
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

/** Per-call sanitizer tuning. `restrict` tightens the allowlist for untrusted
 *  documents (see the restricted-passthrough pipeline); the default keeps the
 *  prior permissive posture so existing vaults render unchanged. */
export interface SanitizeOptions {
  restrict?: boolean;
}

/**
 * Sanitize Asciidoctor output with the shared DOMPurify policy, then rewrite
 * vault-local xrefs on the resulting DOM (never on the raw string).
 * Exported for the issue #31 regression suite.
 */
export function sanitizeAsciiDocHtml(html: string, options: SanitizeOptions = {}): string {
  if (typeof window === "undefined" || typeof DOMParser === "undefined") {
    throw new Error("AsciiDoc preview sanitization requires a DOM environment");
  }
  const clean = sanitizeHtml(html, { restrict: options.restrict });
  const doc = new DOMParser().parseFromString(clean, "text/html");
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

  if (checklistControls && !options.skipCache) {
    const cached = getCachedHtml(cacheKey);
    if (cached !== undefined) {
      return { html: cached, elapsedMs: 0, warnings, checklistMarkers };
    }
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
