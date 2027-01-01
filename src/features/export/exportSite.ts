/**
 * #400 — batch HTML site package export.
 *
 * A folder or a search-result set is rendered through the SAME pipeline as the
 * single-note export (`renderNoteBody` in `./export`): N self-contained
 * standalone HTML pages, flat and collision-free, plus an `index.html`
 * directory page, all inside one ZIP saved through `saveBinaryFile`.
 *
 * - Read-only: only the live document buffer / vault text and (when images are
 *   included) attachment bytes are read; nothing in the vault is written.
 * - `includeImages` — false keeps attachments out of the package (no `data:`
 *   URIs; local images degrade to the dimmed placeholder), true inlines them
 *   for fully self-contained pages.
 * - `preserveInternalLinks` — true rewrites internal links between exported
 *   notes to `./<page>.html`; targets outside the package (and all internal
 *   links when false) stay inert `href="#"`, with `index.html` as the way in.
 *   Cross-format `xref:` / `[[...]]` links that do not resolve are inert too.
 * - A note that fails to render is reported per file (`failed`) and does not
 *   abort the rest of the package.
 */
import JSZip from "jszip";
import { t } from "@core/i18n";
import { saveBinaryFile } from "@core/export";
import { isIndexable, stripDocExtension } from "@core/parsers/indexable";
import { escapeHtml } from "@core/parsers/formatCommon";
import {
  buildStandaloneHtml,
  noteTitle,
  renderNoteBody,
  showExportNotice,
  type ExportDeps,
} from "./export";
import "./notice.scss";

/** One planned page of the site package. */
export interface SitePage {
  /** vault-relative note path */
  path: string;
  /** flat file name inside the ZIP, e.g. `Projects-Plan.html` */
  fileName: string;
  /** display title (note basename without document extension) */
  title: string;
}

export interface SiteExportOptions {
  /** inline local images/media as data: URIs (off = external-link placeholders) */
  includeImages: boolean;
  /** rewrite in-package internal links to relative `./<page>.html` */
  preserveInternalLinks: boolean;
}

export interface SiteExportResult {
  /** suggested ZIP file name derived from the package title */
  zipName: string;
  /** the generated ZIP bytes */
  bytes: Uint8Array;
  /** pages actually rendered into the archive (index.html excluded) */
  pages: SitePage[];
  /** note paths that failed to render — reported per file, export continued */
  failed: string[];
}

/** `index.html` belongs to the directory page; a note may never claim it. */
const RESERVED_PAGE_NAMES = ["index.html"] as const;

