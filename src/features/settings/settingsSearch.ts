/**
 * Issue #275 — declarative global search index for SettingsModal.
 *
 * Kept free of React so both the settings UI and unit tests can consume the
 * same index. Every fixed nav section, individual setting row and core-plugin
 * row is declared here; dynamic `plugin:<id>` tabs are appended at render time
 * from the enabled plugin settings sections.
 *
 * Matching is case-insensitive, substring + whitespace/punctuation tokenized,
 * and searches both en and zh dictionary strings (so a keyword from docs works
 * even when the UI is in the other language, and future zh-Hant fragments are
 * picked up through `localizedTexts` automatically).
 */
import { localizedTexts, t, type I18nKey } from "@core/i18n";
import { CORE_PLUGIN_ROWS } from "./corePluginRows";
import { NAV_GROUPS, type SectionId } from "./settingsIa";

/** Shared left-nav IA (#261) is the single source of truth for the modal and index. */
export { NAV_GROUPS, type SectionId };

export type SettingsSearchKind = "section" | "setting" | "core-plugin" | "plugin-tab";

/** One declarative setting row / nav entry. */
export interface SettingsSearchDef {
  id: string;
  sectionId: string;
  kind: SettingsSearchKind;
  nameKey?: I18nKey;
  descKey?: I18nKey;
  groupKey?: I18nKey;
  /** Extra dictionary keys to index (e.g. option labels / notes). */
  extraKeys?: I18nKey[];
  /** data-testid of the rendered control to scroll to and highlight on jump. */
  targetTestId?: string;
  /** Literal display/search text for runtime-generated entries (plugin tabs). */
  name?: string;
  desc?: string;
  pluginName?: string;
  extraText?: string;
}

/** Resolved entry ready for matching and rendering. */
export interface SettingsSearchEntry {
  id: string;
  sectionId: string;
  kind: SettingsSearchKind;
  label: string;
  group: string;
  plugin?: string;
  targetTestId?: string;
  /** Normalized concatenation of all searchable text (en + zh + ids). */
  searchText: string;
}

export interface PluginTabSearchInput {
  id: string;
  pluginId: string;
  name: string;
  description?: string;
}

const GROUP_BY_SECTION = new Map<SectionId, I18nKey>(
  NAV_GROUPS.flatMap((group) => group.items.map((item) => [item.id, group.titleKey] as const)),
);

const SECTION_LABEL_BY_ID = new Map<SectionId, I18nKey>(
  NAV_GROUPS.flatMap((group) => group.items.map((item) => [item.id, item.labelKey] as const)),
);

/** Declarative index of individual setting rows (one entry per rendered control).
 *  `targetTestId` is always the existing DOM testid — no new markup needed. */
