/**
 * Issue #70 — right-sidebar panel ↔ builtin-plugin wiring for the pluginified
 * right-panel features: tags / outgoing-links / outline / backlinks /
 * footnotes / properties (all + file) / ai / syntax-guide (#265).
 *
 * The shell hides a disabled plugin's tab and degrades the persisted panel to
 * another still-available one. This module is pure so the fallback decision is
 * unit-testable without rendering the App.
 */

/** Right-sidebar panel id → plugin id, covering every pluginified panel. */
export const RIGHT_PANEL_PLUGIN: Readonly<Record<string, string>> = {
  backlinks: "backlinks",
  outgoinglinks: "outgoing-links",
  outline: "outline",
  tags: "tags",
  footnotes: "footnotes",
  allproperties: "properties",
  fileproperties: "properties",
  ai: "ai",
  calendar: "daily-note",
  "syntax-guide": "syntax-guide",
  tts: "reader-tts",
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
  "ai",
  // Opt-in panels: ordered last so they are only chosen when every standard
  // panel above is unavailable (never ahead of the standard panels).
  "calendar",
  "tts",
  "syntax-guide",
];

/** Builtin right-panel ids recognized by the shell (the non-owned panels included). */
export const KNOWN_BUILTIN_PANELS: ReadonlySet<string> = new Set([
  "outline",
  "outgoinglinks",
  "footnotes",
  "allproperties",
  "fileproperties",
  "tags",
  "ai",
  "backlinks",
  "calendar",
  "syntax-guide",
  "tts",
  // Shell-owned panels (no plugin toggle); not in the fallback order so a
  // stale/unknown persisted id never auto-selects them.
  "recent",
  // ADR-004: vault tasks panel (shell-owned, selectable as default panel).
  "tasks",
]);

/** Is this panel owned by one of the #70 right-panel plugins? */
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

/** Panels that can be selected as the default right-sidebar panel right now:
 *  every known builtin panel whose owning plugin is enabled. Shell-owned panels
 *  that are not in the fallback order (e.g. `recent`) are appended last. */
export function selectableRightPanels(
  isEnabled: (pluginId: string) => boolean,
): readonly string[] {
  const ordered = RIGHT_PANEL_FALLBACK_ORDER.filter((id) => isPanelAvailable(id, isEnabled));
  const extras = [...KNOWN_BUILTIN_PANELS].filter(
    (id) => !RIGHT_PANEL_FALLBACK_ORDER.includes(id),
  );
  return [...ordered, ...extras];
}

/** Unique plugin ids that own right-sidebar panels, in display order.
 *  The sidebar settings list derives from this so it never duplicates a
 *  plugin's toggle or drifts from the shell's registry. */
export function rightPanelPluginIds(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const panelId of RIGHT_PANEL_FALLBACK_ORDER) {
    const pluginId = RIGHT_PANEL_PLUGIN[panelId];
    if (pluginId !== undefined && !seen.has(pluginId)) {
      seen.add(pluginId);
      out.push(pluginId);
    }
  }
  return out;
}
