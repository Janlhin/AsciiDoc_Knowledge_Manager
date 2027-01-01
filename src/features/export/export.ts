/**
 * Note export (R7): active note → standalone HTML file, or the print dialog
 * (desktop WebView2 includes "Microsoft Print to PDF" — that IS the PDF path,
 * no extra dependency).
 *
 * The exported document is fully self-contained: inline <style> from
 * export.scss (light, print-friendly, theme-independent), no scripts —
 * wikilinks become non-navigating styled text (href="#").
 */
import type { DocumentManager } from "@core/documents";
import type { MetadataIndex } from "@core/metadata";
import type { Workspace } from "@core/workspace";
import type { Vault } from "@core/vault";
import { hydrateEmbeds } from "@core/embeds";
import { saveTextFile } from "@core/export";
import { t } from "@core/i18n";
import { mimeForPath, renderMarkdownToHtml } from "@core/markdown";
import { strictLineBreaks } from "@core/appearance";
import { isAsciiDocPath, renderAsciiDocForExport } from "@core/asciidoctorPreview";
import { isRstDjotPath, renderRstDjotPreview } from "@core/rstDjotPreview";
import { joinVaultPath } from "@core/docsAsCode";
import exportCss from "./export.scss?raw";
import "./notice.scss";

/** How long the print root may outlive a print dialog whose `afterprint`
 *  never fires (stubbed print in browser E2E, odd WebView behavior). */
const PRINT_CLEANUP_TIMEOUT_MS = 120_000;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Slice of the app the export/print pipeline needs. The registrar keeps this
 * narrow contract so the PluginManager AppHandle satisfies it without a cast;
 * the pure render/export functions never touch plugins, events or the compat
 * surface.
 */
export interface ExportDeps {
  vault: Vault;
  metadata: MetadataIndex;
  workspace: Workspace;
  documents: DocumentManager;
}

/** The export is a read-only document — render every task checkbox disabled.
 *  Matches the exact markup core/markdown.ts emits for task list items. */
function disableTaskCheckboxes(bodyHtml: string): string {
  return bodyHtml.replaceAll('class="task-checkbox"', 'class="task-checkbox" disabled');
}

/**
 * Uint8Array → base64 in fixed-size chunks: spreading a whole image into
 * String.fromCharCode would blow the argument limit / call stack on large
 * files, and this must work in both the browser and the Tauri WebView.
 */
const BASE64_CHUNK = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return btoa(binary);
}

/**
 * Inline every embed (R12): images become `data:` URIs (the exported file is
 * self-contained — blob: URLs would dangle), `![[note]]` placeholders are
 * expanded by the core hydration engine. Runs on a DETACHED container so the
 * live DOM never sees intermediate states. Core hydrateEmbeds never throws;
 * a single readBinary failure only marks that img `.geode-embed-failed`.
 */
async function inlineEmbeds(app: ExportDeps, notePath: string, bodyHtml: string): Promise<string> {
  const container = document.createElement("div");
  container.innerHTML = bodyHtml;
  await hydrateEmbeds(container, {
    vault: app.vault,
    metadata: app.metadata,
    imageSrc: async (p: string) => {
      // R26: shared core MIME map (covers image + audio + video + pdf). Media
      // embeds inline as data: URIs too — self-contained but bulky (gap noted).
      const bytes = await app.vault.readBinary(p);
      return `data:${mimeForPath(p)};base64,${bytesToBase64(bytes)}`;
    },
    ancestors: new Set([notePath]),
    // R18: exported/printed documents are self-contained — MathML output needs
    // no KaTeX CSS or fonts. Both the HTML export and the print (PDF) path
    // render through this single inlineEmbeds call site (via renderActiveNote).
    mathOutput: "mathml",
    // R19: exported/printed documents are always light (export.scss is a
    // self-contained light palette), so diagrams must not follow the app
    // theme. Same single call site keeps both paths in sync.
    mermaidTheme: "default",
  });
  return container.innerHTML;
}

/** "folder/Note.md" → "Note" — display title / suggested file basename.
 *  Strips any supported document extension. */
export function noteTitle(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.replace(/\.(md|adoc|rst|djot)$/i, "");
}

