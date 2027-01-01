import type { I18nKey } from "@core/i18n";

/**
 * Issue #261 — Settings information architecture (scheme B: by user task).
 *
 * Seven single-purpose top-level groups, no cross-layer mixing:
 * editing & reading / appearance & display / files & links /
 * plugins & extensions / security & keys / backup / system.
 *
 * Every pre-existing section id keeps its `settings-nav-<id>` testid; legacy
 * ids that no longer have their own content page are redirected through
 * SECTION_ALIASES so `requestSettingsSection(id)` deep links keep working.
 */
export const SECTION_IDS = [
  "about",
  "editor",
  "files-and-links",
  "appearance",
  "sidebar",
  "startup",
  "backup",
  "hotkeys",
  "keychain",
  "ai",
  "doc-audit",
  "core-plugins",
  "plugins",
  "command-palette",
  "quick-switcher",
  "note-composer",
  "templates",
  "daily-notes",
  "unique-notes",
  "page-preview",
  "review",
] as const;

export type SectionId = (typeof SECTION_IDS)[number];

/** Legacy section id -> canonical section that now owns its content. */
export const SECTION_ALIASES: Readonly<Record<string, SectionId>> = {
  // CorePluginsSection was folded into the single plugin management page;
  // `core-plugins` deep links land on `plugins` instead of a duplicate page.
  "core-plugins": "plugins",
};

export const DEFAULT_SECTION: SectionId = "appearance";

/** Resolve any legacy / canonical section id (or unknown/empty handshake) safely. */
export function resolveSettingsSection(id: string | null | undefined): SectionId {
  if (id === null || id === undefined) return DEFAULT_SECTION;
  const alias = SECTION_ALIASES[id];
  if (alias !== undefined) return alias;
  return (SECTION_IDS as readonly string[]).includes(id) ? (id as SectionId) : DEFAULT_SECTION;
}

export interface SettingsNavItem {
  id: SectionId;
  labelKey: I18nKey;
  icon: string;
  /** Compatibility-only nav button (keeps its testid, hidden from the visual IA). */
  alias?: true;
}

export interface SettingsNavGroup {
  titleKey: I18nKey;
  testid: string;
  items: readonly SettingsNavItem[];
}

export const NAV_GROUPS: readonly SettingsNavGroup[] = [
  {
    titleKey: "settings.navGroup.editingAndReading",
    testid: "settings-navgroup-editing",
    items: [
      { id: "editor", labelKey: "settings.editorHeading", icon: "file-text" },
      { id: "note-composer", labelKey: "settings.section.noteComposer", icon: "files" },
      { id: "templates", labelKey: "settings.templates", icon: "file-text" },
      { id: "daily-notes", labelKey: "settings.dailyNotes", icon: "file-text" },
      { id: "unique-notes", labelKey: "settings.uniqueNotes", icon: "file-text" },
      { id: "page-preview", labelKey: "settings.pagePreviewHeading", icon: "file-text" },
      { id: "review", labelKey: "settings.section.review", icon: "calendar" },
    ],
  },
  {
    titleKey: "settings.navGroup.appearanceAndDisplay",
    testid: "settings-navgroup-appearance",
    items: [
      { id: "appearance", labelKey: "settings.section.appearance", icon: "sun" },
      { id: "sidebar", labelKey: "settings.section.sidebar", icon: "panel-right" },
    ],
  },
  {
    titleKey: "settings.filesAndLinks",
    testid: "settings-navgroup-files",
    items: [
      { id: "files-and-links", labelKey: "settings.filesAndLinks", icon: "file-text" },
    ],
  },
  {
    titleKey: "settings.navGroup.pluginsAndExtensions",
    testid: "settings-navgroup-plugins",
    items: [
      { id: "plugins", labelKey: "settings.section.pluginManagement", icon: "puzzle" },
      { id: "core-plugins", labelKey: "settings.section.corePlugins", icon: "puzzle", alias: true },
      { id: "command-palette", labelKey: "settings.section.commandPalette", icon: "pin" },
      { id: "quick-switcher", labelKey: "settings.section.quickSwitcher", icon: "search" },
      { id: "doc-audit", labelKey: "settings.section.docAudit", icon: "list" },
    ],
  },
  {
    titleKey: "settings.navGroup.securityAndKeys",
    testid: "settings-navgroup-security",
    items: [
      { id: "keychain", labelKey: "settings.section.keychain", icon: "key" },
      { id: "ai", labelKey: "settings.section.ai", icon: "sparkles" },
    ],
  },
  {
    titleKey: "settings.section.backup",
    testid: "settings-navgroup-backup",
    items: [
      { id: "backup", labelKey: "settings.section.backup", icon: "arrow-down-up" },
    ],
  },
  {
    titleKey: "settings.navGroup.system",
    testid: "settings-navgroup-system",
    items: [
      { id: "startup", labelKey: "settings.section.startup", icon: "clock" },
      { id: "hotkeys", labelKey: "settings.section.hotkeys", icon: "command" },
      { id: "about", labelKey: "settings.section.about", icon: "book-open" },
    ],
  },
];

/** Exactly one group owns each section id (derived from NAV_GROUPS). */
export const SECTION_GROUP: Readonly<Record<SectionId, string>> = NAV_GROUPS.reduce(
  (acc, group) => {
    for (const item of group.items) acc[item.id] = group.testid;
    return acc;
  },
  {} as Record<SectionId, string>,
);

/** Display controls consolidated under Appearance & display (issue #261). */
export const DISPLAY_SETTING_TESTIDS = [
  "settings-inline-title-toggle",
  "settings-line-numbers-toggle",
  "settings-readable-toggle",
  "settings-readable-width",
  "settings-detect-extensions-toggle",
  "settings-motion-intensity",
] as const;

/** Sidebar controls consolidated under their own Appearance & display section. */
export const SIDEBAR_SETTING_TESTIDS = [
  "settings-right-sidebar-toggle",
  "settings-default-right-panel",
  "settings-recent-files-window-days",
  "settings-sidebar-panel-list",
] as const;

/** Single core-plugin list container (merged into PluginsSection). */
export const CORE_PLUGIN_LIST_TESTID = "settings-core-plugin-list";
