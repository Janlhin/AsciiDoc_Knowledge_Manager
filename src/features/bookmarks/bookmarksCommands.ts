/**
 * Issue #70 — the bookmarks feature owns its command contribution.
 *
 * Every command id (`bookmarks:bookmark-file`, `bookmarks:bookmark-heading`,
 * `bookmarks:bookmark-block`, `bookmarks:unbookmark`, `bookmarks:bookmark-all-tabs`,
 * `bookmarks:bookmark-search`, `bookmarks:read-later`, `bookmarks:show`) and its `available` condition is
 * unchanged; only the owner moved from App.tsx's shared core-command effect to
 * this registrar, called by the `bookmarks` builtin plugin's onload. The
 * registrar is shared-shape: a full GeodeApp and the PluginManager AppHandle
 * both satisfy it, so the plugin can register without a cast. The AppHandle
 * Proxy tracks every disposer, so disable() unregisters the commands and
 * repeated enable/disable cannot duplicate an id.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { bookmarks } from "@core/bookmarks";
import { allTabs } from "@core/workspace";

export type BookmarksCommandsApp = Pick<
  GeodeApp,
  "workspace" | "metadata" | "documents" | "commands"
>;

/**
 * Transient command toast — mirrors the App-level `command-notice` pill. A
 * separate local copy keeps it independent of other feature toasts.
 */
function showCommandNotice(message: string): void {
  document.querySelector("[data-testid='command-notice']")?.remove();
  const el = document.createElement("div");
  el.className = "command-notice";
  el.textContent = message;
  el.setAttribute("data-testid", "command-notice");
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 3000);
}

/** The active-file editor's path + parsed metadata + cursor offset, or null
 *  when there is no active editor file or no metadata (R27 shared preamble for
 *  the bookmark-heading / bookmark-block commands). */
function cursorContext(app: BookmarksCommandsApp) {
  const active = app.documents.getActiveView();
  if (!active || active.path !== app.workspace.getActiveFile()) return null;
  const meta = app.metadata.getMetadata(active.path);
  if (!meta) return null;
  return { path: active.path, meta, cursor: active.view.state.selection.main.head };
}

/** The heading the editor cursor is currently under (R27 bookmark-heading):
 *  the last heading whose start offset is <= the cursor. Returns the path +
 *  Obsidian-shape subpath ("#" + heading text); null when unavailable. */
function headingUnderCursor(
  app: BookmarksCommandsApp,
): { path: string; subpath: string } | null {
  const ctx = cursorContext(app);
  if (!ctx || ctx.meta.headings.length === 0) return null;
  let hit: { text: string } | null = null;
  for (const h of ctx.meta.headings) {
    if (h.from <= ctx.cursor) hit = h;
    else break;
  }
  if (!hit) return null;
  return { path: ctx.path, subpath: `#${hit.text}` };
}

/** The block the editor cursor sits inside (R27 bookmark-block): a block whose
 *  span [from, to) contains the cursor. Only blocks that already carry a
 *  `^id` (indexed in metadata) qualify; the command is otherwise unavailable. */
function blockUnderCursor(
  app: BookmarksCommandsApp,
): { path: string; subpath: string } | null {
  const ctx = cursorContext(app);
  if (!ctx || ctx.meta.blocks.length === 0) return null;
  const hit = ctx.meta.blocks.find(
    (b) => b.from <= ctx.cursor && ctx.cursor <= b.to,
  );
  if (!hit) return null;
  return { path: ctx.path, subpath: `#^${hit.id}` };
}

/**
 * Register the bookmarks command set. Returns disposers; the plugin's AppHandle
 * Proxy tracks them, so disable() unregisters every command and a repeated
 * enable() cannot duplicate an id.
 */
