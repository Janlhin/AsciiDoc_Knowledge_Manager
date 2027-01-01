import type { I18nKey } from "@core/i18n";

/**
 * Core-plugin row definitions, shared by the settings UI and PluginManager's
 * default-state reset. Kept out of SettingsModal.tsx so core never has to import
 * a React feature module (and so #70 can add more rows without touching core).
 *
 * `pluginId` is the ONLY field that wires a row to a real plugin toggle. Rows
 * without it remain non-operable (the #70 scope); `resetPluginIds` merely tells
 * the reset which compiled-in plugin id a row corresponds to, without enabling
 * its toggle.
 */
export type CorePluginRowDef = {
  id: string;
  nameKey: I18nKey;
  descKey: I18nKey;
  defaultEnabled: boolean;
  pluginId?: string;
  /** Additional compiled-in plugin ids restored by this row's defaultEnabled. */
  resetPluginIds?: string[];
  settingsSection?: string;
  /** Optional visible status note rendered beneath the row description. */
  noteKey?: I18nKey;
};

export const CORE_PLUGIN_ROWS: CorePluginRowDef[] = [
  {
    // #70 暂未插件化：ADKM 未实现白板（canvas）功能，仓内无对应代码。
    id: "canvas",
    nameKey: "settings.corePlugin.canvas",
    descKey: "settings.corePlugin.canvasDesc",
    defaultEnabled: false,
    noteKey: "settings.corePlugin.notImplemented",
  },
  {
    id: "note-composer",
    nameKey: "settings.section.noteComposer",
    descKey: "settings.corePlugin.noteComposerDesc",
    defaultEnabled: true,
    pluginId: "note-composer",
    settingsSection: "note-composer",
  },
  {
    id: "tags",
    nameKey: "settings.corePlugin.tags",
    descKey: "settings.corePlugin.tagsDesc",
    defaultEnabled: true,
    pluginId: "tags",
  },
  {
    id: "outgoing-links",
    nameKey: "cmdSource.outgoingLinks",
    descKey: "settings.corePlugin.outgoingLinksDesc",
    defaultEnabled: true,
    pluginId: "outgoing-links",
  },
  {
    id: "outline",
    nameKey: "cmdSource.outline",
    descKey: "settings.corePlugin.outlineDesc",
    defaultEnabled: true,
    pluginId: "outline",
  },
  {
    // #70 暂未插件化：ADKM 未实现发布服务（publish）集成，仓内无对应代码。
    id: "publish",
    nameKey: "settings.corePlugin.publish",
    descKey: "settings.corePlugin.publishDesc",
    defaultEnabled: false,
    noteKey: "settings.corePlugin.notImplemented",
  },
  {
    id: "backlinks",
    nameKey: "cmdSource.backlinks",
    descKey: "settings.corePlugin.backlinksDesc",
    defaultEnabled: true,
    pluginId: "backlinks",
    // compiled-in id differs from the row id; reset also restores the status-bar item
    resetPluginIds: ["backlink-count"],
  },
  {
    id: "footnotes",
    nameKey: "settings.corePlugin.footnotes",
    descKey: "settings.corePlugin.footnotesDesc",
    defaultEnabled: true,
    pluginId: "footnotes",
  },
  {
    id: "properties",
    nameKey: "settings.corePlugin.properties",
    descKey: "settings.corePlugin.propertiesDesc",
    defaultEnabled: true,
    // one plugin owns both the all-properties and file-properties panels.
    pluginId: "properties",
  },
  {
    id: "ai",
    nameKey: "settings.corePlugin.ai",
    descKey: "settings.corePlugin.aiDesc",
    defaultEnabled: true,
    pluginId: "ai",
    settingsSection: "ai",
  },
  {
    id: "workspaces",
    nameKey: "settings.corePlugin.workspaces",
    descKey: "settings.corePlugin.workspacesDesc",
    defaultEnabled: false,
    pluginId: "workspaces",
  },
  {
    id: "graph",
    nameKey: "cmdSource.graph",
    descKey: "settings.corePlugin.graphDesc",
    defaultEnabled: true,
    pluginId: "graph",
  },
  {
    id: "slides",
    nameKey: "cmdSource.slides",
    descKey: "settings.corePlugin.slidesDesc",
    defaultEnabled: false,
    pluginId: "slides",
  },
  {
    id: "quick-switcher",
    nameKey: "settings.section.quickSwitcher",
    descKey: "settings.corePlugin.quickSwitcherDesc",
    defaultEnabled: true,
    pluginId: "quick-switcher",
    settingsSection: "quick-switcher",
  },
  {
    // #70 暂未插件化：ADKM 未实现录音机（audio-recorder）功能，仓内无对应代码。
    id: "audio-recorder",
    nameKey: "settings.corePlugin.audioRecorder",
    descKey: "settings.corePlugin.audioRecorderDesc",
    defaultEnabled: false,
    noteKey: "settings.corePlugin.notImplemented",
  },
  {
    id: "random-note",
    nameKey: "plugin.randomNote.name",
    descKey: "plugin.randomNote.desc",
    defaultEnabled: true,
    pluginId: "random-note",
  },
  {
    id: "command-palette",
    nameKey: "settings.section.commandPalette",
    descKey: "settings.corePlugin.commandPaletteDesc",
    defaultEnabled: true,
    pluginId: "command-palette",
    settingsSection: "command-palette",
  },
  {
    id: "templates",
    nameKey: "settings.templates",
    descKey: "settings.corePlugin.templatesDesc",
    defaultEnabled: true,
    pluginId: "templates",
    settingsSection: "templates",
  },
  {
    id: "daily-notes",
    nameKey: "settings.dailyNotes",
    descKey: "plugin.dailyNote.desc",
    defaultEnabled: true,
    pluginId: "daily-note",
    settingsSection: "daily-notes",
  },
  {
    id: "unique-notes",
    nameKey: "settings.uniqueNotes",
    descKey: "plugin.uniqueNote.desc",
    defaultEnabled: false,
    pluginId: "unique-note",
    settingsSection: "unique-notes",
  },
  {
    id: "word-count",
    nameKey: "plugin.wordCount.name",
    descKey: "plugin.wordCount.desc",
    defaultEnabled: false,
    pluginId: "word-count",
  },
  {
    id: "file-recovery",
    nameKey: "settings.corePlugin.fileRecovery",
    descKey: "settings.corePlugin.fileRecoveryDesc",
    defaultEnabled: true,
    pluginId: "file-recovery",
  },
  {
    id: "file-explorer",
    nameKey: "settings.corePlugin.fileExplorer",
    descKey: "settings.corePlugin.fileExplorerDesc",
    defaultEnabled: true,
    pluginId: "file-explorer",
  },
  {
    id: "search",
    nameKey: "settings.corePlugin.search",
    descKey: "settings.corePlugin.searchDesc",
    defaultEnabled: true,
    pluginId: "search",
  },
  {
    id: "bookmarks",
    nameKey: "settings.corePlugin.bookmarks",
    descKey: "settings.corePlugin.bookmarksDesc",
    defaultEnabled: true,
    pluginId: "bookmarks",
  },
  {
    id: "page-preview",
    nameKey: "settings.pagePreviewHeading",
    descKey: "settings.pagePreviewDesc",
    defaultEnabled: false, // issue #262: opt-in hover preview card
    pluginId: "page-preview",
    settingsSection: "page-preview",
  },
  {
    id: "reader-tts",
    nameKey: "settings.corePlugin.readerTts",
    descKey: "settings.corePlugin.readerTtsDesc",
    defaultEnabled: true,
    pluginId: "reader-tts",
    settingsSection: "sidebar",
  },
  {
    id: "attachment",
    nameKey: "settings.corePlugin.attachment",
    descKey: "settings.corePlugin.attachmentDesc",
    defaultEnabled: true,
    pluginId: "attachment",
  },
  {
    id: "doc-audit",
    nameKey: "settings.corePlugin.docAudit",
    descKey: "settings.corePlugin.docAuditDesc",
    defaultEnabled: true,
    pluginId: "doc-audit",
  },
  {
    id: "bilingual-align",
    nameKey: "settings.corePlugin.bilingualAlign",
    descKey: "settings.corePlugin.bilingualAlignDesc",
    defaultEnabled: true,
    pluginId: "bilingual-align",
  },
  {
    id: "ref-check",
    nameKey: "settings.corePlugin.refCheck",
    descKey: "settings.corePlugin.refCheckDesc",
    defaultEnabled: true,
    pluginId: "ref-check",
  },
  {
    id: "export",
    nameKey: "settings.corePlugin.export",
    descKey: "settings.corePlugin.exportDesc",
    defaultEnabled: true,
    pluginId: "export",
  },
  {
    id: "editor",
    nameKey: "settings.corePlugin.editor",
    descKey: "settings.corePlugin.editorDesc",
    defaultEnabled: true,
    pluginId: "editor",
  },
  {
    // #470: spaced-repetition review queue — default-OFF so a vault that does
    // not use review attributes never gets the command, panel or ribbon entry.
    id: "review",
    nameKey: "settings.corePlugin.review",
    descKey: "settings.corePlugin.reviewDesc",
    defaultEnabled: false,
    pluginId: "review",
    settingsSection: "review",
  },
  {
    // #265: plugin enabled by default so the ribbon/command entry is available,
    // while the panel itself is opt-in (not selected or auto-opened at startup).
    id: "syntax-guide",
    nameKey: "settings.corePlugin.syntaxGuide",
    descKey: "settings.corePlugin.syntaxGuideDesc",
    defaultEnabled: true,
    pluginId: "syntax-guide",
  },
];

/** Map of compiled-in plugin id → default enabled flag. Unknown ids are absent
 *  on purpose: resetToDefaults() leaves those records untouched. */
export function builtinDefaultEnabledMap(rows: CorePluginRowDef[] = CORE_PLUGIN_ROWS): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const row of rows) {
    map[row.id] = row.defaultEnabled;
    if (row.pluginId) map[row.pluginId] = row.defaultEnabled;
    for (const id of row.resetPluginIds ?? []) map[id] = row.defaultEnabled;
  }
  return map;
}

/** Row describing a builtin plugin — used for the disable warning's impact text. */
export function corePluginRowForBuiltin(id: string, rows: CorePluginRowDef[] = CORE_PLUGIN_ROWS): CorePluginRowDef | undefined {
  return rows.find(
    (row) =>
      row.id === id ||
      row.pluginId === id ||
      (row.resetPluginIds ?? []).includes(id),
  );
}
