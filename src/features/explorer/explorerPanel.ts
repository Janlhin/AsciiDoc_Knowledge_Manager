/**
 * Issue #70 — left-panel resolution for the plugin-owned shell panels.
 *
 * The Explorer and the global search panel are plugin-owned shell panels. When
 * either plugin is disabled, the persisted `ws.leftPanel` may still point at
 * its panel (or be a stale/unknown id that used to fall back to it). The shell
 * must never mount that panel in that state; it degrades to the next available
 * panel in a deterministic order.
 *
 * Left panels, in host order: a compat plugin-contributed panel (registered at
 * runtime), then the shell-hosted bookmarks panel, then the search panel, then
 * the Explorer. The bookmarks panel is not plugin-gated yet (see #221), so it
 * stays always available. When both the search and Explorer panels are
 * unavailable, the resolver returns `null`: the shell renders a placeholder
 * instead of mounting any disabled plugin panel.
 *
 * Note: the bookmarks pluginification (parallel PR #221) also edits this
 * function; see the PR body for the merge order / conflict notes.
 */
export type ResolvedLeftPanel = "compat" | "bookmarks" | "review" | "search" | "explorer" | null;

/**
 * Resolve which left panel the shell should actually mount.
 *
 * @param persisted  `ws.leftPanel` persisted value.
 * @param compatPanelId  matching compat plugin-contributed panel id, if any.
 * @param explorerEnabled  whether the `file-explorer` plugin is enabled.
 * @param searchEnabled  whether the `search` plugin is enabled.
 */
export function resolveLeftPanel(
  persisted: string,
  compatPanelId: string | null,
  explorerEnabled: boolean,
  searchEnabled: boolean,
): ResolvedLeftPanel {
  if (compatPanelId !== null) return "compat";
  if (persisted === "bookmarks") return "bookmarks";
  // Issue #470: the review queue panel. Like bookmarks, App degrades the
  // persisted id to "search" when the `review` plugin is disabled, so this
  // branch only answers for a still-enabled panel and ignores search/explorer.
  if (persisted === "review") return "review";
  if (persisted === "search" && searchEnabled) return "search";
  if (persisted === "explorer" && explorerEnabled) return "explorer";
  // Persisted a disabled panel, or a stale/unknown id: degrade in the fixed
  // host order. Both unavailable → null, and the shell renders the placeholder.
  if (searchEnabled) return "search";
  if (explorerEnabled) return "explorer";
  return null;
}
