/**
 * T-067 (ADKM L3, D-17 / D-040): click-to-navigate for AsciiDoc xref macros in
 * source mode.
 *
 * Reuses the existing vault resolution + navigation APIs:
 * - `metadata.resolveMarkdownLink` / `resolveLink` map the target to a vault path
 *   (same routing the index/backlinks use for adoc links);
 * - `workspace.openFile` opens the tab; `workspace.requestReveal` scrolls to the
 *   subpath span. Anchor fallback is a plain-text regex scan (`findAnchorOffset`)
 *   — there is no AsciiDoc syntax tree on the editor side, and this does not
 *   pretend otherwise.
 *
 * A target that does not resolve degrades visibly: no navigation, no note
 * creation, a transient notice pill. External schemes are left to the default
 * webview behaviour (handler bails without preventDefault).
 */
import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { GeodeApp } from "@app/AppContext";
import { adocXrefOpenMode, type AdocXrefOpenMode } from "@core/appearance";
import { openAdocWindow, type AdocWindowHost } from "@core/adocWindow";
import { t } from "@core/i18n";
import { findAnchorOffset, findXrefAt, type AdocXrefRef } from "./asciidocLanguage";

/** xref macro + `<<…>>` short ref (link: macro is highlighted but not a click target here). */
const XREF_DECO_RE = /xref:[^\[\s]+\[[^\]]*\]|<<[^<>\n]+>>/g;

export type AdocXrefOutcome = "opened" | "unresolved" | "external" | "empty";

/** Optional overrides for the window dispatch (used by unit tests / E2E probes). */
export interface AdocXrefDeps {
  openMode?: AdocXrefOpenMode;
  windowHost?: AdocWindowHost;
}

async function safeRead(app: GeodeApp, path: string): Promise<string | null> {
  try {
    return await app.vault.read(path);
  } catch (err) {
    console.error(`[editor] adoc xref: failed to read "${path}"`, err);
    return null;
  }
}

/** Resolve an adoc target to a vault path, mirroring the index's kind routing. */
function resolveTarget(app: GeodeApp, target: string, fromPath: string): string | null {
  return app.metadata.resolveMarkdownLink(target, fromPath) ?? app.metadata.resolveLink(target, fromPath);
}

interface ResolutionBucket {
  revision: number | undefined;
  entries: Map<string, string | null>;
}

const RESOLUTION_CACHE_LIMIT = 512;
/** Metadata resolution depends only on (metadata instance, revision, fromPath,
 *  target); decorations are rebuilt on every edit but must not re-resolve the
 *  same targets against an unchanged index. */
const resolutionCache = new WeakMap<object, ResolutionBucket>();

function cachedResolveTarget(app: GeodeApp, target: string, fromPath: string): string | null {
  const meta = app.metadata;
  const revision = meta.revision?.get();
  let bucket = resolutionCache.get(meta);
  if (!bucket || bucket.revision !== revision) {
    bucket = { revision, entries: new Map() };
    resolutionCache.set(meta, bucket);
  }
  const key = `${fromPath}\0${target}`;
  if (bucket.entries.has(key)) return bucket.entries.get(key) ?? null;
  const resolved = resolveTarget(app, target, fromPath);
  if (bucket.entries.size >= RESOLUTION_CACHE_LIMIT) {
    const oldest = bucket.entries.keys().next().value;
    if (oldest !== undefined) bucket.entries.delete(oldest);
  }
  bucket.entries.set(key, resolved);
  return resolved;
}

const DECO_CACHE_LIMIT = 512;
const decoCache = new Map<string, Decoration>();

