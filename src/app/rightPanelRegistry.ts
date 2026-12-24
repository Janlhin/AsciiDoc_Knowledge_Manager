/**
 * Issue #70 — right-sidebar panel ↔ builtin-plugin wiring for the four
 * right-panel plugins (tags / outgoing-links / outline / backlinks).
 *
 * The shell hides a disabled plugin's tab and degrades the persisted panel to
 * another still-available one. This module is pure so the fallback decision is
 * unit-testable without rendering the App.
 */

/** Right-sidebar panel id → plugin id, covering only the four pluginified panels. */
export const RIGHT_PANEL_PLUGIN: Readonly<Record<string, string>> = {
  backlinks: "backlinks",
  outgoinglinks: "outgoing-links",
  outline: "outline",
  tags: "tags",
};

/** Deterministic fallback order when the persisted panel belongs to a disabled plugin. */
export const RIGHT_PANEL_FALLBACK_ORDER: readonly string[] = [
  "backlinks",
  "outgoinglinks",
  "outline",
  "tags",
  "footnotes",
  "allproperties",
  "fileproperties",
  "calendar",
  "ai",
];

/** Builtin right-panel ids recognized by the shell (the non-owned panels included). */
const KNOWN_BUILTIN_PANELS: ReadonlySet<string> = new Set([
  "outline",
  "outgoinglinks",
  "footnotes",
  "allproperties",
  "fileproperties",
  "tags",
  "calendar",
  "ai",
  "backlinks",
]);

/** Is this panel owned by one of the four #70 right-panel plugins? */
export function isPluginOwnedRightPanel(panelId: string): boolean {
  return panelId in RIGHT_PANEL_PLUGIN;
}

/**
 * Is the panel still visible? Panels owned by a non-registered plugin count as
 * unavailable only while that plugin is disabled; every other panel stays shell-owned.
 */
export function isPanelAvailable(
  panelId: string,
  isEnabled: (pluginId: string) => boolean,
): boolean {
  const pluginId = RIGHT_PANEL_PLUGIN[panelId];
  return pluginId === undefined || isEnabled(pluginId);
}

/**
 * Resolve the panel to actually render/select.
 * - A compat-contributed panel whose id matches the persisted id wins.
 * - A known non-owned persisted panel keeps its current value.
 * - An unknown persisted id or a disabled plugin-owned panel falls back to the
 *   first still-available panel in RIGHT_PANEL_FALLBACK_ORDER; returns null when
 *   no panel is available.
 */
export function resolveRightPanel(
  persisted: string,
  contributed: ReadonlyArray<{ id: string }>,
  isEnabled: (pluginId: string) => boolean,
): string | null {
  const contributedHit = contributed.find((p) => p.id === persisted);
  if (contributedHit) return contributedHit.id;

  const ownedPlugin = RIGHT_PANEL_PLUGIN[persisted];
  if (ownedPlugin === undefined) {
    if (KNOWN_BUILTIN_PANELS.has(persisted)) return persisted;
  } else if (isEnabled(ownedPlugin)) {
    return persisted;
  }

  return (
    RIGHT_PANEL_FALLBACK_ORDER.find((id) => isPanelAvailable(id, isEnabled)) ?? null
  );
}