/** External / inert image schemes that must never be resolved against the vault. */
const EXTERNAL_IMG_SRC = /^(data:|https?:|mailto:|blob:|ftp:|#)/i;

/** Flag an image whose local bytes could not be read: keep its alt text visible
 *  (never silently drop the figure) and mark it with the shared failed-embed
 *  class so the export stylesheet renders a visible placeholder. */
function markImageFailed(img: HTMLImageElement): void {
  img.classList.add("geode-embed-failed");
  if (!img.getAttribute("alt")) img.setAttribute("alt", "image");
}

/**
 * A1: inline local `image::` references emitted by Asciidoctor as plain
 * `<img src="...">`. Unlike the Markdown embed pipeline this does NOT consume
 * the `geode-embed` placeholder contract — it walks the sanitized DOM directly.
 * Remote / data: / anchor sources are left untouched; a missing or unreadable
 * local image keeps its alt text and gets a failed-placeholder class instead of
 * vanishing. Runs on a detached container.
 */
export async function inlineAdocImages(app: ExportDeps, notePath: string, bodyHtml: string): Promise<string> {
  const container = document.createElement("div");
  container.innerHTML = bodyHtml;
  const baseDir = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
  for (const img of Array.from(container.querySelectorAll<HTMLImageElement>("img[src]"))) {
    const src = (img.getAttribute("src") ?? "").trim();
    if (src === "" || EXTERNAL_IMG_SRC.test(src)) continue;
    const rel = src.replace(/^\//, "");
    const joined = joinVaultPath(baseDir, rel);
    const resolved =
      app.metadata.resolveAttachment(rel, notePath) ??
      (app.vault.fileExists(joined) ? joined : null);
    if (resolved === null) {
      markImageFailed(img);
      continue;
    }
    try {
      const bytes = await app.vault.readBinary(resolved);
      img.setAttribute("src", `data:${mimeForPath(resolved)};base64,${bytesToBase64(bytes)}`);
    } catch (err) {
      console.warn("[export] adoc image read failed", resolved, err);
      markImageFailed(img);
    }
  }
  return container.innerHTML;
}

/**
 * A1: the exported/printed document is read-only. The preview keeps
 * `a.internal-link[data-target]` clickable for in-app navigation; here those
 * anchors are neutralized — the in-app target is stripped, the href pinned to an
 * inert fragment, and pointer events disabled so the export never shows a link
 * that looks clickable but does nothing. Intra-page `#anchor` links and external
 * URLs (left as plain anchors by the sanitizer) are untouched.
 */
export function stripAppLinks(bodyHtml: string): string {
  const container = document.createElement("div");
  container.innerHTML = bodyHtml;
  for (const anchor of Array.from(container.querySelectorAll<HTMLAnchorElement>("a.internal-link"))) {
    anchor.removeAttribute("data-target");
    anchor.removeAttribute("data-subpath");
    anchor.setAttribute("href", "#");
    anchor.classList.add("geode-export-inert");
  }
  return container.innerHTML;
}

export interface StandaloneHtmlOptions {
  title: string;
  bodyHtml: string;
}

/**
 * Wrap rendered note HTML in a complete standalone document: title, charset,
 * inline <style> (export.scss via Vite `?raw`), disabled task checkboxes.
 */
export function buildStandaloneHtml({ title, bodyHtml }: StandaloneHtmlOptions): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${exportCss}
</style>
</head>
<body class="geode-export">
<article class="geode-export-body">
${disableTaskCheckboxes(bodyHtml)}
</article>
</body>
</html>
`;
}

/** Render the active note for export. Returns null when no file is active
 *  (commands are `available`-guarded, but a race is still possible). */
export async function renderActiveNote(
  app: ExportDeps,
): Promise<{ title: string; bodyHtml: string } | null> {
  const path = app.workspace.getActiveFile();
  if (path === null) return null;
  // the live document buffer first: vault.read returns the last SAVED content,
  // and the 600ms save debounce means an export right after typing would
  // silently miss the latest edits
  const content = app.documents.get(path)?.getText() ?? (await app.vault.read(path));
  let bodyHtml: string;
  if (isRstDjotPath(path)) {
    // Optional formats share their parser with the reading view, then go
    // through the same read-only link neutralization as the other exports.
    bodyHtml = stripAppLinks(
      renderRstDjotPreview(content, path, (target) =>
        app.metadata.resolveMarkdownLink(target, path),
      ),
    );
  } else if (isAsciiDocPath(path)) {
    // A1: `.adoc` renders through the AsciiDoc pipeline (shared with the preview,
    // bypassing its cache), then local images are inlined and in-app links are
    // neutralized for the read-only exported document.
    const adocHtml = await renderAsciiDocForExport(content);
    // Issue #477: hydrate the AsciiDoc render-tier placeholders (mermaid SVG,
    // KaTeX → MathML) with the same shared engine the Markdown export uses, so
    // exported diagrams/math are self-contained too. PlantUML placeholders stay
    // as readable source (no network render in export).
    const hydrated = await inlineEmbeds(app, path, adocHtml);
    bodyHtml = stripAppLinks(await inlineAdocImages(app, path, hydrated));
  } else {
    // image embeds render as src-less <img class="geode-embed"> placeholders and
    // ![[note]] as empty spans (noteEmbeds) — both filled by inlineEmbeds below,
    // BEFORE the document is assembled/printed
    const rendered = renderMarkdownToHtml(
      content,
      (target) => app.metadata.resolveLink(target, path),
      {
        resolveEmbed: (target) => app.metadata.resolveAttachment(target, path),
        noteEmbeds: true,
        strictLineBreaks: strictLineBreaks.get(),
      },
    );
    bodyHtml = await inlineEmbeds(app, path, rendered);
  }
  return { title: noteTitle(path), bodyHtml };
}

/** Transient feedback toast — export results must be visible to the user
 *  (a failed disk write would otherwise die as an unhandled rejection). */
function showExportNotice(message: string, isError = false): void {
  document.querySelector(".export-notice")?.remove();
  const el = document.createElement("div");
  el.className = isError ? "export-notice is-error" : "export-notice";
  el.textContent = message;
  el.setAttribute("data-testid", "export-notice");
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), isError ? 8000 : 4000);
}

/** Export the active note as a standalone HTML file via the save dialog
 *  (desktop) or a download (browser). Never rejects — failures surface as a
 *  visible notice (callers fire-and-forget from command callbacks). */
export async function exportActiveNoteHtml(app: ExportDeps): Promise<void> {
  try {
    const note = await renderActiveNote(app);
    if (!note) return;
    const html = buildStandaloneHtml(note);
    const result = await saveTextFile(html, {
      suggestedName: `${note.title}.html`,
      filterName: "HTML",
      extensions: ["html"],
    });
    if (result === "saved") showExportNotice(t("export.success", { name: `${note.title}.html` }));
  } catch (err) {
    console.error("[export] HTML export failed", err);
    showExportNotice(t("export.failed", { error: String(err) }), true);
  }
}

/**
 * Print the active note (PDF export path): the rendered note goes into a
 * `#geode-print-root` appended to <body>; `@media print` hides `#root` and
 * shows only the print root; cleanup on `afterprint` plus a safety timeout.
 * `window.__geodeLastPrintHtml` is a dev/E2E probe set before `window.print()`
 * (browser E2E may stub `print`, so `afterprint` is not guaranteed).
 */
/** The pending print's cleanup — a second print must settle the first one
 *  (listener, timer, title restore), not just remove its DOM. */
let pendingPrintCleanup: (() => void) | null = null;

export async function printActiveNote(app: ExportDeps): Promise<void> {
  let note: { title: string; bodyHtml: string } | null;
  try {
    note = await renderActiveNote(app);
  } catch (err) {
    console.error("[export] print render failed", err);
    showExportNotice(t("export.printFailed", { error: String(err) }), true);
    return;
  }
  if (!note) return;

  // settle a previous print that never cleaned up (afterprint not guaranteed):
  // restores document.title and unhooks its listener/timer, then DOM fallback
  pendingPrintCleanup?.();
  document.getElementById("geode-print-root")?.remove();
  document.getElementById("geode-print-style")?.remove();

  const style = document.createElement("style");
  style.id = "geode-print-style";
  style.textContent = `${exportCss}
@media screen {
  #geode-print-root { display: none; }
}
@media print {
  #root { display: none !important; }
  #geode-print-root { display: block; }
  /* R19: a concurrently hydrating preview may have mermaid's temp render
     container (div#d<render-id>, appended to <body>) alive at print time —
     keep the stray half-rendered diagram out of the printed pages */
  body > div[id^="dgeode-mermaid-"] { display: none !important; }
}
`;
  const printRoot = document.createElement("div");
  printRoot.id = "geode-print-root";
  printRoot.className = "geode-export";
  const body = document.createElement("article");
  body.className = "geode-export-body";
  body.innerHTML = disableTaskCheckboxes(note.bodyHtml);
  printRoot.appendChild(body);

  document.head.appendChild(style);
  document.body.appendChild(printRoot);

  // the printed document's header/footer + suggested PDF name use the title
  const previousTitle = document.title;
  document.title = note.title;

  let timer = 0;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (pendingPrintCleanup === cleanup) pendingPrintCleanup = null;
    window.removeEventListener("afterprint", cleanup);
    window.clearTimeout(timer);
    printRoot.remove();
    style.remove();
    document.title = previousTitle;
  };
  pendingPrintCleanup = cleanup;
  window.addEventListener("afterprint", cleanup);
  timer = window.setTimeout(cleanup, PRINT_CLEANUP_TIMEOUT_MS);

  (window as unknown as { __geodeLastPrintHtml?: string }).__geodeLastPrintHtml =
    buildStandaloneHtml(note);
  window.print();
}