/** Reuse mark decorations across edits instead of allocating new ones per xref. */
function xrefDecoration(
  resolved: boolean,
  target: string,
  subpath: string,
  external: boolean,
): Decoration {
  const key = `${external ? "1" : "0"}\0${resolved ? "1" : "0"}\0${target}\0${subpath}`;
  const cached = decoCache.get(key);
  if (cached) return cached;
  const deco = external
    ? Decoration.mark({
        class: "cm-wikilink",
        attributes: { "data-adoc-xref": "1", "data-external": "1" },
      })
    : Decoration.mark({
        class: resolved ? "cm-wikilink" : "cm-wikilink cm-wikilink-unresolved",
        attributes: {
          "data-adoc-xref": "1",
          "data-link-target": target,
          ...(subpath ? { "data-link-subpath": subpath } : {}),
        },
      });
  if (decoCache.size >= DECO_CACHE_LIMIT) {
    const oldest = decoCache.keys().next().value;
    if (oldest !== undefined) decoCache.delete(oldest);
  }
  decoCache.set(key, deco);
  return deco;
}

/**
 * A short target with no path syntax (`<<intro>>`, `xref:intro[]`) is a
 * candidate same-document anchor. Explicit file targets (`intro.adoc`,
 * `dir/intro.adoc`) and refs carrying a `#subpath` remain cross-file.
 */
function localAnchorTarget(ref: { target: string; subpath: string; external: boolean }): string | null {
  if (ref.external || ref.subpath) return null;
  const target = ref.target.trim();
  if (!target || /[\\/]/.test(target) || /\.[a-z0-9]+$/i.test(target)) return null;
  return target;
}

/**
 * One resolution decision shared by link styling and clicking. `source` is
 * the live editor document, so an unsaved anchor is treated the same in both.
 */
function isXrefResolved(app: GeodeApp, ref: AdocXrefRef, fromPath: string, source: string): boolean {
  if (ref.external) return true;
  if (!ref.target) return true; // `<<#anchor>>` stays in this file
  const anchor = localAnchorTarget(ref);
  if (anchor && findAnchorOffset(source, anchor) !== null) return true;
  return cachedResolveTarget(app, ref.target, fromPath) !== null;
}

function showUnresolvedNotice(target: string): void {
  document.querySelector("[data-testid='adoc-xref-notice']")?.remove();
  const el = document.createElement("div");
  // reuses the shared `.link-update-notice` pill styling (explorer.scss)
  el.className = "link-update-notice";
  el.textContent = t("editor.xrefUnresolved", { target });
  el.setAttribute("data-testid", "adoc-xref-notice");
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 4000);
}

/**
 * Reveal a subpath / AsciiDoc anchor inside an already-open target file.
 * Shared by the same-window xref path and the new-window startup / dedup path.
 */
export async function revealAdocAnchor(
  app: GeodeApp,
  path: string,
  subpath: string,
): Promise<boolean> {
  if (!subpath) return false;
  const span = app.metadata.resolveSubpath(path, subpath);
  if (span) {
    app.workspace.requestReveal(path, span.from, span.to);
    return true;
  }
  const content = await safeRead(app, path);
  const off = content !== null ? findAnchorOffset(content, subpath) : null;
  if (off !== null) {
    app.workspace.requestReveal(path, off, off);
    return true;
  }
  return false;
}

/**
 * Follow one resolved adoc xref reference. Never throws: resolution / read
 * failures fall back to "open the file without reveal" or the unresolved pill.
 *
 * `source` is the live editor document. Passing the same snapshot used for
 * decoration keeps an unsaved anchor from disagreeing with its link styling.
 *
 * Cross-file targets default to a dedicated window (#273); `same-window`
 * restores the original `openFile` overwrite behaviour. Outside Tauri (or on
 * any window-host error) the dispatch degrades to same-window.
 */
