/**
 * Issue #70 — left-panel resolution for the file-explorer plugin lifecycle.
 *
 * The Explorer is a plugin-owned shell panel. When the plugin is disabled, the
 * persisted `ws.leftPanel` may still point at `"explorer"` (or be a stale/unknown
 * id that used to fall back to it). The shell must never mount the Explorer in
 * that state; it degrades to a deterministic always-available core panel.
 *
 * Left panels, in host order: a compat plugin-contributed panel (registered at
 * runtime), then the shell-hosted bookmarks / search panels, then the Explorer.
 * The bookmarks and search panels are not plugin-gated yet, so they are always
 * available; the terminal fallback is therefore the search panel.
 */
export type ResolvedLeftPanel = "compat" | "bookmarks" | "search" | "explorer";

/**
 * Resolve which left panel the shell should actually mount.
 *
 * @param persisted  `ws.leftPanel` persisted value.
 * @param compatPanelId  matching compat plugin-contributed panel id, if any.
 * @param explorerEnabled  whether the `file-explorer` plugin is enabled.
 */
export function resolveLeftPanel(
  persisted: string,
  compatPanelId: string | null,
  explorerEnabled: boolean,
): ResolvedLeftPanel {
  if (compatPanelId !== null) return "compat";
  if (persisted === "bookmarks") return "bookmarks";
  if (persisted === "search") return "search";
  if (explorerEnabled) return "explorer";
  return "search"; // explorer disabled or unregistered → deterministic fallback
}