export const SETTING_ROW_INDEX: SettingsSearchDef[] = [
  // ---- Startup ----
  { id: "startup-restore", sectionId: "startup", kind: "setting", nameKey: "settings.startup.restore", descKey: "settings.startup.restoreDesc", targetTestId: "settings-startup-restore" },
  { id: "startup-fresh", sectionId: "startup", kind: "setting", nameKey: "settings.startup.fresh", descKey: "settings.startup.freshDesc", targetTestId: "settings-startup-fresh" },
  { id: "startup-workspace-template", sectionId: "startup", kind: "setting", nameKey: "settings.startup.template", descKey: "settings.startup.templateDesc", extraKeys: ["settings.startup.templateRestore", "workspaces.preset.writing", "workspaces.preset.compare", "workspaces.preset.review"], targetTestId: "settings-startup-template" },
  { id: "startup-workspace-template-mode", sectionId: "startup", kind: "setting", nameKey: "settings.startup.templateMode", descKey: "settings.startup.templateModeDesc", extraKeys: ["settings.startup.templateModeFirst", "settings.startup.templateModeAlways"], targetTestId: "settings-startup-template-mode" },
  { id: "heavy-load-auto", sectionId: "startup", kind: "setting", nameKey: "settings.heavyLoad.auto", descKey: "settings.heavyLoad.autoDesc", targetTestId: "settings-heavy-load-auto" },
  { id: "heavy-load-on-demand", sectionId: "startup", kind: "setting", nameKey: "settings.heavyLoad.onDemand", descKey: "settings.heavyLoad.onDemandDesc", targetTestId: "settings-heavy-load-onDemand" },
  { id: "vault-health-digest-on-startup", sectionId: "startup", kind: "setting", nameKey: "settings.vaultHealthDigestOnStartup", descKey: "settings.vaultHealthDigestOnStartupDesc", targetTestId: "settings-vault-health-digest-toggle" },
  { id: "startup-workspace-template", sectionId: "startup", kind: "setting", nameKey: "settings.workspaceStartupTemplate", descKey: "settings.workspaceStartupTemplateDesc", targetTestId: "settings-startup-template" },
  // Issue #405 (settings batch 2)
  { id: "startup-large-note-warn", sectionId: "startup", kind: "setting", nameKey: "settings.largeNoteEditorWarnKb", descKey: "settings.largeNoteEditorWarnKbDesc", targetTestId: "settings-large-note-editor-warn-kb" },
  { id: "startup-index-progress", sectionId: "startup", kind: "setting", nameKey: "settings.indexProgressInStatusBar", descKey: "settings.indexProgressInStatusBarDesc", targetTestId: "settings-index-progress-status-bar-toggle" },
  { id: "startup-vault-health-digest", sectionId: "startup", kind: "setting", nameKey: "settings.vaultHealthDigestOnStartup", descKey: "settings.vaultHealthDigestOnStartupDesc", targetTestId: "settings-vault-health-digest-on-startup" },

  // ---- Sidebar ----
  { id: "sidebar-show-right", sectionId: "sidebar", kind: "setting", nameKey: "settings.showRightSidebar", descKey: "settings.showRightSidebarDesc", extraKeys: ["settings.section.sidebar"], targetTestId: "settings-right-sidebar-toggle" },
  { id: "sidebar-default-panel", sectionId: "sidebar", kind: "setting", nameKey: "settings.defaultRightPanel", descKey: "settings.defaultRightPanelDesc", extraKeys: ["settings.section.sidebar"], targetTestId: "settings-default-right-panel" },
  { id: "sidebar-panel-list", sectionId: "sidebar", kind: "setting", nameKey: "settings.rightPanels", descKey: "settings.rightPanelsDesc", extraKeys: ["settings.section.sidebar"], targetTestId: "settings-sidebar-panel-list" },
  { id: "sidebar-recent-files-window-days", sectionId: "sidebar", kind: "setting", nameKey: "settings.recentFilesWindowDays", descKey: "settings.recentFilesWindowDaysDesc", extraKeys: ["settings.section.sidebar"], targetTestId: "settings-recent-files-window-days" },
  { id: "sidebar-right-panel-auto-follow", sectionId: "sidebar", kind: "setting", nameKey: "settings.rightPanelAutoFollowActiveFile", descKey: "settings.rightPanelAutoFollowActiveFileDesc", extraKeys: ["settings.section.sidebar"], targetTestId: "settings-right-panel-auto-follow" },

  // ---- Appearance ----
  { id: "appearance-base-color", sectionId: "appearance", kind: "setting", nameKey: "settings.baseColor", descKey: "settings.baseColorDesc", extraKeys: ["settings.theme", "settings.themeSystem", "settings.themeLight", "settings.themeDark"], targetTestId: "settings-theme-select" },
  { id: "appearance-accent-color", sectionId: "appearance", kind: "setting", nameKey: "settings.accentColor", descKey: "settings.accentColorDesc", extraKeys: ["settings.accentReset"], targetTestId: "settings-accent-color" },
  { id: "appearance-obsidian-theme", sectionId: "appearance", kind: "setting", nameKey: "settings.theme", descKey: "settings.themeManageDesc", extraKeys: ["settings.obsidianTheme", "settings.obsidianThemeDefault"], targetTestId: "obsidian-theme-select" },
  { id: "appearance-installed-themes", sectionId: "appearance", kind: "setting", nameKey: "settings.installedThemes", descKey: "settings.themeManageDesc", extraKeys: ["settings.manage"], targetTestId: "settings-theme-manage" },
  { id: "appearance-inline-title", sectionId: "appearance", kind: "setting", nameKey: "settings.showInlineTitle", descKey: "settings.showInlineTitleDesc", targetTestId: "settings-inline-title-toggle" },
  { id: "appearance-tab-title-bar", sectionId: "appearance", kind: "setting", nameKey: "settings.showTabTitleBar", descKey: "settings.showTabTitleBarDesc", targetTestId: "settings-tab-title-bar-toggle" },
  { id: "appearance-ribbon", sectionId: "appearance", kind: "setting", nameKey: "settings.showRibbon", descKey: "settings.showRibbonDesc", targetTestId: "settings-ribbon-toggle" },
  { id: "appearance-status-bar", sectionId: "appearance", kind: "setting", nameKey: "settings.showStatusBar", descKey: "settings.showStatusBarDesc", targetTestId: "settings-status-bar-toggle" },
  { id: "appearance-focus-auto-hide-sidebars", sectionId: "appearance", kind: "setting", nameKey: "settings.focusAutoHideSidebars", descKey: "settings.focusAutoHideSidebarsDesc", targetTestId: "settings-focus-auto-hide-sidebars" },
  { id: "appearance-index-progress", sectionId: "appearance", kind: "setting", nameKey: "settings.indexProgressInStatusBar", descKey: "settings.indexProgressInStatusBarDesc", targetTestId: "settings-index-progress-toggle" },
  { id: "appearance-interface-font", sectionId: "appearance", kind: "setting", nameKey: "settings.interfaceFont", descKey: "settings.interfaceFontDesc", targetTestId: "settings-font-interface" },
  { id: "appearance-text-font", sectionId: "appearance", kind: "setting", nameKey: "settings.textFont", descKey: "settings.textFontDesc", targetTestId: "settings-font-text" },
  { id: "appearance-monospace-font", sectionId: "appearance", kind: "setting", nameKey: "settings.monospaceFont", descKey: "settings.monospaceFontDesc", targetTestId: "settings-font-monospace" },
  { id: "appearance-font-size", sectionId: "appearance", kind: "setting", nameKey: "settings.fontSize", descKey: "settings.fontSizeDesc", targetTestId: "settings-font-size" },
  { id: "appearance-quick-font-zoom", sectionId: "appearance", kind: "setting", nameKey: "settings.quickFontZoom", descKey: "settings.quickFontZoomDesc", targetTestId: "settings-quick-font-zoom-toggle" },
  { id: "appearance-motion-intensity", sectionId: "appearance", kind: "setting", nameKey: "settings.motionIntensity", descKey: "settings.motionIntensityDesc", extraKeys: ["settings.motionIntensityOff", "settings.motionIntensityRestricted", "settings.motionIntensityExpressive", "settings.motionDowngradeHint"], targetTestId: "settings-motion-intensity" },
  { id: "appearance-obsidian-css", sectionId: "appearance", kind: "setting", nameKey: "settings.obsidianCss", descKey: "settings.obsidianCssDesc", targetTestId: "obsidian-css-toggle" },
  { id: "appearance-obsidian-snippets", sectionId: "appearance", kind: "setting", nameKey: "settings.obsidianSnippets", descKey: "settings.obsidianSnippetsDesc", extraKeys: ["settings.obsidianSnippetsEmpty"], targetTestId: "settings-subheader-appearance-advanced" },
  { id: "appearance-focus-auto-hide-sidebars", sectionId: "appearance", kind: "setting", nameKey: "settings.focusAutoHideSidebars", descKey: "settings.focusAutoHideSidebarsDesc", targetTestId: "settings-focus-auto-hide-sidebars" },

  // ---- Editor ----
  { id: "editor-focus-new-tab", sectionId: "editor", kind: "setting", nameKey: "settings.focusNewTab", descKey: "settings.focusNewTabDesc", targetTestId: "settings-focus-new-tab-toggle" },
  { id: "editor-default-preview", sectionId: "editor", kind: "setting", nameKey: "settings.defaultPreviewMode", descKey: "settings.defaultPreviewModeDesc", extraKeys: ["settings.modeReading"], targetTestId: "settings-default-preview-toggle" },
  { id: "editor-default-edit-mode", sectionId: "editor", kind: "setting", nameKey: "settings.defaultEditMode", descKey: "settings.defaultEditModeDesc", extraKeys: ["settings.modeLive", "settings.modeSource"], targetTestId: "settings-newtab-editmode" },
  { id: "editor-view-mode-toggle", sectionId: "editor", kind: "setting", nameKey: "settings.showViewModeToggle", descKey: "settings.showViewModeToggleDesc", targetTestId: "settings-view-mode-toggle" },
  { id: "editor-readable-line-length", sectionId: "appearance", kind: "setting", nameKey: "settings.readableLineLength", descKey: "settings.readableLineWidthDesc", targetTestId: "settings-readable-toggle" },
  { id: "editor-readable-line-width", sectionId: "appearance", kind: "setting", nameKey: "settings.readableLineWidth", descKey: "settings.readableLineWidthDesc", targetTestId: "settings-readable-width" },
  // Issue #405 (settings batch 2) — kept after inline title so the "line" ranking is unchanged
  { id: "appearance-editor-line-height", sectionId: "appearance", kind: "setting", nameKey: "settings.editorLineHeight", descKey: "settings.editorLineHeightDesc", targetTestId: "settings-editor-line-height" },
  { id: "editor-strict-line-breaks", sectionId: "editor", kind: "setting", nameKey: "settings.strictLineBreaks", descKey: "settings.strictLineBreaksDesc", targetTestId: "settings-strict-linebreaks-toggle" },
  { id: "editor-properties-display", sectionId: "editor", kind: "setting", nameKey: "settings.propertiesDisplay", descKey: "settings.propertiesDisplayDesc", extraKeys: ["settings.propertiesVisible", "settings.propertiesHidden", "settings.propertiesSource"], targetTestId: "settings-properties-display" },
  { id: "editor-adoc-header-properties", sectionId: "editor", kind: "setting", nameKey: "settings.adocAttributeHeaderAsProperties", descKey: "settings.adocAttributeHeaderAsPropertiesDesc", targetTestId: "settings-adoc-header-properties-toggle" },
  { id: "editor-fold-heading", sectionId: "editor", kind: "setting", nameKey: "settings.foldHeading", descKey: "settings.foldHeadingDesc", targetTestId: "settings-fold-heading-toggle" },
  { id: "editor-remember-cursor-per-file", sectionId: "editor", kind: "setting", nameKey: "settings.rememberCursorPerFile", descKey: "settings.rememberCursorPerFileDesc", targetTestId: "settings-remember-cursor-per-file-toggle" },
  { id: "editor-line-numbers", sectionId: "appearance", kind: "setting", nameKey: "settings.showLineNumbers", targetTestId: "settings-line-numbers-toggle" },
  { id: "editor-hide-reference-marks", sectionId: "editor", kind: "setting", nameKey: "settings.hideReferenceMarks", descKey: "settings.hideReferenceMarksDesc", targetTestId: "settings-hide-reference-marks-toggle" },
  { id: "editor-right-to-left", sectionId: "editor", kind: "setting", nameKey: "settings.rightToLeft", descKey: "settings.rightToLeftDesc", targetTestId: "settings-rtl-toggle" },
  { id: "editor-backlinks-in-document", sectionId: "editor", kind: "setting", nameKey: "settings.backlinksInDocument", descKey: "settings.backlinksInDocumentDesc", targetTestId: "settings-backlinks-indoc-toggle" },
  { id: "editor-spellcheck", sectionId: "editor", kind: "setting", nameKey: "settings.spellcheck", targetTestId: "settings-spellcheck-toggle" },
  { id: "editor-auto-pair-brackets", sectionId: "editor", kind: "setting", nameKey: "settings.autoPairBrackets", descKey: "settings.autoPairBracketsDesc", targetTestId: "settings-autopair-toggle" },
  { id: "editor-auto-pair-markdown", sectionId: "editor", kind: "setting", nameKey: "settings.autoPairMarkdown", descKey: "settings.autoPairMarkdownDesc", targetTestId: "settings-autopair-markdown-toggle" },
  { id: "editor-adoc-completion-enabled", sectionId: "editor", kind: "setting", nameKey: "settings.adocCompletionEnabled", descKey: "settings.adocCompletionEnabledDesc", targetTestId: "settings-adoc-completion-enabled" },
  { id: "editor-adoc-completion-max-items", sectionId: "editor", kind: "setting", nameKey: "settings.adocCompletionMaxItems", descKey: "settings.adocCompletionMaxItemsDesc", targetTestId: "settings-adoc-completion-max-items" },
  { id: "editor-adoc-completion-rank-recent", sectionId: "editor", kind: "setting", nameKey: "settings.adocCompletionRankByRecent", descKey: "settings.adocCompletionRankByRecentDesc", targetTestId: "settings-adoc-completion-rank-recent" },
  { id: "editor-smart-lists", sectionId: "editor", kind: "setting", nameKey: "settings.smartLists", descKey: "settings.smartListsDesc", targetTestId: "settings-smart-lists-toggle" },
  { id: "editor-indent-using-tabs", sectionId: "editor", kind: "setting", nameKey: "settings.indentUsingTabs", descKey: "settings.indentUsingTabsDesc", targetTestId: "settings-indent-tabs-toggle" },
  { id: "editor-tab-indent-size", sectionId: "editor", kind: "setting", nameKey: "settings.tabIndentSize", descKey: "settings.tabIndentSizeDesc", targetTestId: "settings-tab-indent-size" },
  { id: "editor-vim-mode", sectionId: "editor", kind: "setting", nameKey: "settings.vimMode", descKey: "settings.vimModeDesc", targetTestId: "settings-vim-mode-toggle" },
  { id: "editor-paste-html-as-syntax", sectionId: "editor", kind: "setting", nameKey: "settings.pasteHtmlAsSyntax", descKey: "settings.pasteHtmlAsSyntaxDesc", targetTestId: "settings-paste-html-as-syntax-toggle" },
  { id: "editor-large-note-warn-kb", sectionId: "editor", kind: "setting", nameKey: "settings.largeNoteWarnKb", descKey: "settings.largeNoteWarnKbDesc", extraKeys: ["editor.largeNotePreview", "editor.largeNoteEdit"], targetTestId: "settings-large-note-warn-kb" },
  { id: "editor-review-due-field", sectionId: "editor", kind: "setting", nameKey: "settings.reviewDueField", descKey: "settings.reviewDueFieldDesc", targetTestId: "settings-review-due-field" },
  { id: "editor-review-max-per-day", sectionId: "editor", kind: "setting", nameKey: "settings.reviewMaxPerDay", descKey: "settings.reviewMaxPerDayDesc", targetTestId: "settings-review-max-per-day" },
  // Issue #405 (settings batch 2)
  { id: "editor-remember-cursor", sectionId: "editor", kind: "setting", nameKey: "settings.rememberCursorPerFile", descKey: "settings.rememberCursorPerFileDesc", targetTestId: "settings-remember-cursor-per-file-toggle" },
  /* Quick Capture folder: unified with the authoritative Quick Capture
     implementation (PR #592) — files-and-links section + settings.quickCaptureDesc. */
  { id: "files-quick-capture-folder", sectionId: "files-and-links", kind: "setting", nameKey: "settings.quickCaptureFolder", descKey: "settings.quickCaptureDesc", targetTestId: "settings-quick-capture-folder" },
  { id: "editor-adoc-completion-enabled", sectionId: "editor", kind: "setting", nameKey: "settings.adocCompletionEnabled", descKey: "settings.adocCompletionEnabledDesc", targetTestId: "settings-adoc-completion-enabled" },
  { id: "editor-adoc-completion-max-items", sectionId: "editor", kind: "setting", nameKey: "settings.adocCompletionMaxItems", descKey: "settings.adocCompletionMaxItemsDesc", targetTestId: "settings-adoc-completion-max-items" },
  { id: "editor-adoc-completion-rank-recent", sectionId: "editor", kind: "setting", nameKey: "settings.adocCompletionRankByRecent", descKey: "settings.adocCompletionRankByRecentDesc", targetTestId: "settings-adoc-completion-rank-recent" },

  // ---- Files & links ----
  { id: "files-new-note-location", sectionId: "files-and-links", kind: "setting", nameKey: "settings.newNoteLocation", descKey: "settings.newNoteLocationDesc", extraKeys: ["settings.newNoteLocationRoot", "settings.newNoteLocationCurrent", "settings.newNoteLocationFolder"], targetTestId: "settings-newnote-location" },
  { id: "files-new-note-folder", sectionId: "files-and-links", kind: "setting", nameKey: "settings.newNoteFolder", targetTestId: "settings-newnote-folder-path" },
  { id: "files-new-note-format", sectionId: "files-and-links", kind: "setting", nameKey: "settings.newNoteFormat", descKey: "settings.newNoteFormatDesc", extraKeys: ["settings.newNoteFormatAdoc", "settings.newNoteFormatMd", "settings.newNoteFormatRst", "settings.newNoteFormatDjot", "settings.newNoteFormatTxt"], targetTestId: "settings-newnote-format" },
  { id: "files-quick-capture-folder", sectionId: "files-and-links", kind: "setting", nameKey: "settings.quickCaptureFolder", descKey: "settings.quickCaptureDesc", targetTestId: "settings-quick-capture-folder" },
  { id: "files-attachment-folder", sectionId: "files-and-links", kind: "setting", nameKey: "settings.attachmentFolder", descKey: "settings.attachmentFolderDesc", extraKeys: ["settings.attachmentLocationRoot", "settings.attachmentLocationSpecified", "settings.attachmentLocationCurrent", "settings.attachmentLocationSubfolder"], targetTestId: "settings-attachment-folder" },
  { id: "files-attachment-folder-path", sectionId: "files-and-links", kind: "setting", nameKey: "settings.attachmentFolderPath", targetTestId: "settings-attachment-folder-path" },
  { id: "files-attachment-dedupe", sectionId: "files-and-links", kind: "setting", nameKey: "settings.attachmentDedupe", descKey: "settings.attachmentDedupeDesc", targetTestId: "settings-attachment-dedupe-toggle" },
  { id: "files-search-confirm-batch-size", sectionId: "files-and-links", kind: "setting", nameKey: "settings.searchConfirmBatchSize", descKey: "settings.searchConfirmBatchSizeDesc", targetTestId: "settings-search-confirm-batch-size" },
  { id: "files-adoc-xref-open-mode", sectionId: "files-and-links", kind: "setting", nameKey: "settings.adocXrefOpenMode", descKey: "settings.adocXrefOpenModeDesc", extraKeys: ["settings.adocXrefNewWindow", "settings.adocXrefSameWindow"], targetTestId: "settings-adoc-xref-open-mode" },
  { id: "files-link-path-format", sectionId: "files-and-links", kind: "setting", nameKey: "settings.linkPathFormat", descKey: "settings.linkPathFormatDesc", extraKeys: ["settings.linkPathShortest", "settings.linkPathRelative", "settings.linkPathAbsolute"], targetTestId: "settings-link-path-format" },
  { id: "files-adoc-insert-link-syntax", sectionId: "files-and-links", kind: "setting", nameKey: "settings.adocInsertLinkSyntax", descKey: "settings.adocInsertLinkSyntaxDesc", extraKeys: ["settings.adocInsertLinkXref", "settings.adocInsertLinkXrefShort", "settings.adocInsertLinkMacro"], targetTestId: "settings-adoc-insert-link-syntax" },
  { id: "files-auto-update-links", sectionId: "files-and-links", kind: "setting", nameKey: "settings.autoUpdateLinks", descKey: "settings.autoUpdateLinksDesc", targetTestId: "settings-auto-update-links" },
  { id: "files-export-preserve-internal-links", sectionId: "files-and-links", kind: "setting", nameKey: "settings.exportPreserveInternalLinks", descKey: "settings.exportPreserveInternalLinksDesc", extraKeys: ["export.sitePreserveLinks", "export.sitePreserveLinksDesc"], targetTestId: "settings-export-preserve-internal-links" },
  { id: "files-link-use-markdown", sectionId: "files-and-links", kind: "setting", nameKey: "settings.linkUseMarkdown", descKey: "settings.linkUseMarkdownDesc", targetTestId: "settings-link-use-markdown" },
  { id: "files-detect-all-extensions", sectionId: "appearance", kind: "setting", nameKey: "settings.detectAllExtensions", descKey: "settings.detectAllExtensionsDesc", targetTestId: "settings-detect-extensions-toggle" },
  { id: "files-delete-confirm", sectionId: "files-and-links", kind: "setting", nameKey: "settings.deleteConfirm", descKey: "settings.deleteConfirmDesc", targetTestId: "settings-delete-confirm-toggle" },
  { id: "files-attachment-delete", sectionId: "files-and-links", kind: "setting", nameKey: "settings.attachmentDelete", descKey: "settings.attachmentDeleteDesc", extraKeys: ["settings.attachmentDeleteAsk", "settings.attachmentDeleteDelete", "settings.attachmentDeleteKeep"], targetTestId: "settings-attachment-delete-mode" },
  { id: "files-excluded-files", sectionId: "files-and-links", kind: "setting", nameKey: "settings.excludedFiles", descKey: "settings.excludedFilesDesc", targetTestId: "settings-excluded-files" },
  { id: "files-search-confirm-batch-size", sectionId: "files-and-links", kind: "setting", nameKey: "settings.searchConfirmBatchSize", descKey: "settings.searchConfirmBatchSizeDesc", targetTestId: "settings-search-confirm-batch-size" },
  { id: "files-uri-links", sectionId: "files-and-links", kind: "setting", nameKey: "settings.uriLinksEnabled", descKey: "settings.uriLinksEnabledDesc", targetTestId: "settings-uri-links-enabled" },
  { id: "files-restrict-adoc", sectionId: "files-and-links", kind: "setting", nameKey: "settings.restrictAdocPassthrough", descKey: "settings.restrictAdocPassthroughDesc", targetTestId: "settings-restrict-adoc-toggle" },
  { id: "files-respect-adoc-header-attributes", sectionId: "files-and-links", kind: "setting", nameKey: "settings.respectAdocHeaderAttributes", descKey: "settings.respectAdocHeaderAttributesDesc", targetTestId: "settings-respect-adoc-header-attributes-toggle" },
  { id: "files-rebuild-cache", sectionId: "files-and-links", kind: "setting", nameKey: "settings.rebuildCache", descKey: "settings.rebuildCacheDesc", extraKeys: ["settings.rebuildCacheButton"], targetTestId: "settings-rebuild-cache" },
  // Issue #405 (settings batch 2)
  { id: "files-export-preserve-links", sectionId: "files-and-links", kind: "setting", nameKey: "settings.exportPreserveInternalLinks", descKey: "settings.exportPreserveInternalLinksDesc", targetTestId: "settings-export-preserve-internal-links-toggle" },
  { id: "files-adoc-insert-link-syntax", sectionId: "files-and-links", kind: "setting", nameKey: "settings.adocInsertLinkSyntax", descKey: "settings.adocInsertLinkSyntaxDesc", extraKeys: ["settings.adocInsertLinkSyntaxXref", "settings.adocInsertLinkSyntaxXrefShort", "settings.adocInsertLinkSyntaxLinkMacro"], targetTestId: "settings-adoc-insert-link-syntax" },
  { id: "files-adoc-attribute-header-as-properties", sectionId: "files-and-links", kind: "setting", nameKey: "settings.adocAttributeHeaderAsProperties", descKey: "settings.adocAttributeHeaderAsPropertiesDesc", targetTestId: "settings-adoc-attribute-header-as-properties" },
  { id: "files-audit-respect-excluded-files", sectionId: "files-and-links", kind: "setting", nameKey: "settings.auditRespectExcludedFiles", descKey: "settings.auditRespectExcludedFilesDesc", targetTestId: "settings-audit-respect-excluded-files" },

  // ---- Templates / Daily notes / Unique notes ----
  { id: "templates-folder", sectionId: "templates", kind: "setting", nameKey: "settings.templateFolder", targetTestId: "settings-template-folder" },
  { id: "templates-date-format", sectionId: "templates", kind: "setting", nameKey: "settings.templateDateFormat", targetTestId: "settings-template-date-format" },
  { id: "templates-time-format", sectionId: "templates", kind: "setting", nameKey: "settings.templateTimeFormat", targetTestId: "settings-template-time-format" },
  { id: "templates-snippet-folder", sectionId: "templates", kind: "setting", nameKey: "settings.snippetFolder", descKey: "settings.snippetFolderDesc", targetTestId: "settings-snippet-folder" },
  { id: "daily-folder", sectionId: "daily-notes", kind: "setting", nameKey: "settings.dailyNoteFolder", targetTestId: "settings-daily-folder" },
  { id: "daily-format", sectionId: "daily-notes", kind: "setting", nameKey: "settings.dailyNoteFormat", targetTestId: "settings-daily-format" },
  { id: "daily-template", sectionId: "daily-notes", kind: "setting", nameKey: "settings.dailyNoteTemplate", targetTestId: "settings-daily-template" },
  { id: "daily-extension", sectionId: "daily-notes", kind: "setting", nameKey: "settings.dailyNoteExtension", targetTestId: "settings-daily-extension" },
  // Issue #405 (settings batch 2)
  { id: "daily-extension", sectionId: "daily-notes", kind: "setting", nameKey: "settings.dailyNoteExtension", descKey: "settings.dailyNoteExtensionDesc", targetTestId: "settings-daily-extension" },
  { id: "unique-folder", sectionId: "unique-notes", kind: "setting", nameKey: "settings.uniqueNoteFolder", targetTestId: "settings-unique-folder" },
  { id: "unique-format", sectionId: "unique-notes", kind: "setting", nameKey: "settings.uniqueNoteFormat", targetTestId: "settings-unique-format" },
  { id: "unique-template", sectionId: "unique-notes", kind: "setting", nameKey: "settings.uniqueNoteTemplate", targetTestId: "settings-unique-template" },

  // ---- Quick switcher / Note composer / Page preview ----
  { id: "switcher-existing-only", sectionId: "quick-switcher", kind: "setting", nameKey: "settings.switcherExistingOnly", descKey: "settings.switcherExistingOnlyDesc", targetTestId: "settings-switcher-existing-only" },
  { id: "switcher-attachments", sectionId: "quick-switcher", kind: "setting", nameKey: "settings.switcherShowAttachments", descKey: "settings.switcherShowAttachmentsDesc", targetTestId: "settings-switcher-attachments" },
  { id: "switcher-all-types", sectionId: "quick-switcher", kind: "setting", nameKey: "settings.switcherShowAllTypes", descKey: "settings.switcherShowAllTypesDesc", targetTestId: "settings-switcher-all-types" },
  { id: "switcher-anchor-mode", sectionId: "quick-switcher", kind: "setting", nameKey: "settings.switcherAnchorModeEnabled", descKey: "settings.switcherAnchorModeEnabledDesc", targetTestId: "settings-switcher-anchor-mode" },
  { id: "switcher-max-results", sectionId: "quick-switcher", kind: "setting", nameKey: "settings.switcherMaxResults", descKey: "settings.switcherMaxResultsDesc", targetTestId: "settings-switcher-max-results" },
  { id: "composer-extract-replacement", sectionId: "note-composer", kind: "setting", nameKey: "settings.extractReplacement", descKey: "settings.extractReplacementDesc", extraKeys: ["settings.extractReplaceLink", "settings.extractReplaceEmbed", "settings.extractReplaceNone"], targetTestId: "settings-extract-replacement" },
  { id: "composer-merge-confirm", sectionId: "note-composer", kind: "setting", nameKey: "settings.mergeConfirm", descKey: "settings.mergeConfirmDesc", targetTestId: "settings-merge-confirm-toggle" },
  { id: "composer-extract-template", sectionId: "note-composer", kind: "setting", nameKey: "settings.extractTemplate", descKey: "settings.extractTemplateDesc", targetTestId: "settings-extract-template" },
  { id: "page-preview-enable", sectionId: "page-preview", kind: "setting", nameKey: "settings.pagePreview", descKey: "settings.pagePreviewDesc", targetTestId: "settings-page-preview" },
  { id: "page-preview-modifier", sectionId: "page-preview", kind: "setting", nameKey: "settings.pagePreviewModifier", descKey: "settings.pagePreviewModifierDesc", targetTestId: "settings-page-preview-modifier" },
  { id: "page-preview-respect-header-attributes", sectionId: "page-preview", kind: "setting", nameKey: "settings.asciidoctorRespectHeaderAttributes", descKey: "settings.asciidoctorRespectHeaderAttributesDesc", targetTestId: "settings-asciidoctor-respect-header-toggle" },

  // ---- Review (#470) ----
  { id: "review-due-field", sectionId: "review", kind: "setting", nameKey: "settings.reviewDueField", descKey: "settings.reviewDueFieldDesc", targetTestId: "settings-review-due-field" },
  { id: "review-max-per-day", sectionId: "review", kind: "setting", nameKey: "settings.reviewMaxPerDay", descKey: "settings.reviewMaxPerDayDesc", targetTestId: "settings-review-max-per-day" },

  // ---- Keychain / AI / Hotkeys / Command palette ----
  { id: "keychain-overview", sectionId: "keychain", kind: "setting", nameKey: "settings.section.keychain", descKey: "settings.keychainEmpty", extraKeys: ["settings.keychainHint"], targetTestId: "settings-keychain-empty" },
  // Issue #405 (settings batch 2)
  { id: "keychain-secret-idle-timeout", sectionId: "keychain", kind: "setting", nameKey: "settings.secretIdleTimeout", descKey: "settings.secretIdleTimeoutDesc", targetTestId: "settings-secret-idle-timeout" },
  { id: "ai-preset", sectionId: "ai", kind: "setting", nameKey: "settings.aiPreset", descKey: "settings.aiDesc", extraKeys: ["settings.aiAdd"], targetTestId: "settings-ai-preset" },
  { id: "ai-apply-require-diff", sectionId: "ai", kind: "setting", nameKey: "settings.aiApplyRequireDiff", descKey: "settings.aiApplyRequireDiffDesc", targetTestId: "settings-ai-apply-require-diff-toggle" },
  { id: "hotkeys-assigned-only", sectionId: "hotkeys", kind: "setting", nameKey: "settings.hotkeysAssignedOnly", extraKeys: ["settings.hotkeysFilter"], targetTestId: "settings-hotkeys-assigned-toggle" },
  { id: "hotkeys-filter", sectionId: "hotkeys", kind: "setting", nameKey: "settings.hotkeysSearchTitle", descKey: "settings.hotkeysFilter", targetTestId: "settings-hotkeys-filter" },
  { id: "command-palette-pinned", sectionId: "command-palette", kind: "setting", nameKey: "settings.cmdPalette.newPinned", descKey: "settings.cmdPalette.note", extraKeys: ["settings.cmdPalette.pinnedHeading"], targetTestId: "cmdpalette-add-input" },
  { id: "command-palette-chains", sectionId: "command-palette", kind: "setting", nameKey: "settings.chain.heading", descKey: "settings.chain.note", extraKeys: ["settings.chain.name", "settings.chain.steps"], targetTestId: "cmdchain-editor" },

  // ---- Backup (#137) ----
  { id: "backup-schedule-toggle", sectionId: "backup", kind: "setting", nameKey: "backup.scheduleLabel", descKey: "backup.scheduleDesc", targetTestId: "settings-backup-schedule-toggle" },
  { id: "backup-incremental", sectionId: "backup", kind: "setting", nameKey: "backup.incrementalLabel", descKey: "backup.incrementalDesc", extraKeys: ["backup.chainBrokenFull", "backup.restoreChainBroken"], targetTestId: "settings-backup-incremental" },
  { id: "backup-frequency", sectionId: "backup", kind: "setting", nameKey: "backup.frequencyLabel", extraKeys: ["backup.frequencyDaily", "backup.frequencyWeekly"], targetTestId: "settings-backup-frequency" },
  { id: "backup-weekday", sectionId: "backup", kind: "setting", nameKey: "backup.weekdayLabel", extraKeys: ["backup.frequencyWeekly", "backup.weekday.0", "backup.weekday.1", "backup.weekday.2", "backup.weekday.3", "backup.weekday.4", "backup.weekday.5", "backup.weekday.6"], targetTestId: "settings-backup-weekday" },
  { id: "backup-hour", sectionId: "backup", kind: "setting", nameKey: "backup.timeLabel", targetTestId: "settings-backup-hour" },
  { id: "backup-minute", sectionId: "backup", kind: "setting", nameKey: "backup.timeLabel", targetTestId: "settings-backup-minute" },
  { id: "backup-encrypt-pw", sectionId: "backup", kind: "setting", nameKey: "backup.encryptPasswordLabel", descKey: "backup.encryptPasswordHint", extraKeys: ["backup.encryptAction", "backup.recoveryCodeTitle", "backup.recoveryCodeHint"], targetTestId: "settings-backup-encrypt-pw" },
  { id: "backup-encrypt-btn", sectionId: "backup", kind: "setting", nameKey: "backup.encryptAction", extraKeys: ["backup.encryptPasswordLabel", "backup.recoveryCodeTitle"], targetTestId: "settings-backup-encrypt-btn" },
  { id: "backup-restore-pw", sectionId: "backup", kind: "setting", nameKey: "backup.restorePasswordPlaceholder", extraKeys: ["backup.restoreCredentialLabel", "backup.restoreAction", "backup.restoreCodePlaceholder"], targetTestId: "settings-backup-restore-pw" },
  { id: "backup-restore-code", sectionId: "backup", kind: "setting", nameKey: "backup.restoreCodePlaceholder", extraKeys: ["backup.restoreCredentialLabel", "backup.restoreAction", "backup.recoveryCodeTitle"], targetTestId: "settings-backup-restore-code" },
  { id: "backup-restore-btn", sectionId: "backup", kind: "setting", nameKey: "backup.restoreAction", extraKeys: ["backup.restoreCredentialLabel", "backup.recoveryCodeTitle"], targetTestId: "settings-backup-restore-btn" },
  // Issue #405 (settings batch 2)
  { id: "backup-incremental", sectionId: "backup", kind: "setting", nameKey: "settings.backupIncremental", descKey: "settings.backupIncrementalDesc", targetTestId: "settings-backup-incremental-toggle" },
  { id: "backup-verify-zip", sectionId: "backup", kind: "setting", nameKey: "settings.backupVerifyZip", descKey: "settings.backupVerifyZipDesc", targetTestId: "settings-backup-verify-zip-toggle" },

  // ---- Core plugins / Community plugins / Doc audit / AI apply ----
  { id: "core-plugins-warnings-muted", sectionId: "core-plugins", kind: "setting", nameKey: "settings.pluginWarnMuted", descKey: "settings.pluginWarnMutedDesc", targetTestId: "settings-plugin-warnings-muted" },
  { id: "ai-apply-require-diff", sectionId: "ai", kind: "setting", nameKey: "settings.aiApplyRequireDiff", descKey: "settings.aiApplyRequireDiffDesc", targetTestId: "settings-ai-apply-require-diff" },
  { id: "core-plugins-reset", sectionId: "core-plugins", kind: "setting", nameKey: "settings.resetCorePlugins", targetTestId: "settings-reset-core-plugins" },
  { id: "plugins-bundle-panel", sectionId: "plugins", kind: "setting", nameKey: "settings.bundleTemplates", descKey: "settings.bundleTemplatesDesc", extraKeys: ["settings.bundleGlobalTemplate", "settings.bundleVaultProfile", "settings.bundleClearVault", "settings.bundleUseGlobal"], targetTestId: "settings-bundle-panel" },
  { id: "plugins-bundle-global-template", sectionId: "plugins", kind: "setting", nameKey: "settings.bundleGlobalTemplate", extraKeys: ["settings.bundleTemplates", "settings.bundleVaultProfile"], targetTestId: "settings-global-template" },
  { id: "plugins-bundle-vault-profile", sectionId: "plugins", kind: "setting", nameKey: "settings.bundleVaultProfile", extraKeys: ["settings.bundleTemplates", "settings.bundleUseGlobal", "settings.bundleClearVault"], targetTestId: "settings-vault-profile" },
  { id: "plugins-bundle-vault-clear", sectionId: "plugins", kind: "setting", nameKey: "settings.bundleClearVault", extraKeys: ["settings.bundleVaultProfile"], targetTestId: "settings-vault-clear-profile" },
  { id: "plugins-safe-mode", sectionId: "plugins", kind: "setting", nameKey: "settings.pluginSafeMode", descKey: "settings.pluginSafeModeDesc", targetTestId: "settings-plugin-safe-mode" },
  { id: "plugins-compat-gap-log-limit", sectionId: "plugins", kind: "setting", nameKey: "settings.compatGapLogLimit", descKey: "settings.compatGapLogLimitDesc", targetTestId: "settings-compat-gap-log-limit" },
  // Issue #405 (settings batch 2)
  { id: "plugins-denial-log-max", sectionId: "plugins", kind: "setting", nameKey: "settings.pluginDenialLogMax", descKey: "settings.pluginDenialLogMaxDesc", targetTestId: "settings-plugin-denial-log-max" },
  { id: "plugins-reload", sectionId: "plugins", kind: "setting", nameKey: "settings.reloadPlugins", descKey: "settings.reloadPluginsTitle", targetTestId: "settings-reload-plugins" },
  { id: "plugins-compat-diagnostics", sectionId: "plugins", kind: "setting", nameKey: "settings.compatDiagnostics", descKey: "settings.compatDiagnosticsDesc", extraKeys: ["settings.compatPluginStatusTitle", "settings.compatGapTableTitle", "settings.compatCopyMarkdown"], targetTestId: "compat-diagnostics" },
  { id: "plugins-compat-gap-log-limit", sectionId: "plugins", kind: "setting", nameKey: "settings.compatGapLogLimit", descKey: "settings.compatGapLogLimitDesc", extraKeys: ["settings.compatDiagnostics"], targetTestId: "settings-compat-gap-log-limit" },
  { id: "plugins-obsidian-config-check", sectionId: "plugins", kind: "setting", nameKey: "settings.obsidianConfigCheck", descKey: "settings.obsidianConfigCheckDesc", extraKeys: ["settings.obsidianConfigCheckRun"], targetTestId: "obsidian-config-check-run" },
  { id: "plugins-denial-log-max", sectionId: "plugins", kind: "setting", nameKey: "settings.pluginDenialLogMax", descKey: "settings.pluginDenialLogMaxDesc", extraKeys: ["settings.pluginDenialLogTitle"], targetTestId: "settings-plugin-denial-log-max" },
  { id: "plugins-denial-log-clear", sectionId: "plugins", kind: "setting", nameKey: "settings.pluginDenialLogClear", descKey: "settings.pluginDenialLogDesc", extraKeys: ["settings.pluginDenialLogTitle"], targetTestId: "settings-plugin-denial-log-clear" },
  { id: "plugins-denial-log-reset", sectionId: "plugins", kind: "setting", nameKey: "settings.pluginDenialLogResetMax", descKey: "settings.pluginDenialLogMaxDesc", targetTestId: "settings-plugin-denial-log-reset" },
  { id: "doc-audit-max-jump", sectionId: "doc-audit", kind: "setting", nameKey: "settings.auditMaxJump", descKey: "settings.auditRulesDesc", targetTestId: "settings-audit-max-jump" },
  { id: "doc-audit-single-h1", sectionId: "doc-audit", kind: "setting", nameKey: "settings.auditSingleH1", descKey: "settings.auditRulesDesc", targetTestId: "settings-audit-single-h1" },
  { id: "doc-audit-punctuation", sectionId: "doc-audit", kind: "setting", nameKey: "settings.auditPunctuation", descKey: "settings.auditRulesDesc", targetTestId: "settings-audit-punctuation" },
  { id: "doc-audit-required-fields", sectionId: "doc-audit", kind: "setting", nameKey: "settings.auditRequiredFields", descKey: "settings.auditRulesDesc", targetTestId: "settings-audit-required-fields" },
  { id: "doc-audit-adoc-attributes", sectionId: "doc-audit", kind: "setting", nameKey: "settings.auditRequiredAttributesForAdoc", descKey: "settings.auditRequiredAttributesForAdocDesc", targetTestId: "settings-audit-adoc-attributes" },
  { id: "doc-audit-required-attributes-for-adoc", sectionId: "doc-audit", kind: "setting", nameKey: "settings.auditRequiredAttributesForAdoc", descKey: "settings.auditRequiredAttributesForAdocDesc", targetTestId: "settings-audit-required-attributes-for-adoc" },

  // ---- About ----
  { id: "about-vault", sectionId: "about", kind: "setting", nameKey: "settings.vaultHeading", targetTestId: "settings-vault-row" },
  { id: "about-language", sectionId: "about", kind: "setting", nameKey: "settings.language", descKey: "settings.languageDesc", extraKeys: ["settings.languageSystem"], targetTestId: "settings-language" },
  { id: "about-updates", sectionId: "about", kind: "setting", nameKey: "settings.update.title", extraKeys: ["settings.update.check"], targetTestId: "settings-update-section" },
  // ---- Configuration snapshot (#386) ----
  { id: "about-snapshot-export", sectionId: "about", kind: "setting", nameKey: "settings.snapshotExport", descKey: "settings.snapshotExportDesc", extraKeys: ["settings.snapshotHeading"], targetTestId: "settings-snapshot-export" },
  { id: "about-snapshot-import", sectionId: "about", kind: "setting", nameKey: "settings.snapshotImport", descKey: "settings.snapshotImportDesc", extraKeys: ["settings.snapshotHeading"], targetTestId: "settings-snapshot-import" },
  { id: "about-snapshot-import-panel", sectionId: "about", kind: "setting", nameKey: "settings.snapshotSelectSection", descKey: "settings.snapshotImportDesc", targetTestId: "settings-snapshot-import-panel" },
  { id: "about-snapshot-import-confirm", sectionId: "about", kind: "setting", nameKey: "settings.snapshotConfirmImport", targetTestId: "settings-snapshot-import-confirm" },
  { id: "about-snapshot-import-cancel", sectionId: "about", kind: "setting", nameKey: "settings.snapshotCancelImport", targetTestId: "settings-snapshot-import-cancel" },
  { id: "about-snapshot-reset-layout", sectionId: "about", kind: "setting", nameKey: "settings.snapshotResetLayout", descKey: "settings.snapshotResetLayoutDesc", extraKeys: ["settings.snapshotHeading"], targetTestId: "settings-snapshot-reset-layout" },
  { id: "about-snapshot-rollback", sectionId: "about", kind: "setting", nameKey: "settings.snapshotRollback", descKey: "settings.snapshotRollbackDesc", targetTestId: "settings-snapshot-rollback" },

  // ---- Graph prefs (#388: control lives in the graph settings panel) ----
  { id: "graph-include-edges", sectionId: "graphPrefs", kind: "setting", nameKey: "settings.graphIncludeEdges", descKey: "settings.graphIncludeEdgesDesc", targetTestId: "graph-include-edges" },
];