export function registerBookmarksCommands(
  app: BookmarksCommandsApp,
): Array<() => void> {
  const { workspace, commands } = app;
  return [
    commands.register({
      id: "bookmarks:bookmark-file",
      // label flips so the palette/hotkey shows the right verb for the state
      name: () => {
        const p = workspace.getActiveFile();
        return p && bookmarks.isFileBookmarked(p)
          ? t("cmd.unbookmarkFile")
          : t("cmd.bookmarkFile");
      },
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const p = workspace.getActiveFile();
        if (p) void bookmarks.toggleFile(p);
      },
    }),
    commands.register({
      id: "bookmarks:bookmark-heading",
      name: () => t("cmd.bookmarkHeading"),
      available: () => headingUnderCursor(app) !== null,
      callback: () => {
        const h = headingUnderCursor(app);
        // subpath stored Obsidian-shape (leading "#"); navigation strips it
        if (h) void bookmarks.add({ type: "heading", path: h.path, subpath: h.subpath, ctime: Date.now() });
      },
    }),
    commands.register({
      id: "bookmarks:bookmark-block",
      name: () => t("cmd.bookmarkBlock"),
      available: () => blockUnderCursor(app) !== null,
      callback: () => {
        const b = blockUnderCursor(app);
        if (b) void bookmarks.add({ type: "block", path: b.path, subpath: b.subpath, ctime: Date.now() });
      },
    }),
    commands.register({
      // R193: Obsidian bookmarks:unbookmark — a dedicated REMOVE (≠ the toggle above),
      // only available when the active file is bookmarked. Reuses toggleFile (which
      // removes when present), so it never accidentally adds.
      id: "bookmarks:unbookmark",
      name: () => t("cmd.unbookmarkFile"),
      available: () => {
        const p = workspace.getActiveFile();
        return p !== null && bookmarks.isFileBookmarked(p);
      },
      callback: () => {
        const p = workspace.getActiveFile();
        if (p && bookmarks.isFileBookmarked(p)) void bookmarks.toggleFile(p);
      },
    }),
    commands.register({
      // R193: Obsidian bookmarks:bookmark-all-tabs — bookmark every open file-backed tab.
      // bookmarks.add is idempotent (already-present files no-op), so re-running is safe.
      id: "bookmarks:bookmark-all-tabs",
      name: () => t("cmd.bookmarkAllTabs"),
      callback: () => {
        const paths = [
          ...new Set(
            allTabs(workspace.state.get().root)
              .map((tb) => tb.filePath)
              .filter((p): p is string => p !== null),
          ),
        ];
        void (async () => {
          for (const p of paths) await bookmarks.add({ type: "file", path: p, ctime: Date.now() });
        })();
      },
    }),
    commands.register({
      // R239: Obsidian bookmarks:bookmark-search — bookmark the current search query.
      // SearchPanel mirrors its live query into workspace.currentSearchQuery.
      id: "bookmarks:bookmark-search",
      name: () => t("cmd.bookmarkSearch"),
      callback: () => {
        const query = workspace.currentSearchQuery.get().trim();
        if (!query) {
          showCommandNotice(t("bookmarks.noSearchToBookmark"));
          return;
        }
        void bookmarks.add({ type: "search", query, ctime: Date.now() });
        showCommandNotice(t("bookmarks.searchBookmarked"));
      },
    }),
    commands.register({
      // Issue #481: read-later — queue the active note (or the heading under the
      // cursor when the editor is focused) into the 稍后阅读 group.
      id: "bookmarks:read-later",
      name: () => t("cmd.readLater"),
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const p = workspace.getActiveFile();
        if (!p) return;
        const heading = headingUnderCursor(app);
        const now = Date.now();
        void bookmarks.addToReadLater(
          heading !== null
            ? { type: "heading", path: heading.path, subpath: heading.subpath, ctime: now }
            : { type: "file", path: p, ctime: now },
        );
        showCommandNotice(t("bookmarks.readLaterAdded"));
      },
    }),
    commands.register({
      id: "bookmarks:show",
      name: () => t("cmd.showBookmarks"),
      callback: () => workspace.setLeftPanel("bookmarks"),
    }),
  ];
}