export async function openAdocXref(
  app: GeodeApp,
  ref: { target: string; subpath: string; external: boolean },
  fromPath: string,
  source = "",
  deps?: AdocXrefDeps,
): Promise<AdocXrefOutcome> {
  if (ref.external) return "external";
  if (!ref.target && !ref.subpath) return "empty";

  // Short same-document anchor (`<<intro>>` / `xref:intro[]`): check the live
  // editor document before falling back to file-name resolution.
  const anchor = localAnchorTarget(ref);
  if (anchor !== null) {
    const off = findAnchorOffset(source, anchor);
    if (off !== null) {
      app.workspace.requestReveal(fromPath, off, off);
      return "opened";
    }
  }

  // Intra-document anchor (`<<#anchor>>` / `xref:#anchor[]`): stay in this file.
  if (!ref.target) {
    const off = findAnchorOffset(source, ref.subpath);
    if (off !== null) {
      app.workspace.requestReveal(fromPath, off, off);
      return "opened";
    }
    const span = app.metadata.resolveSubpath(fromPath, ref.subpath);
    if (span) {
      app.workspace.requestReveal(fromPath, span.from, span.to);
      return "opened";
    }
    const content = await safeRead(app, fromPath);
    const diskOff = content !== null ? findAnchorOffset(content, ref.subpath) : null;
    if (diskOff !== null) app.workspace.requestReveal(fromPath, diskOff, diskOff);
    return "opened";
  }

  const resolved = cachedResolveTarget(app, ref.target, fromPath);
  if (!resolved) {
    showUnresolvedNotice(ref.target);
    return "unresolved";
  }

  const mode = deps?.openMode ?? adocXrefOpenMode.get();
  if (mode === "new-window") {
    const dispatched = await openAdocWindow(resolved, ref.subpath, deps?.windowHost);
    if (dispatched !== "unavailable") return "opened";
  }

  app.workspace.openFile(resolved);
  await revealAdocAnchor(app, resolved, ref.subpath);
  return "opened";
}

/**
 * Build the full mark set from the live document. Anchor existence is global:
 * editing an anchor can change the styling of a reference on another line, so
 * an incremental update is not enough — every edit rebuilds all marks.
 */
function buildDecorations(view: EditorView, app: GeodeApp, getPath: () => string): DecorationSet {
  const source = view.state.doc.toString();
  const path = getPath();
  const marks: Range<Decoration>[] = [];
  for (const m of source.matchAll(XREF_DECO_RE)) {
    const from = m.index ?? 0;
    const ref = findXrefAt(m[0], 0, Math.floor(m[0].length / 2));
    if (!ref) continue;
    if (ref.external) {
      marks.push(xrefDecoration(true, "", "", true).range(from, from + m[0].length));
      continue;
    }
    // Anchor existence stays live (an unsaved edit can rename an anchor on
    // another line), while cross-file metadata resolution is cached per revision.
    const resolved = isXrefResolved(app, ref, path, source);
    marks.push(
      xrefDecoration(resolved, ref.target, ref.subpath, false).range(from, from + m[0].length),
    );
  }
  return Decoration.set(marks, true);
}

/**
 * Decorate adoc xref refs as clickable marks. Resolved targets (including
 * same-document anchors present in the live buffer) use the wikilink accent
 * class; unresolved ones fall back to the unresolved color. Attributes carry
 * the target / subpath for the click handler.
 */
function adocXrefDecorations(app: GeodeApp, getPath: () => string): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, app, getPath);
      }
      update(update: ViewUpdate) {
        if (update.docChanged) this.decorations = buildDecorations(update.view, app, getPath);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

/** Ctrl/Cmd+Click an adoc xref mark → follow it (or show the unresolved pill). */
function adocXrefClickHandler(app: GeodeApp, getPath: () => string, deps?: AdocXrefDeps): Extension {
  return EditorView.domEventHandlers({
    mousedown: (event, view) => {
      if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return false;
      const el =
        event.target instanceof HTMLElement ? event.target.closest("[data-adoc-xref]") : null;
      if (!el) return false;
      const external = el.getAttribute("data-external") === "1";
      // External schemes: leave the event alone so the webview's default
      // navigation can handle it (no in-app resolution).
      if (external) return false;
      const target = el.getAttribute("data-link-target") ?? "";
      const subpath = el.getAttribute("data-link-subpath") ?? "";
      event.preventDefault();
      void openAdocXref(
        app,
        { target, subpath, external },
        getPath(),
        view.state.doc.toString(),
        deps,
      );
      return true;
    },
  });
}

/** Adoc-only editor slice: xref marks + click-to-navigate. Included only for `.adoc`. */
export function adocXrefExtensions(
  app: GeodeApp,
  getPath: () => string,
  deps?: AdocXrefDeps,
): Extension[] {
  return [adocXrefDecorations(app, getPath), adocXrefClickHandler(app, getPath, deps)];
}
