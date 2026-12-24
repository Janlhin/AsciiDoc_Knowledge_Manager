/**
 * Issue #70 — left-panel resolution for the builtin plugin lifecycle.
 *
 * The Explorer and Bookmarks are plugin-owned shell panels. When the plugin is
 * disabled, the persisted `ws.leftPanel` may still point at its id (or be a
 * stale/unknown id that used to fall back to it). The shell must never mount a
 * disabled plugin's panel; it degrades to a deterministic always-available
 * core panel.
 *
 * Left panels, in host order: a compat plugin-contributed panel (registered at
 * runtime), then the shell-hosted search panel, then the Bookmarks panel owned
 * by the `bookmarks` plugin, then the Explorer owned by the `file-explorer`
 * plugin. The search panel is the terminal fallback.
 */
export type ResolvedLeftPanel = "compat" | "bookmarks" | "search" | "explorer";

/**
 * Resolve which left panel the shell should actually mount.
 *
 * @param persisted  `ws.leftPanel` persisted value.
 * @param compatPanelId  matching compat plugin-contributed panel id, if any.
 * @param bookmarksEnabled  whether the `bookmarks` plugin is enabled.
 * @param explorerEnabled  whether the `file-explorer` plugin is enabled.
 */
export function resolveLeftPanel(
  persisted: string,
  compatPanelId: string | null,
  bookmarksEnabled: boolean,
  explorerEnabled: boolean,
): ResolvedLeftPanel {
  if (compatPanelId !== null) return "compat";
  if (persisted === "bookmarks") return bookmarksEnabled ? "bookmarks" : "search";
  if (persisted === "search") return "search";
  if (explorerEnabled) return "explorer";
  return "search"; // plugin disabled or unregistered → deterministic fallback
}