export function normalizeSearchText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

function textsForKey(key: I18nKey): string[] {
  return localizedTexts(key);
}

function makeEntry(def: SettingsSearchDef, groupKey?: I18nKey): SettingsSearchEntry {
  const label = def.nameKey ? t(def.nameKey) : (def.name ?? "");
  const group = def.groupKey ? t(def.groupKey) : (groupKey ? t(groupKey) : "");
  const parts = [
    ...(def.nameKey ? textsForKey(def.nameKey) : [def.name ?? ""]),
    ...(def.descKey ? textsForKey(def.descKey) : [def.desc ?? ""]),
    ...(def.groupKey ? textsForKey(def.groupKey) : (groupKey ? textsForKey(groupKey) : [])),
    ...(def.extraKeys ?? []).flatMap(textsForKey),
    def.pluginName ?? "",
    def.extraText ?? "",
    def.sectionId,
    def.targetTestId ?? "",
  ];
  return {
    id: def.id,
    sectionId: def.sectionId,
    kind: def.kind,
    label,
    group,
    plugin: def.pluginName,
    targetTestId: def.targetTestId,
    searchText: normalizeSearchText(parts.filter(Boolean).join(" ")),
  };
}

/** Build the full searchable index: fixed sections, setting rows, core-plugin
 *  rows, and the currently enabled dynamic `plugin:<id>` tabs. */
