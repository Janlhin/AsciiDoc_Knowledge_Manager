import { useEffect, useState } from "react";
import { useApp } from "@app/AppContext";
import {
  reviewDueField,
  reviewMaxPerDay,
  setReviewDueField,
  setReviewMaxPerDay,
  sanitizeReviewDueField,
  searchConfirmBatchSize,
  setSearchConfirmBatchSize,
  attachmentDedupeByHash,
  setAttachmentDedupeByHash,
} from "@core/settingsBatch3";
import {
  spellcheckEnabled,
  setSpellcheckEnabled,
  strictLineBreaks,
  setStrictLineBreaks,
  showViewModeToggle,
  setShowViewModeToggle,
  focusNewTab,
  setFocusNewTab,
  hideReferenceMarks,
  setHideReferenceMarks,
  rightToLeft,
  setRightToLeft,
  autoPairBrackets,
  setAutoPairBrackets,
  autoPairMarkdown,
  setAutoPairMarkdown,
  smartLists,
  setSmartLists,
  vimMode,
  setVimMode,
  pasteHtmlAsSyntax,
  setPasteHtmlAsSyntax,
  showBacklinksInDocument,
  setShowBacklinksInDocument,
  foldHeading,
  setFoldHeading,
  rememberCursorPerFile,
  setRememberCursorPerFile,
  defaultNewTabMode,
  setDefaultNewTabMode,
  setDefaultPreviewMode,
  defaultEditMode,
  setDefaultEditMode,
  tabIndentSize,
  setTabIndentSize,
  indentUsingTabs,
  setIndentUsingTabs,
  deleteConfirm,
  setDeleteConfirm,
  attachmentDeleteMode,
  setAttachmentDeleteMode,
  type AttachmentDeleteMode,
  adocXrefOpenMode,
  setAdocXrefOpenMode,
  adocCompletionEnabled,
  setAdocCompletionEnabled,
  adocCompletionMaxItems,
  setAdocCompletionMaxItems,
  adocCompletionRankByRecent,
  setAdocCompletionRankByRecent,
  pasteHtmlAsSyntax,
  setPasteHtmlAsSyntax,
  rememberCursorPerFile,
  setRememberCursorPerFile,
} from "@core/appearance";
import { exportPreserveInternalLinks, setExportPreserveInternalLinks } from "@core/export";
import {
  ADOC_COMPLETION_MAX_ITEMS_RANGE,
  adocCompletionEnabled,
  setAdocCompletionEnabled,
  adocCompletionMaxItems,
  setAdocCompletionMaxItems,
  adocCompletionRankByRecent,
  setAdocCompletionRankByRecent,
  adocInsertLinkSyntax,
  setAdocInsertLinkSyntax,
  adocAttributeHeaderAsProperties,
  setAdocAttributeHeaderAsProperties,
  auditRespectExcludedFiles,
  setAuditRespectExcludedFiles,
} from "@core/issue388Settings";
import { excludedRaw, setExcludedFiles } from "@core/excludedFiles";
import {
  LARGE_NOTE_WARN_KB_MAX,
  LARGE_NOTE_WARN_KB_MIN,
  largeNoteEditorWarnKb,
  setLargeNoteEditorWarnKb,
} from "@core/largeNote";
import {
  attachmentFolder,
  setAttachmentFolder,
  attachmentDedupeByHash,
  setAttachmentDedupeByHash,
  decodeAttachmentMode,
  encodeAttachmentMode,
  coerceAttachmentMode,
  type AttachmentMode,
} from "@core/attachments";
import {
  newNoteLocation,
  setNewNoteLocation,
  newNoteFolder,
  setNewNoteFolder,
  newNoteFormat,
  setNewNoteFormat,
} from "@core/newNote";
import { quickCaptureFolder, setQuickCaptureFolder } from "@core/quickCapture";
import { uriLinksEnabled, setUriLinksEnabled } from "@core/obsidianUri";
import {
  restrictAdocPassthrough,
  setRestrictAdocPassthrough,
} from "@core/security";
import {
  respectHeaderAttributes,
  setRespectHeaderAttributes,
} from "@core/adocRenderSettings";
  adocAttributeHeaderAsProperties,
  setAdocAttributeHeaderAsProperties,
} from "@core/adocProperties";
import { useI18n } from "@core/i18n";
import { autoUpdateLinks, setAutoUpdateLinks } from "@core/linkRewrite";
import {
  adocInsertLinkSyntax,
  linkPathFormat,
  linkUseMarkdown,
  setAdocInsertLinkSyntax,
  setLinkPathFormat,
  setLinkUseMarkdown,
} from "@core/linkFormat";
import {
  exportPreserveInternalLinks,
  setExportPreserveInternalLinks,
} from "@core/exportSettings";
import { useStore } from "@core/store";
import { coerceNewNoteFormat } from "@core/newNote";
import {
  searchConfirmBatchSize,
  setSearchConfirmBatchSize,
} from "@core/searchBulkSettings";

export { EditorSection, FilesAndLinksSection };

/* ---------------- Editor ---------------- */