/** Flat, filesystem-safe page stem from a vault-relative note path. */
function sanitizePageStem(path: string): string {
  const stem = stripDocExtension(path)
    .replace(/^\/+/, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return stem === "" ? "note" : stem;
}

/**
 * Map note paths to flat page file names. Deterministic (sorted, deduped
 * input), collision-free (case-insensitive `-2`, `-3` suffixes) and keeps
 * `index.html` reserved for the directory page.
 */
export function planSitePages(paths: readonly string[]): SitePage[] {
  const notes = [...new Set(paths)].sort();
  const taken = new Set<string>(RESERVED_PAGE_NAMES);
  const pages: SitePage[] = [];
  for (const path of notes) {
    const stem = sanitizePageStem(path);
    let fileName = `${stem}.html`;
    let n = 2;
    while (taken.has(fileName.toLowerCase())) {
      fileName = `${stem}-${n}.html`;
      n += 1;
    }
    taken.add(fileName.toLowerCase());
    pages.push({ path, fileName, title: noteTitle(path) });
  }
  return pages;
}

/** `<title>`-safe ZIP archive name for the package. */
export function siteArchiveName(title: string): string {
  const clean = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return `${clean === "" ? "export-site" : clean}.zip`;
}

/** Relative href to a site page (`./` + minimally percent-encoded file name). */
function pageHref(fileName: string): string {
  return `./${encodeURIComponent(fileName)}`;
}

/** The `index.html` directory page: every exported note linked relatively. */
export function buildSiteIndexHtml(title: string, pages: readonly SitePage[]): string {
  const items = pages
    .map(
      (page) =>
        `<li><a href="${pageHref(page.fileName)}">${escapeHtml(page.title)}</a> <span class="geode-export-index-path">${escapeHtml(page.path)}</span></li>`,
    )
    .join("\n");
  const bodyHtml = `<nav class="geode-export-index">\n<h1 class="geode-export-index-title">${escapeHtml(title)}</h1>\n<ul>\n${items}\n</ul>\n</nav>`;
  return buildStandaloneHtml({ title, bodyHtml });
}

/**
 * Demote site links whose target page never made it into the archive (the
 * target note failed to render) back to the inert placeholder.
 */
function demoteDanglingSiteLinks(bodyHtml: string, files: ReadonlySet<string>): string {
  if (!bodyHtml.includes("geode-export-site-link")) return bodyHtml;
  const container = document.createElement("div");
  container.innerHTML = bodyHtml;
  for (const anchor of Array.from(container.querySelectorAll<HTMLAnchorElement>("a.geode-export-site-link"))) {
    const href = anchor.getAttribute("href") ?? "";
    let name = "";
    if (href.startsWith("./")) {
      try {
        name = decodeURIComponent(href.slice(2));
      } catch {
        name = "";
      }
    }
    if (files.has(name)) continue;
    anchor.setAttribute("href", "#");
    anchor.classList.remove("geode-export-site-link");
    anchor.classList.add("geode-export-inert");
  }
  return container.innerHTML;
}

/**
 * Build the site package in memory. Only reads from the vault. Notes that fail
 * to render land in `failed` (per-file report) and are left out of the ZIP and
 * the index page.
 */
export async function buildExportSite(
  app: ExportDeps,
  title: string,
  paths: readonly string[],
  options: SiteExportOptions,
): Promise<SiteExportResult> {
  const plan = planSitePages(paths.filter(isIndexable));
  const pageByPath = new Map(plan.map((page) => [page.path, page.fileName]));
  const siteLinks = options.preserveInternalLinks
    ? (resolved: string) => pageByPath.get(resolved) ?? null
    : ("inert" as const);

  const rendered: Array<{ page: SitePage; bodyHtml: string }> = [];
  const failed: string[] = [];
  for (const page of plan) {
    try {
      const bodyHtml = await renderNoteBody(app, page.path, {
        includeImages: options.includeImages,
        siteLinks,
      });
      rendered.push({ page, bodyHtml });
    } catch (err) {
      console.error("[export] site export: note failed", page.path, err);
      failed.push(page.path);
    }
  }

  const pages = rendered.map((r) => r.page);
  const okFiles = new Set(pages.map((page) => page.fileName));
  const zip = new JSZip();
  for (const { page, bodyHtml } of rendered) {
    const body = options.preserveInternalLinks ? demoteDanglingSiteLinks(bodyHtml, okFiles) : bodyHtml;
    zip.file(page.fileName, buildStandaloneHtml({ title: page.title, bodyHtml: body }));
  }
  zip.file("index.html", buildSiteIndexHtml(title, pages));
  const bytes = await zip.generateAsync({ type: "uint8array" });
  return { zipName: siteArchiveName(title), bytes, pages, failed };
}

/**
 * Export `paths` as an HTML site package via the save dialog (desktop) or a
 * download (browser). Never rejects — failures surface as a visible notice
 * (callers fire-and-forget from UI handlers).
 */
export async function exportNotesSite(
  app: ExportDeps,
  title: string,
  paths: readonly string[],
  options: SiteExportOptions,
): Promise<void> {
  try {
    if (!paths.some(isIndexable)) {
      showExportNotice(t("export.siteEmpty"), true);
      return;
    }
    const result = await buildExportSite(app, title, paths, options);
    if (result.pages.length === 0) {
      showExportNotice(t("export.siteAllFailed", { count: result.failed.length }), true);
      return;
    }
    const saved = await saveBinaryFile(result.bytes, {
      suggestedName: result.zipName,
      filterName: "ZIP",
      extensions: ["zip"],
      mime: "application/zip",
    });
    if (saved !== "saved") return;
    if (result.failed.length > 0) {
      showExportNotice(
        t("export.sitePartial", {
          name: result.zipName,
          count: result.pages.length,
          failed: result.failed.length,
        }),
        true,
      );
      return;
    }
    showExportNotice(t("export.siteSuccess", { name: result.zipName, count: result.pages.length }));
  } catch (err) {
    console.error("[export] site export failed", err);
    showExportNotice(t("export.failed", { error: String(err) }), true);
  }
}