export function buildSettingsSearchIndex(
  pluginTabs: readonly PluginTabSearchInput[] = [],
): SettingsSearchEntry[] {
  const entries: SettingsSearchEntry[] = [];

  for (const group of NAV_GROUPS) {
    for (const item of group.items) {
      entries.push(
        makeEntry(
          {
            id: "section/" + item.id,
            sectionId: item.id,
            kind: "section",
            nameKey: item.labelKey,
            groupKey: group.titleKey,
          },
          group.titleKey,
        ),
      );
    }
  }

  for (const row of SETTING_ROW_INDEX) {
    const sectionId = row.sectionId as SectionId;
    entries.push(
      makeEntry(row, GROUP_BY_SECTION.get(sectionId) ?? "settings.navGroup.options"),
    );
  }

  for (const row of CORE_PLUGIN_ROWS) {
    entries.push(
      makeEntry({
        id: "core-plugin/" + row.id,
        sectionId: "core-plugins",
        kind: "core-plugin",
        nameKey: row.nameKey,
        descKey: row.descKey,
        extraKeys: row.noteKey ? [row.noteKey] : undefined,
        groupKey: "settings.section.corePlugins",
        targetTestId: `core-plugin-${row.id}`,
        extraText: row.settingsSection,
      }),
    );
  }

  for (const tab of pluginTabs) {
    entries.push(
      makeEntry({
        id: "plugin-tab/" + tab.id,
        sectionId: `plugin:${tab.id}`,
        kind: "plugin-tab",
        name: tab.name,
        desc: tab.description,
        pluginName: tab.name,
        groupKey: "settings.pluginSettingsGroup",
        extraText: `${tab.id} ${tab.pluginId}`,
      }),
    );
  }

  return entries;
}