function EditorSection() {
  const app = useApp();
  const t = useI18n();
  /* R50: editor spellcheck (display controls moved to AppearanceSection, #261) */
  const spell = useStore(spellcheckEnabled);
  const strict = useStore(strictLineBreaks);
  const viewModeToggle = useStore(showViewModeToggle);
  const focusNew = useStore(focusNewTab);
  const hideRefMarks = useStore(hideReferenceMarks);
  const rtl = useStore(rightToLeft);
  const autoPair = useStore(autoPairBrackets);
  const autoPairMd = useStore(autoPairMarkdown);
  const adocCompletionOn = useStore(adocCompletionEnabled);
  const adocCompletionMax = useStore(adocCompletionMaxItems);
  const adocRankRecent = useStore(adocCompletionRankByRecent);
  const smartList = useStore(smartLists);
  const vim = useStore(vimMode);
  const smartHtmlPaste = useStore(pasteHtmlAsSyntax);
  const backlinksInDoc = useStore(showBacklinksInDocument);
  const foldH = useStore(foldHeading);
  const rememberCursor = useStore(rememberCursorPerFile);
  const adocHeaderProps = useStore(adocAttributeHeaderAsProperties);
  const newTabMode = useStore(defaultNewTabMode);
  const defaultPreview = newTabMode === "preview";
  const editMode = useStore(defaultEditMode);
  /* Issue #405 (settings batch 2) — smart paste / reading breakpoint */
  const pasteHtmlSyntax = useStore(pasteHtmlAsSyntax);
  const rememberCursor = useStore(rememberCursorPerFile);
  /* R92: editor indentation — indent using tabs + tab indent size */
  const useTabs = useStore(indentUsingTabs);
  const indentSize = useStore(tabIndentSize);
  /* Issue #404: large-note editing guard threshold (KB) */
  const warnKb = useStore(largeNoteEditorWarnKb);
  /* R22: in-document properties display (visible | hidden | source) */
  const propsDisplay = useStore(app.workspace.propertiesInDocument);
  /* Issue #482: review queue (due field + daily cap). Drafts commit on blur /
     Enter so a partially typed field name is never sanitized mid-keystroke. */
  const reviewDue = useStore(reviewDueField);
  const reviewMax = useStore(reviewMaxPerDay);
  const [dueDraft, setDueDraft] = useState(reviewDue);
  const [maxDraft, setMaxDraft] = useState(String(reviewMax));
  useEffect(() => {
    setDueDraft(reviewDue);
  }, [reviewDue]);
  useEffect(() => {
    setMaxDraft(String(reviewMax));
  }, [reviewMax]);
  const commitDueField = (): void => {
    const next = sanitizeReviewDueField(dueDraft);
    setReviewDueField(next);
    setDueDraft(next);
  };
  const commitMaxPerDay = (): void => {
    const raw = maxDraft.trim();
    if (/^\d+$/.test(raw)) setReviewMaxPerDay(Number(raw));
    setMaxDraft(String(reviewMaxPerDay.get()));
  };
  /* #388: AsciiDoc completion skeleton */
  const completionEnabled = useStore(adocCompletionEnabled);
  const completionMax = useStore(adocCompletionMaxItems);
  const completionRankRecent = useStore(adocCompletionRankByRecent);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.editorHeading")}</h2>

      {/* R233: always focus new tabs — switch to a file opened in a new tab (Obsidian "Always focus new tabs", default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.focusNewTab")}</div>
          <div className="setting-desc">{t("settings.focusNewTabDesc")}</div>
        </div>
        <button
          className={`settings-toggle${focusNew ? " is-on" : ""}`}
          role="switch"
          aria-checked={focusNew}
          aria-label={t("settings.focusNewTab")}
          data-testid="settings-focus-new-tab-toggle"
          onClick={() => setFocusNewTab(!focusNew)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R272: Obsidian's "默认视图模式" becomes an orthogonal pair here: a single
          "默认打开预览模式" switch (Reading view ⇄ editing) × the "默认编辑模式"
          live/source dropdown. The combined `defaultNewTabMode` stays the single
          source of truth consumed by workspace.openFile; the switch reads/writes it
          (preview ⇄ the remembered edit mode) and the edit-mode dropdown remembers
          live/source so toggling preview off lands there. The Ctrl+E cycle command
          (App.tsx) drives the same store, so the switch stays in sync with it. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.defaultPreviewMode")}</div>
          <div className="setting-desc">{t("settings.defaultPreviewModeDesc")}</div>
        </div>
        <button
          className={`settings-toggle${defaultPreview ? " is-on" : ""}`}
          role="switch"
          aria-checked={defaultPreview}
          aria-label={t("settings.defaultPreviewMode")}
          data-testid="settings-default-preview-toggle"
          onClick={() => setDefaultPreviewMode(!defaultPreview)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.defaultEditMode")}</div>
          <div className="setting-desc">{t("settings.defaultEditModeDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-newtab-editmode"
          value={editMode}
          aria-label={t("settings.defaultEditMode")}
          onChange={(e) => {
            const m = e.target.value === "source" ? "source" : "live";
            setDefaultEditMode(m);
            // when already in editing view, the combined value follows the edit-mode change
            if (newTabMode !== "preview") setDefaultNewTabMode(m);
          }}
        >
          <option value="live">{t("settings.modeLive")}</option>
          <option value="source">{t("settings.modeSource")}</option>
        </select>
      </div>

      {/* R229: show the edit/read view-mode toggle button on each tab (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.showViewModeToggle")}</div>
          <div className="setting-desc">{t("settings.showViewModeToggleDesc")}</div>
        </div>
        <button
          className={`settings-toggle${viewModeToggle ? " is-on" : ""}`}
          role="switch"
          aria-checked={viewModeToggle}
          aria-label={t("settings.showViewModeToggle")}
          data-testid="settings-view-mode-toggle"
          onClick={() => setShowViewModeToggle(!viewModeToggle)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R87: strict line breaks (reading view); OFF = single newline → <br> (Obsidian default) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.strictLineBreaks")}</div>
          <div className="setting-desc">{t("settings.strictLineBreaksDesc")}</div>
        </div>
        <button
          className={`settings-toggle${strict ? " is-on" : ""}`}
          role="switch"
          aria-checked={strict}
          aria-label={t("settings.strictLineBreaks")}
          data-testid="settings-strict-linebreaks-toggle"
          onClick={() => setStrictLineBreaks(!strict)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* ---- R22: in-document properties display ---- */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.propertiesDisplay")}</div>
          <div className="setting-desc">{t("settings.propertiesDisplayDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-properties-display"
          value={propsDisplay}
          aria-label={t("settings.propertiesDisplay")}
          onChange={(e) =>
            app.workspace.setPropertiesInDocument(
              e.target.value === "hidden" ? "hidden" : e.target.value === "source" ? "source" : "visible",
            )
          }
        >
          <option value="visible">{t("settings.propertiesVisible")}</option>
          <option value="hidden">{t("settings.propertiesHidden")}</option>
          <option value="source">{t("settings.propertiesSource")}</option>
        </select>
      </div>

      {/* Issue #379: `.adoc` `:attr:` document header as edit properties */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocAttributeHeaderAsProperties")}</div>
          <div className="setting-desc">{t("settings.adocAttributeHeaderAsPropertiesDesc")}</div>
        </div>
        <button
          className={`settings-toggle${adocHeaderProps ? " is-on" : ""}`}
          role="switch"
          aria-checked={adocHeaderProps}
          aria-label={t("settings.adocAttributeHeaderAsProperties")}
          data-testid="settings-adoc-header-properties-toggle"
          onClick={() => setAdocAttributeHeaderAsProperties(!adocHeaderProps)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R156: allow folding heading sections (Obsidian "Fold heading", default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.foldHeading")}</div>
          <div className="setting-desc">{t("settings.foldHeadingDesc")}</div>
        </div>
        <button
          className={`settings-toggle${foldH ? " is-on" : ""}`}
          role="switch"
          aria-checked={foldH}
          aria-label={t("settings.foldHeading")}
          data-testid="settings-fold-heading-toggle"
          onClick={() => setFoldHeading(!foldH)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* #396: remember per-file reading breakpoint (line + inline offset + scrollTop, default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.rememberCursorPerFile")}</div>
          <div className="setting-desc">{t("settings.rememberCursorPerFileDesc")}</div>
        </div>
        <button
          className={`settings-toggle${rememberCursor ? " is-on" : ""}`}
          role="switch"
          aria-checked={rememberCursor}
          aria-label={t("settings.rememberCursorPerFile")}
          data-testid="settings-remember-cursor-per-file-toggle"
          onClick={() => setRememberCursorPerFile(!rememberCursor)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R224: hide reference marks — live preview reveals syntax only at cursor (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.hideReferenceMarks")}</div>
          <div className="setting-desc">{t("settings.hideReferenceMarksDesc")}</div>
        </div>
        <button
          className={`settings-toggle${hideRefMarks ? " is-on" : ""}`}
          role="switch"
          aria-checked={hideRefMarks}
          aria-label={t("settings.hideReferenceMarks")}
          data-testid="settings-hide-reference-marks-toggle"
          onClick={() => setHideReferenceMarks(!hideRefMarks)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R226: right-to-left — default editor + reading view text direction (default OFF) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.rightToLeft")}</div>
          <div className="setting-desc">{t("settings.rightToLeftDesc")}</div>
        </div>
        <button
          className={`settings-toggle${rtl ? " is-on" : ""}`}
          role="switch"
          aria-checked={rtl}
          aria-label={t("settings.rightToLeft")}
          data-testid="settings-rtl-toggle"
          onClick={() => setRightToLeft(!rtl)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R154: show linked mentions at the bottom of the note (Obsidian "Backlink in
          document", default OFF) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.backlinksInDocument")}</div>
          <div className="setting-desc">{t("settings.backlinksInDocumentDesc")}</div>
        </div>
        <button
          className={`settings-toggle${backlinksInDoc ? " is-on" : ""}`}
          role="switch"
          aria-checked={backlinksInDoc}
          aria-label={t("settings.backlinksInDocument")}
          data-testid="settings-backlinks-indoc-toggle"
          onClick={() => setShowBacklinksInDocument(!backlinksInDoc)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* Issue #405 (settings batch 2): HTML smart paste (default OFF) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.pasteHtmlAsSyntax")}</div>
          <div className="setting-desc">{t("settings.pasteHtmlAsSyntaxDesc")}</div>
        </div>
        <button
          className={`settings-toggle${pasteHtmlSyntax ? " is-on" : ""}`}
          role="switch"
          aria-checked={pasteHtmlSyntax}
          aria-label={t("settings.pasteHtmlAsSyntax")}
          data-testid="settings-paste-html-as-syntax-toggle"
          onClick={() => setPasteHtmlAsSyntax(!pasteHtmlSyntax)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* Issue #405 (settings batch 2): remember cursor / scroll per note (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.rememberCursorPerFile")}</div>
          <div className="setting-desc">{t("settings.rememberCursorPerFileDesc")}</div>
        </div>
        <button
          className={`settings-toggle${rememberCursor ? " is-on" : ""}`}
          role="switch"
          aria-checked={rememberCursor}
          aria-label={t("settings.rememberCursorPerFile")}
          data-testid="settings-remember-cursor-per-file-toggle"
          onClick={() => setRememberCursorPerFile(!rememberCursor)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-behavior">{t("settings.subheaderBehavior")}</h3>

      {/* R50: editor spellcheck (browser squiggles on the CM contentDOM, default OFF) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.spellcheck")}</div>
        </div>
        <button
          className={`settings-toggle${spell ? " is-on" : ""}`}
          role="switch"
          aria-checked={spell}
          aria-label={t("settings.spellcheck")}
          data-testid="settings-spellcheck-toggle"
          onClick={() => setSpellcheckEnabled(!spell)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R153: auto-pair brackets while typing (Obsidian "Auto pair brackets", default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.autoPairBrackets")}</div>
          <div className="setting-desc">{t("settings.autoPairBracketsDesc")}</div>
        </div>
        <button
          className={`settings-toggle${autoPair ? " is-on" : ""}`}
          role="switch"
          aria-checked={autoPair}
          aria-label={t("settings.autoPairBrackets")}
          data-testid="settings-autopair-toggle"
          onClick={() => setAutoPairBrackets(!autoPair)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R225: auto-pair Markdown syntax while typing (Obsidian "Auto pair Markdown syntax", default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.autoPairMarkdown")}</div>
          <div className="setting-desc">{t("settings.autoPairMarkdownDesc")}</div>
        </div>
        <button
          className={`settings-toggle${autoPairMd ? " is-on" : ""}`}
          role="switch"
          aria-checked={autoPairMd}
          aria-label={t("settings.autoPairMarkdown")}
          data-testid="settings-autopair-markdown-toggle"
          onClick={() => setAutoPairMarkdown(!autoPairMd)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* #380: AsciiDoc smart completion — independent of autoPairMarkdown */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocCompletionEnabled")}</div>
          <div className="setting-desc">{t("settings.adocCompletionEnabledDesc")}</div>
        </div>
        <button
          className={`settings-toggle${adocCompletionOn ? " is-on" : ""}`}
          role="switch"
          aria-checked={adocCompletionOn}
          aria-label={t("settings.adocCompletionEnabled")}
          data-testid="settings-adoc-completion-enabled"
          onClick={() => setAdocCompletionEnabled(!adocCompletionOn)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* #380: cap the xref popup to keep large vaults responsive (10–200, default 40) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocCompletionMaxItems")}</div>
          <div className="setting-desc">{t("settings.adocCompletionMaxItemsDesc")}</div>
        </div>
        <div className="settings-slider">
          <input
            type="range"
            min={10}
            max={200}
            step={1}
            value={adocCompletionMax}
            aria-label={t("settings.adocCompletionMaxItems")}
            data-testid="settings-adoc-completion-max-items"
            onChange={(e) => setAdocCompletionMaxItems(Number(e.target.value))}
          />
          <span className="settings-slider-value" data-testid="settings-adoc-completion-max-items-value">
            {adocCompletionMax}
          </span>
        </div>
      </div>

      {/* #380: rank by recent opens / reference frequency */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocCompletionRankByRecent")}</div>
          <div className="setting-desc">{t("settings.adocCompletionRankByRecentDesc")}</div>
        </div>
        <button
          className={`settings-toggle${adocRankRecent ? " is-on" : ""}`}
          role="switch"
          aria-checked={adocRankRecent}
          aria-label={t("settings.adocCompletionRankByRecent")}
          data-testid="settings-adoc-completion-rank-recent"
          onClick={() => setAdocCompletionRankByRecent(!adocRankRecent)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R232: Smart lists — auto indentation and list item placement (Obsidian "Smart lists", default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.smartLists")}</div>
          <div className="setting-desc">{t("settings.smartListsDesc")}</div>
        </div>
        <button
          className={`settings-toggle${smartList ? " is-on" : ""}`}
          role="switch"
          aria-checked={smartList}
          aria-label={t("settings.smartLists")}
          data-testid="settings-smart-lists-toggle"
          onClick={() => setSmartLists(!smartList)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* #394: smart paste HTML as target-format syntax (default OFF — zero regression for plain text) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.pasteHtmlAsSyntax")}</div>
          <div className="setting-desc">{t("settings.pasteHtmlAsSyntaxDesc")}</div>
        </div>
        <button
          className={`settings-toggle${smartHtmlPaste ? " is-on" : ""}`}
          role="switch"
          aria-checked={smartHtmlPaste}
          aria-label={t("settings.pasteHtmlAsSyntax")}
          data-testid="settings-paste-html-as-syntax-toggle"
          onClick={() => setPasteHtmlAsSyntax(!smartHtmlPaste)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R92: indent using tabs (default ON = Obsidian) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.indentUsingTabs")}</div>
          <div className="setting-desc">{t("settings.indentUsingTabsDesc")}</div>
        </div>
        <button
          className={`settings-toggle${useTabs ? " is-on" : ""}`}
          role="switch"
          aria-checked={useTabs}
          aria-label={t("settings.indentUsingTabs")}
          data-testid="settings-indent-tabs-toggle"
          onClick={() => setIndentUsingTabs(!useTabs)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R92: tab indent size (default 4 = Obsidian) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.tabIndentSize")}</div>
          <div className="setting-desc">{t("settings.tabIndentSizeDesc")}</div>
        </div>
        {/* R271: Obsidian renders 制表符宽度 as a 1–8 slider (reference 01-编辑器-02), not a
            segmented control — match the form (setTabIndentSize already clamps to 1–8). */}
        <div className="settings-slider">
          <input
            type="range"
            min={1}
            max={8}
            step={1}
            value={indentSize}
            aria-label={t("settings.tabIndentSize")}
            data-testid="settings-tab-indent-size"
            onChange={(e) => setTabIndentSize(Number(e.target.value))}
          />
          <span className="settings-slider-value" data-testid="settings-tab-indent-size-value">
            {indentSize}
          </span>
        </div>
      </div>

      {/* Issue #404: oversized text notes ask (read-only preview / edit anyway)
          above this threshold; attachments are unaffected. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.largeNoteWarnKb")}</div>
          <div className="setting-desc">{t("settings.largeNoteWarnKbDesc")}</div>
        </div>
        <div className="settings-slider">
          <input
            className="settings-text-input"
            type="number"
            min={LARGE_NOTE_WARN_KB_MIN}
            max={LARGE_NOTE_WARN_KB_MAX}
            step={64}
            value={warnKb}
            aria-label={t("settings.largeNoteWarnKb")}
            data-testid="settings-large-note-warn-kb"
            onChange={(e) => {
              const n = Number.parseInt(e.target.value, 10);
              if (Number.isFinite(n)) setLargeNoteEditorWarnKb(n);
            }}
          />
          <span className="settings-slider-value" data-testid="settings-large-note-warn-kb-value">
            KB
          </span>
        </div>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-editor-advanced">{t("settings.subheaderAdvanced")}</h3>

      {/* R253: Vim key bindings — @replit/codemirror-vim in the editor (Obsidian "Vim 模式", Editor › Advanced per reference/01-编辑器.md, default OFF) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.vimMode")}</div>
          <div className="setting-desc">{t("settings.vimModeDesc")}</div>
        </div>
        <button
          className={`settings-toggle${vim ? " is-on" : ""}`}
          role="switch"
          aria-checked={vim}
          aria-label={t("settings.vimMode")}
          data-testid="settings-vim-mode-toggle"
          onClick={() => setVimMode(!vim)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* Issue #482: spaced-repetition review queue — due-date field key + daily cap */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.reviewDueField")}</div>
          <div className="setting-desc">{t("settings.reviewDueFieldDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={dueDraft}
          placeholder="review_due"
          spellCheck={false}
          aria-label={t("settings.reviewDueField")}
          data-testid="settings-review-due-field"
          onChange={(e) => setDueDraft(e.target.value)}
          onBlur={commitDueField}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.reviewMaxPerDay")}</div>
          <div className="setting-desc">{t("settings.reviewMaxPerDayDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="number"
          min={1}
          max={999}
          step={1}
          value={maxDraft}
          aria-label={t("settings.reviewMaxPerDay")}
          data-testid="settings-review-max-per-day"
          onChange={(e) => setMaxDraft(e.target.value)}
          onBlur={commitMaxPerDay}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      </div>
      {/* #388: AsciiDoc xref / attribute / anchor completion */}
          <div className="setting-name">{t("settings.adocCompletionEnabled")}</div>
          <div className="setting-desc">{t("settings.adocCompletionEnabledDesc")}</div>
        <button
          className={`settings-toggle${completionEnabled ? " is-on" : ""}`}
          role="switch"
          aria-checked={completionEnabled}
          aria-label={t("settings.adocCompletionEnabled")}
          data-testid="settings-adoc-completion-enabled"
          onClick={() => setAdocCompletionEnabled(!completionEnabled)}
        >
          <span className="settings-toggle-thumb" />
        </button>
          <div className="setting-name">{t("settings.adocCompletionMaxItems")}</div>
          <div className="setting-desc">{t("settings.adocCompletionMaxItemsDesc")}</div>
          min={ADOC_COMPLETION_MAX_ITEMS_RANGE.min}
          max={ADOC_COMPLETION_MAX_ITEMS_RANGE.max}
          value={completionMax}
          aria-label={t("settings.adocCompletionMaxItems")}
          data-testid="settings-adoc-completion-max-items"
          onChange={(e) => {
            const n = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(n)) setAdocCompletionMaxItems(n);
          <div className="setting-name">{t("settings.adocCompletionRankByRecent")}</div>
          <div className="setting-desc">{t("settings.adocCompletionRankByRecentDesc")}</div>
        <button
          className={`settings-toggle${completionRankRecent ? " is-on" : ""}`}
          role="switch"
          aria-checked={completionRankRecent}
          aria-label={t("settings.adocCompletionRankByRecent")}
          data-testid="settings-adoc-completion-rank-recent"
          onClick={() => setAdocCompletionRankByRecent(!completionRankRecent)}
        >
          <span className="settings-toggle-thumb" />
        </button>
    </section>
  );
}

/* ---------------- Files & links ---------------- */

function FilesAndLinksSection() {
  const app = useApp();
  const t = useI18n();
  const autoUpdate = useStore(autoUpdateLinks);
  const preserveExportLinks = useStore(exportPreserveInternalLinks);
  const askDelete = useStore(deleteConfirm);
  const attachMode = useStore(attachmentDeleteMode);
  const dedupeByHash = useStore(attachmentDedupeByHash);
  const useMdLinks = useStore(linkUseMarkdown);
  const linkPath = useStore(linkPathFormat);
  const adocSyntax = useStore(adocInsertLinkSyntax);
  const xrefMode = useStore(adocXrefOpenMode);
  /* R89: default location for new notes */
  const newNoteLoc = useStore(newNoteLocation);
  const newNoteFolderVal = useStore(newNoteFolder);
  const newNoteFmt = useStore(newNoteFormat);
  /* #397: Quick Capture folder (default "00 Inbox", validated via newNote.ts) */
  const quickFolder = useStore(quickCaptureFolder);
  /* R273: attachment folder location — Obsidian renders this as a dropdown
     (root / specified / current / subfolder) + a conditional path input, where
     the mode is encoded into the single attachmentFolder string. Hold the mode +
     path in local state (seeded fresh on mount — the section remounts per open)
     so clearing the path field doesn't visibly collapse the dropdown to another
     mode. */
  const [attachLoc, setAttachLoc] = useState(() => decodeAttachmentMode(attachmentFolder.get()));
  const applyAttachLoc = (mode: AttachmentMode, path: string): void => {
    setAttachLoc({ mode, path });
    setAttachmentFolder(encodeAttachmentMode(mode, path));
  };
  /* R96: excluded files (search/graph/explorer filter) */
  const excluded = useStore(excludedRaw);
  /* #472: search-result bulk actions → second-confirm threshold */
  const batchConfirmSize = useStore(searchConfirmBatchSize);
  /* R275: enable obsidian:// URI in-app routing (Files & Links → Advanced). */
  const uriLinks = useStore(uriLinksEnabled);
  const restrictAdoc = useStore(restrictAdocPassthrough);
  const respectAdocHeader = useStore(respectHeaderAttributes);
  /* Issue #482: batch-action confirm threshold + attachment dedupe by hash. */
  const batchSize = useStore(searchConfirmBatchSize);
  const [batchDraft, setBatchDraft] = useState(String(batchSize));
  useEffect(() => {
    setBatchDraft(String(batchSize));
  }, [batchSize]);
  const commitBatchSize = (): void => {
    const raw = batchDraft.trim();
    if (/^\d+$/.test(raw)) setSearchConfirmBatchSize(Number(raw));
    setBatchDraft(String(searchConfirmBatchSize.get()));
  };
  const dedupe = useStore(attachmentDedupeByHash);
  /* Issue #405 (settings batch 2): batch HTML export rewrites internal links */
  const exportPreserveLinks = useStore(exportPreserveInternalLinks);
  /* Issue #405: Quick Capture destination folder (default "00 Inbox"). The capture
     flow itself is owned by the authoritative Quick Capture implementation (PR #592,
     src/core/quickCapture.ts); until those branches merge this settings skeleton
     wires the SAME literal key directly (no cross-branch import), so the merge
     resolves to a single quickCapture module with no duplicated store. */
  const QUICK_CAPTURE_FOLDER_KEY = "geode.quickCaptureFolder";
  const QUICK_CAPTURE_FOLDER_DEFAULT = "00 Inbox";
  const [captureFolder, setCaptureFolder] = useState(() => {
    try {
      return localStorage.getItem(QUICK_CAPTURE_FOLDER_KEY) ?? QUICK_CAPTURE_FOLDER_DEFAULT;
    } catch {
      return QUICK_CAPTURE_FOLDER_DEFAULT;
    }
  });
  const applyCaptureFolder = (folder: string): void => {
    setCaptureFolder(folder);
    try {
      localStorage.setItem(QUICK_CAPTURE_FOLDER_KEY, folder);
    } catch {
      /* storage unavailable — session-only */
    }
  /* #388: link insertion / header attributes / excluded-files audit scope */
  const insertLinkSyntax = useStore(adocInsertLinkSyntax);
  const headerAsProperties = useStore(adocAttributeHeaderAsProperties);
  const respectExcluded = useStore(auditRespectExcludedFiles);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.filesAndLinks")}</h2>

      {/* R89: default location for new notes (root / current folder / specified) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.newNoteLocation")}</div>
          <div className="setting-desc">{t("settings.newNoteLocationDesc")}</div>
        </div>
        {/* R271: Obsidian renders 新建笔记的存放位置 as a dropdown (reference 02-文件与链接-01),
            not a segmented control — match the form (same root/current/folder values + setter). */}
        <select
          className="settings-select"
          data-testid="settings-newnote-location"
          value={newNoteLoc}
          aria-label={t("settings.newNoteLocation")}
          onChange={(e) =>
            setNewNoteLocation(e.target.value === "current" ? "current" : e.target.value === "folder" ? "folder" : "root")
          }
        >
          <option value="root">{t("settings.newNoteLocationRoot")}</option>
          <option value="current">{t("settings.newNoteLocationCurrent")}</option>
          <option value="folder">{t("settings.newNoteLocationFolder")}</option>
        </select>
      </div>
      {newNoteLoc === "folder" && (
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.newNoteFolder")}</div>
          </div>
          <input
            className="settings-text-input"
            type="text"
            value={newNoteFolderVal}
            placeholder="Notes"
            spellCheck={false}
            aria-label={t("settings.newNoteFolder")}
            data-testid="settings-newnote-folder-path"
            onChange={(e) => setNewNoteFolder(e.target.value)}
          />
        </div>
      )}

      {/* #258: default format for new notes (.md / .adoc, default .md) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.newNoteFormat")}</div>
          <div className="setting-desc">{t("settings.newNoteFormatDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-newnote-format"
          value={newNoteFmt}
          aria-label={t("settings.newNoteFormat")}
          onChange={(e) =>
            setNewNoteFormat(coerceNewNoteFormat(e.target.value))
          }
        >
          <option value=".adoc">{t("settings.newNoteFormatAdoc")}</option>
          <option value=".md">{t("settings.newNoteFormatMd")}</option>
          <option value=".rst">{t("settings.newNoteFormatRst")}</option>
          <option value=".djot">{t("settings.newNoteFormatDjot")}</option>
          <option value=".txt">{t("settings.newNoteFormatTxt")}</option>
        </select>
      </div>

      {/* #397: Quick Capture Inbox folder */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.quickCaptureFolder")}</div>
          <div className="setting-desc">{t("settings.quickCaptureDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={quickFolder}
          placeholder="00 Inbox"
          spellCheck={false}
          aria-label={t("settings.quickCaptureFolder")}
          data-testid="settings-quick-capture-folder"
          onChange={(e) => setQuickCaptureFolder(e.target.value)}
        />
      </div>

      {/* Issue #405 (settings batch 2): quick capture destination folder —
          registered in the files-and-links section, unified with PR #592. */}
          value={captureFolder}
          onChange={(e) => applyCaptureFolder(e.target.value)}
      {/* R273: Obsidian renders 附件默认存放路径 as a dropdown (reference 02-文件与链接-01);
          Geode preserves the existing "assets" default and encodes the mode into the single attachmentFolder string. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.attachmentFolder")}</div>
          <div className="setting-desc">{t("settings.attachmentFolderDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-attachment-folder"
          value={attachLoc.mode}
          aria-label={t("settings.attachmentFolder")}
          onChange={(e) => applyAttachLoc(coerceAttachmentMode(e.target.value), attachLoc.path)}
        >
          <option value="root">{t("settings.attachmentLocationRoot")}</option>
          <option value="specified">{t("settings.attachmentLocationSpecified")}</option>
          <option value="current">{t("settings.attachmentLocationCurrent")}</option>
          <option value="subfolder">{t("settings.attachmentLocationSubfolder")}</option>
        </select>
      </div>
      {(attachLoc.mode === "specified" || attachLoc.mode === "subfolder") && (
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.attachmentFolderPath")}</div>
          </div>
          <input
            className="settings-text-input"
            type="text"
            value={attachLoc.path}
            placeholder="assets"
            spellCheck={false}
            aria-label={t("settings.attachmentFolderPath")}
            data-testid="settings-attachment-folder-path"
            onChange={(e) => applyAttachLoc(attachLoc.mode, e.target.value)}
          />
        </div>
      )}

      {/* Issue #479: reuse an existing attachment whose SHA-256 content matches
          (default ON) instead of writing a duplicate file. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.attachmentDedupe")}</div>
          <div className="setting-desc">{t("settings.attachmentDedupeDesc")}</div>
        </div>
        <button
          className={`settings-toggle${dedupeByHash ? " is-on" : ""}`}
          role="switch"
          aria-checked={dedupeByHash}
          aria-label={t("settings.attachmentDedupe")}
          data-testid="settings-attachment-dedupe-toggle"
          onClick={() => setAttachmentDedupeByHash(!dedupeByHash)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* Issue #482: reuse an existing attachment with identical SHA-256 content (default ON) */}
          className={`settings-toggle${dedupe ? " is-on" : ""}`}
          aria-checked={dedupe}
          onClick={() => setAttachmentDedupeByHash(!dedupe)}
      {/* Issue #482: batch actions touching more files than this ask first */}
          <div className="setting-name">{t("settings.searchConfirmBatchSize")}</div>
          <div className="setting-desc">{t("settings.searchConfirmBatchSizeDesc")}</div>
        <input
          className="settings-text-input"
          type="number"
          min={1}
          max={1000}
          step={1}
          value={batchDraft}
          aria-label={t("settings.searchConfirmBatchSize")}
          data-testid="settings-search-confirm-batch-size"
          onChange={(e) => setBatchDraft(e.target.value)}
          onBlur={commitBatchSize}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      <h3 className="settings-subheader" data-testid="settings-subheader-links">{t("settings.subheaderLinks")}</h3>

      {/* Issue #273: cross-file AsciiDoc xref default open mode (new window vs same-window overwrite). */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocXrefOpenMode")}</div>
          <div className="setting-desc">{t("settings.adocXrefOpenModeDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-adoc-xref-open-mode"
          value={xrefMode}
          aria-label={t("settings.adocXrefOpenMode")}
          onChange={(e) => setAdocXrefOpenMode(e.target.value === "same-window" ? "same-window" : "new-window")}
        >
          <option value="new-window">{t("settings.adocXrefNewWindow")}</option>
          <option value="same-window">{t("settings.adocXrefSameWindow")}</option>
        </select>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.linkPathFormat")}</div>
          <div className="setting-desc">{t("settings.linkPathFormatDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-link-path-format"
          value={linkPath}
          aria-label={t("settings.linkPathFormat")}
          onChange={(e) =>
            setLinkPathFormat(
              e.target.value === "relative" ? "relative" : e.target.value === "absolute" ? "absolute" : "shortest",
            )
          }
        >
          <option value="shortest">{t("settings.linkPathShortest")}</option>
          <option value="relative">{t("settings.linkPathRelative")}</option>
          <option value="absolute">{t("settings.linkPathAbsolute")}</option>
        </select>
      </div>

      {/* Issue #385: AsciiDoc link syntax (xref / xref-short / link-macro),
          shared by link insertion and unlinked-mention conversion. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocInsertLinkSyntax")}</div>
          <div className="setting-desc">{t("settings.adocInsertLinkSyntaxDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-adoc-insert-link-syntax"
          value={adocSyntax}
          aria-label={t("settings.adocInsertLinkSyntax")}
          onChange={(e) =>
            setAdocInsertLinkSyntax(
              e.target.value === "xref-short" || e.target.value === "link-macro"
                ? e.target.value
                : "xref",
            )
          }
        >
          <option value="xref">{t("settings.adocInsertLinkXref")}</option>
          <option value="xref-short">{t("settings.adocInsertLinkXrefShort")}</option>
          <option value="link-macro">{t("settings.adocInsertLinkMacro")}</option>
        </select>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.autoUpdateLinks")}</div>
          <div className="setting-desc">{t("settings.autoUpdateLinksDesc")}</div>
        </div>
        <button
          className={`settings-toggle${autoUpdate ? " is-on" : ""}`}
          role="switch"
          aria-checked={autoUpdate}
          aria-label={t("settings.autoUpdateLinks")}
          data-testid="settings-auto-update-links"
          onClick={() => setAutoUpdateLinks(!autoUpdate)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* #400: batch HTML site export — rewrite internal links to ./<page>.html */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.exportPreserveInternalLinks")}</div>
          <div className="setting-desc">{t("settings.exportPreserveInternalLinksDesc")}</div>
        </div>
        <button
          className={`settings-toggle${preserveExportLinks ? " is-on" : ""}`}
          role="switch"
          aria-checked={preserveExportLinks}
          aria-label={t("settings.exportPreserveInternalLinks")}
          data-testid="settings-export-preserve-internal-links"
          onClick={() => setExportPreserveInternalLinks(!preserveExportLinks)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* ---- R72 (㉞-c): new-link format ---- */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.linkUseMarkdown")}</div>
          <div className="setting-desc">{t("settings.linkUseMarkdownDesc")}</div>
        </div>
        <button
          className={`settings-toggle${useMdLinks ? " is-on" : ""}`}
          role="switch"
          aria-checked={useMdLinks}
          aria-label={t("settings.linkUseMarkdown")}
          data-testid="settings-link-use-markdown"
          onClick={() => setLinkUseMarkdown(!useMdLinks)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-trash">{t("settings.subheaderTrash")}</h3>

      {/* R242: confirm before deleting a file (Obsidian "Confirm file deletion", Trash group).
          Default ON for safety; OFF = Obsidian-faithful no-confirm (delete still → recoverable .trash). */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.deleteConfirm")}</div>
          <div className="setting-desc">{t("settings.deleteConfirmDesc")}</div>
        </div>
        <button
          className={`settings-toggle${askDelete ? " is-on" : ""}`}
          role="switch"
          aria-checked={askDelete}
          aria-label={t("settings.deleteConfirm")}
          data-testid="settings-delete-confirm-toggle"
          onClick={() => setDeleteConfirm(!askDelete)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R244: how to handle attachments used only by a note being deleted
          (Obsidian "Deleted attachments", Files & links). Default "ask" = faithful. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.attachmentDelete")}</div>
          <div className="setting-desc">{t("settings.attachmentDeleteDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-attachment-delete-mode"
          value={attachMode}
          aria-label={t("settings.attachmentDelete")}
          onChange={(e) => setAttachmentDeleteMode(e.target.value as AttachmentDeleteMode)}
        >
          <option value="ask">{t("settings.attachmentDeleteAsk")}</option>
          <option value="delete">{t("settings.attachmentDeleteDelete")}</option>
          <option value="keep">{t("settings.attachmentDeleteKeep")}</option>
        </select>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-advanced">{t("settings.subheaderAdvanced")}</h3>

      {/* R96: excluded files — patterns hidden from search/graph + dimmed in the tree */}
      <div className="setting-item setting-item-stacked">
        <div className="setting-info">
          <div className="setting-name">{t("settings.excludedFiles")}</div>
          <div className="setting-desc">{t("settings.excludedFilesDesc")}</div>
        </div>
        <textarea
          className="settings-textarea"
          value={excluded}
          rows={3}
          placeholder={"Archive/\n*.png\n{regex}^drafts/"}
          spellCheck={false}
          aria-label={t("settings.excludedFiles")}
          data-testid="settings-excluded-files"
          onChange={(e) => setExcludedFiles(e.target.value)}
        />
      </div>

      {/* #472: `adkm.search.confirmBatchSize` — second confirmation above this many selected files */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.searchConfirmBatchSize")}</div>
          <div className="setting-desc">{t("settings.searchConfirmBatchSizeDesc")}</div>
        </div>
        <input
          type="number"
          className="settings-text-input"
          min={0}
          step={1}
          value={batchConfirmSize}
          aria-label={t("settings.searchConfirmBatchSize")}
          data-testid="settings-search-confirm-batch-size"
          onChange={(e) => {
            if (e.target.value !== "") setSearchConfirmBatchSize(Number(e.target.value));
          }}
        />
      </div>

      {/* R275: enable obsidian:// URI in-app routing (Obsidian "Enable URI links", Advanced). */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.uriLinksEnabled")}</div>
          <div className="setting-desc">{t("settings.uriLinksEnabledDesc")}</div>
        </div>
        <button
          className={`settings-toggle${uriLinks ? " is-on" : ""}`}
          role="switch"
          aria-checked={uriLinks}
          aria-label={t("settings.uriLinksEnabled")}
          data-testid="settings-uri-links-enabled"
          onClick={() => setUriLinksEnabled(!uriLinks)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* A11: restricted AsciiDoc preview — neutralize raw-HTML passthrough. Default OFF. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.restrictAdocPassthrough")}</div>
          <div className="setting-desc">{t("settings.restrictAdocPassthroughDesc")}</div>
        </div>
        <button
          className={`settings-toggle${restrictAdoc ? " is-on" : ""}`}
          role="switch"
          aria-checked={restrictAdoc}
          aria-label={t("settings.restrictAdocPassthrough")}
          data-testid="settings-restrict-adoc-toggle"
          onClick={() => setRestrictAdocPassthrough(!restrictAdoc)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* #477: respect whitelisted AsciiDoc document-header render attributes. Default OFF. */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.respectAdocHeaderAttributes")}</div>
          <div className="setting-desc">{t("settings.respectAdocHeaderAttributesDesc")}</div>
        </div>
        <button
          className={`settings-toggle${respectAdocHeader ? " is-on" : ""}`}
          role="switch"
          aria-checked={respectAdocHeader}
          aria-label={t("settings.respectAdocHeaderAttributes")}
          data-testid="settings-respect-adoc-header-attributes-toggle"
          onClick={() => setRespectHeaderAttributes(!respectAdocHeader)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* Issue #405 (settings batch 2): preserve internal links in batch HTML exports. Default OFF. */}
          <div className="setting-name">{t("settings.exportPreserveInternalLinks")}</div>
          <div className="setting-desc">{t("settings.exportPreserveInternalLinksDesc")}</div>
          className={`settings-toggle${exportPreserveLinks ? " is-on" : ""}`}
          aria-checked={exportPreserveLinks}
          aria-label={t("settings.exportPreserveInternalLinks")}
          data-testid="settings-export-preserve-internal-links-toggle"
          onClick={() => setExportPreserveInternalLinks(!exportPreserveLinks)}
      {/* R228: rebuild the in-memory metadata cache (Obsidian "Rebuild vault cache", Advanced) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.rebuildCache")}</div>
          <div className="setting-desc">{t("settings.rebuildCacheDesc")}</div>
        </div>
        <button
          className="settings-action-btn"
          data-testid="settings-rebuild-cache"
          onClick={() => void app.commands.execute("app:rebuild-cache")}
        >
          {t("settings.rebuildCacheButton")}
        </button>
      </div>

      {/* #388: AsciiDoc link insertion syntax */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocInsertLinkSyntax")}</div>
          <div className="setting-desc">{t("settings.adocInsertLinkSyntaxDesc")}</div>
        </div>
        <select
          className="settings-select"
          value={insertLinkSyntax}
          aria-label={t("settings.adocInsertLinkSyntax")}
          data-testid="settings-adoc-insert-link-syntax"
          onChange={(e) => setAdocInsertLinkSyntax(e.target.value)}
        >
          <option value="xref">{t("settings.adocInsertLinkSyntaxXref")}</option>
          <option value="xref-short">{t("settings.adocInsertLinkSyntaxXrefShort")}</option>
          <option value="link-macro">{t("settings.adocInsertLinkSyntaxLinkMacro")}</option>
        </select>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.adocAttributeHeaderAsProperties")}</div>
          <div className="setting-desc">{t("settings.adocAttributeHeaderAsPropertiesDesc")}</div>
        </div>
        <button
          className={`settings-toggle${headerAsProperties ? " is-on" : ""}`}
          role="switch"
          aria-checked={headerAsProperties}
          aria-label={t("settings.adocAttributeHeaderAsProperties")}
          data-testid="settings-adoc-attribute-header-as-properties"
          onClick={() => setAdocAttributeHeaderAsProperties(!headerAsProperties)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.auditRespectExcludedFiles")}</div>
          <div className="setting-desc">{t("settings.auditRespectExcludedFilesDesc")}</div>
        </div>
        <button
          className={`settings-toggle${respectExcluded ? " is-on" : ""}`}
          role="switch"
          aria-checked={respectExcluded}
          aria-label={t("settings.auditRespectExcludedFiles")}
          data-testid="settings-audit-respect-excluded-files"
          onClick={() => setAuditRespectExcludedFiles(!respectExcluded)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
    </section>
  );
}