/** Substring first, then all whitespace/punctuation-separated tokens. */
export function matchesSettingsEntry(entry: SettingsSearchEntry, query: string): boolean {
  const q = normalizeSearchText(query.trim());
  if (!q) return true;
  if (entry.searchText.includes(q)) return true;
  const tokens = q.split(/[\s,，、;；/]+/).filter(Boolean);
  return tokens.length > 1 && tokens.every((token) => entry.searchText.includes(token));
}

function scoreEntry(entry: SettingsSearchEntry, q: string): number {
  if (!matchesSettingsEntry(entry, q)) return -1;
  const label = normalizeSearchText(entry.label);
  if (label === q || label.startsWith(q)) return 3;
  if (label.includes(q)) return 2;
  return 1;
}

/** Ranked matches (name > description/group > plugin), capped at `limit`. */
export function searchSettingsEntries(
  entries: readonly SettingsSearchEntry[],
  query: string,
  limit = 40,
): SettingsSearchEntry[] {
  const q = normalizeSearchText(query.trim());
  if (!q) return [];
  const scored = entries
    .map((entry, index) => ({ entry, index, score: scoreEntry(entry, q) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map((item) => item.entry);
}

/** Section ids that should remain visible in the sidebar while a query is active. */
export function matchedSectionIds(
  entries: readonly SettingsSearchEntry[],
  query: string,
): Set<string> {
  return new Set(searchSettingsEntries(entries, query, entries.length).map((e) => e.sectionId));
}

/** Human-readable section label for results / sidebar. */
export function sectionLabel(sectionId: string): string {
  const key = SECTION_LABEL_BY_ID.get(sectionId as SectionId);
  if (key) return t(key);
  if (sectionId.startsWith("plugin:")) return sectionId.slice("plugin:".length);
  return sectionId;
}
