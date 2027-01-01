/**
 * R50 Appearance settings — readable line length + editor spellcheck (#⑲).
 * Mirrors the localStorage-backed Store + setter pattern (autoUpdateLinks /
 * templateFolder / dailyNoteFolder). App-level zoom reuses workspace.fontSize
 * (commands in App.tsx). Defaults (issue #259 / #260): line numbers ON,
 * readable line ON with a 70em cap, spellcheck OFF.
 */
import { Store } from "./store";
import { focusMode } from "./focusMode";
import {
  READABLE_LINE_WIDTH_DEFAULT,
  clampReadableLineWidth,
} from "./readableWidth";
import type { ExplorerSortKey } from "./vault";
import { formatOfPath } from "./parsers/indexable";

const READABLE_KEY = "geode.readableLineLength";
const READABLE_WIDTH_KEY = "geode.readableLineWidth";
const SPELLCHECK_KEY = "geode.spellcheck";
const ACCENT_KEY = "geode.accentColor";

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

function persistBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Cap the editor/preview body width, centered (default ON = the prior
 *  always-on behavior). OFF → full width via `--readable-line-width: none`; the
 *  editor + preview CSS read `var(--readable-line-width, 70em)`. */
export const readableLineLength = new Store<boolean>(readBool(READABLE_KEY, true));

/* Bounds live in ./readableWidth so they can be verified without a DOM. */
export {
  READABLE_LINE_WIDTH_DEFAULT,
  READABLE_LINE_WIDTH_MAX,
  READABLE_LINE_WIDTH_MIN,
} from "./readableWidth";

function readNumber(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  } catch {
    return fallback;
  }
}

/** Width of that column, in `em` — only consulted while the toggle is ON.
 *  Anything unreadable or out of range falls back to a sane column. */
export const readableLineWidth = new Store<number>(
  clampReadableLineWidth(readNumber(READABLE_WIDTH_KEY, READABLE_LINE_WIDTH_DEFAULT)),
);

function applyReadableLineLength(on: boolean): void {
  try {
    // #475: focus writing mode enforces the readable column even when the
    // user's own toggle is OFF; exiting re-applies `on` and restores it.
    document.documentElement.style.setProperty(
      "--readable-line-width",
      on || focusMode.get() ? `${readableLineWidth.get()}em` : "none",
    );
  } catch {
    /* no DOM (non-browser test context) */
  }
}

/** Set the reading column width. Takes effect immediately while the toggle is
 *  ON; stored regardless, so re-enabling the toggle restores the chosen width. */
export function setReadableLineWidth(em: number): void {
  const clamped = clampReadableLineWidth(em);
  readableLineWidth.set(clamped);
  try {
    localStorage.setItem(READABLE_WIDTH_KEY, String(clamped));
  } catch {
    /* storage unavailable — session-only */
  }
  // #475: while focus mode is on, the enforced column must follow width changes
  // even if the user's own readable-line toggle is OFF.
  if (readableLineLength.get() || focusMode.get()) applyReadableLineLength(true);
}

export function setReadableLineLength(on: boolean): void {
  readableLineLength.set(on);
  persistBool(READABLE_KEY, on);
  applyReadableLineLength(on);
}

/** Editor spellcheck (browser squiggles on the CM contentDOM). Default OFF (prior
 *  behavior). EditorPane applies it per-view reactively via useStore. */
export const spellcheckEnabled = new Store<boolean>(readBool(SPELLCHECK_KEY, false));

export function setSpellcheckEnabled(on: boolean): void {
  spellcheckEnabled.set(on);
  persistBool(SPELLCHECK_KEY, on);
}

/** R226 (G8): Obsidian's "Right-to-left" — set the editor + reading view default text
 *  direction to RTL. Default OFF (LTR, prior behavior). Pure visual: EditorPane sets the CM
 *  contentDOM `dir` (CM6's native bidi handles cursor/selection) + the preview div `dir`. */
const RTL_KEY = "geode.rightToLeft";
export const rightToLeft = new Store<boolean>(readBool(RTL_KEY, false));

export function setRightToLeft(on: boolean): void {
  rightToLeft.set(on);
  persistBool(RTL_KEY, on);
}

/** R227 (G8): Obsidian's "Quick font size adjustment" — hold Ctrl/Cmd and scroll to change the
 *  font size. Default OFF (Obsidian default + zero-regression — Geode had no wheel zoom). App.tsx
 *  installs a global wheel listener gated on this; the change reuses the vetted workspace.setFontSize. */
const QUICK_FONT_ZOOM_KEY = "geode.quickFontZoom";
export const quickFontZoom = new Store<boolean>(readBool(QUICK_FONT_ZOOM_KEY, false));

export function setQuickFontZoom(on: boolean): void {
  quickFontZoom.set(on);
  persistBool(QUICK_FONT_ZOOM_KEY, on);
}

/** R91 (㊽): explorer file-tree sort order. Default "name-asc" = the canonical
 *  stored order (zero regression). Presentation-only (consumed at render time). */
const EXPLORER_SORT_KEY = "geode.explorerSort";

function readExplorerSort(): ExplorerSortKey {
  try {
    return localStorage.getItem(EXPLORER_SORT_KEY) === "name-desc" ? "name-desc" : "name-asc";
  } catch {
    return "name-asc";
  }
}

export const explorerSort = new Store<ExplorerSortKey>(readExplorerSort());

export function setExplorerSort(key: ExplorerSortKey): void {
  explorerSort.set(key);
  persistString(EXPLORER_SORT_KEY, key === "name-asc" ? "" : key);
}

/** R88 (㊶ 续): show line-number gutter in the editor (live + source). Default ON
 *  (issue #259: helps navigate long notes, reference line hints and error locations;
 *  readers can still turn it off in Settings). Applied per CM view via a
 *  Compartment reconfigured reactively in EditorPane. */
const LINE_NUMBERS_KEY = "geode.showLineNumbers";
export const showLineNumbers = new Store<boolean>(readBool(LINE_NUMBERS_KEY, true));

export function setShowLineNumbers(on: boolean): void {
  showLineNumbers.set(on);
  persistBool(LINE_NUMBERS_KEY, on);
}

/** R224 (G8): Obsidian's "Hide reference marks" — in Live Preview, hide Markdown syntax
 *  delimiters except at the cursor. Default ON (Obsidian default + zero-regression — Geode's
 *  live preview always hid them). OFF shows all marks while keeping widgets/styles rendered
 *  (not source mode). Applied per CM view via the mode Compartment, reconfigured in EditorPane. */
const HIDE_REF_MARKS_KEY = "geode.hideReferenceMarks";
export const hideReferenceMarks = new Store<boolean>(readBool(HIDE_REF_MARKS_KEY, true));

export function setHideReferenceMarks(on: boolean): void {
  hideReferenceMarks.set(on);
  persistBool(HIDE_REF_MARKS_KEY, on);
}

/** R153 (㊶): Obsidian's "Auto pair brackets" — auto-close `( [ { " '` while typing.
 *  Default ON (Obsidian default + zero-regression — Geode had closeBrackets() always on).
 *  Applied per CM view via a Compartment reconfigured reactively in EditorPane. */
const AUTO_PAIR_KEY = "geode.autoPairBrackets";
export const autoPairBrackets = new Store<boolean>(readBool(AUTO_PAIR_KEY, true));

export function setAutoPairBrackets(on: boolean): void {
  autoPairBrackets.set(on);
  persistBool(AUTO_PAIR_KEY, on);
}

/** R225 (G8): Obsidian's "Auto pair Markdown syntax" — auto-wrap a selection with emphasis
 *  marks (`* _ ~ = $ \``) on a single keypress. Default ON (Obsidian default + zero-regression —
 *  Geode's markdownWrapHandler was always on since R35). Applied per CM view via a Compartment
 *  reconfigured reactively in EditorPane (mirrors autoPairBrackets). */
const AUTO_PAIR_MD_KEY = "geode.autoPairMarkdown";
export const autoPairMarkdown = new Store<boolean>(readBool(AUTO_PAIR_MD_KEY, true));

export function setAutoPairMarkdown(on: boolean): void {
  autoPairMarkdown.set(on);
  persistBool(AUTO_PAIR_MD_KEY, on);
}

/* ---------------- Issue #380: AsciiDoc xref completion ---------------- */

/** Independent toggle for AsciiDoc completion (decoupled from autoPairMarkdown). */
const ADOC_COMPLETION_ENABLED_KEY = "geode.adocCompletionEnabled";
const ADOC_COMPLETION_MAX_ITEMS_KEY = "geode.adocCompletionMaxItems";
const ADOC_COMPLETION_RANK_BY_RECENT_KEY = "geode.adocCompletionRankByRecent";

export const ADOC_COMPLETION_MAX_ITEMS_DEFAULT = 40;
export const ADOC_COMPLETION_MAX_ITEMS_MIN = 10;
export const ADOC_COMPLETION_MAX_ITEMS_MAX = 200;

/** Clamp the completion popup size to 10–200 (junk → 40). */
export function clampAdocCompletionMaxItems(n: number): number {
  if (!Number.isFinite(n)) return ADOC_COMPLETION_MAX_ITEMS_DEFAULT;
  return Math.min(
    ADOC_COMPLETION_MAX_ITEMS_MAX,
    Math.max(ADOC_COMPLETION_MAX_ITEMS_MIN, Math.round(n)),
  );
}

function readAdocCompletionMaxItems(): number {
  try {
    const raw = localStorage.getItem(ADOC_COMPLETION_MAX_ITEMS_KEY);
    return raw === null
      ? ADOC_COMPLETION_MAX_ITEMS_DEFAULT
      : clampAdocCompletionMaxItems(Number(raw));
  } catch {
    return ADOC_COMPLETION_MAX_ITEMS_DEFAULT;
  }
}

export const adocCompletionEnabled = new Store<boolean>(readBool(ADOC_COMPLETION_ENABLED_KEY, true));
export const adocCompletionMaxItems = new Store<number>(readAdocCompletionMaxItems());
export const adocCompletionRankByRecent = new Store<boolean>(
  readBool(ADOC_COMPLETION_RANK_BY_RECENT_KEY, true),
);

export function setAdocCompletionEnabled(on: boolean): void {
  adocCompletionEnabled.set(on);
  persistBool(ADOC_COMPLETION_ENABLED_KEY, on);
}

export function setAdocCompletionMaxItems(n: number): void {
  const clamped = clampAdocCompletionMaxItems(n);
  adocCompletionMaxItems.set(clamped);
  try {
    localStorage.setItem(ADOC_COMPLETION_MAX_ITEMS_KEY, String(clamped));
  } catch {
    /* storage unavailable — session-only */
  }
}

export function setAdocCompletionRankByRecent(on: boolean): void {
  adocCompletionRankByRecent.set(on);
  persistBool(ADOC_COMPLETION_RANK_BY_RECENT_KEY, on);
}

/** R232: Obsidian's "Smart lists" (智能列表) — auto-continue/renumber/outdent list markup
 *  (and the bundled blockquote-continuation + backspace-dedent) as you type. Default ON
 *  (Obsidian default + zero-regression — Geode's markdownKeymap was always on, bundled inside
 *  markdown()). Applied per CM view via a Compartment reconfigured reactively in EditorPane
 *  (mirrors autoPairMarkdown). NB: @codemirror/lang-markdown couples list + blockquote
 *  continuation in one Enter command, so OFF disables both; faithful enough — toggle is opt-out. */
const SMART_LISTS_KEY = "geode.smartLists";
export const smartLists = new Store<boolean>(readBool(SMART_LISTS_KEY, true));

export function setSmartLists(on: boolean): void {
  smartLists.set(on);
  persistBool(SMART_LISTS_KEY, on);
}

/** R253: Obsidian's Editor "Vim key bindings" — use Vim keybindings in the editor (@replit/codemirror-vim).
 *  Default OFF (Obsidian default). Applied per CM view via a Compartment reconfigured reactively in
 *  EditorPane (mirrors smartLists). The vim extension lives in the BASE extension list (not the
 *  live/source modeCompartment) so it survives a live↔source switch. */
const VIM_MODE_KEY = "geode.vimMode";
export const vimMode = new Store<boolean>(readBool(VIM_MODE_KEY, false));

export function setVimMode(on: boolean): void {
  vimMode.set(on);
  persistBool(VIM_MODE_KEY, on);
}

/** Issue #394: "Smart HTML paste as syntax" — on Ctrl+V with `text/html`,
 *  convert to the current file's AsciiDoc / Markdown syntax and show a
 *  preview before inserting in one undoable transaction. Default OFF so
 *  plain-text paste and CM's default behaviour have zero regression. */
const PASTE_HTML_AS_SYNTAX_KEY = "geode.pasteHtmlAsSyntax";
export const pasteHtmlAsSyntax = new Store<boolean>(readBool(PASTE_HTML_AS_SYNTAX_KEY, false));

export function setPasteHtmlAsSyntax(on: boolean): void {
  pasteHtmlAsSyntax.set(on);
  persistBool(PASTE_HTML_AS_SYNTAX_KEY, on);
}

/** R154 (㊷): Obsidian's "Backlink in document" — show the note's linked mentions at
 *  the bottom of the reading view. Default OFF (Obsidian opt-in). Read-only: the section
 *  is appended below the rendered content in EditorPane, so it never touches the markdown
 *  render pipeline (§C byte invariant untouched). */
const BACKLINKS_IN_DOC_KEY = "geode.backlinksInDocument";
export const showBacklinksInDocument = new Store<boolean>(readBool(BACKLINKS_IN_DOC_KEY, false));

export function setShowBacklinksInDocument(on: boolean): void {
  showBacklinksInDocument.set(on);
  persistBool(BACKLINKS_IN_DOC_KEY, on);
}

/** R155 (㊽): Obsidian's "Detect all file extensions" — show every file's extension in the
 *  explorer, including the `.md` on markdown notes. Default ON: in ADKM both `.adoc` and `.md`
 *  are first-class note types, so `.md` notes show the `MD` badge alongside `ADOC` (#205).
 *  Turning it OFF restores the legacy behavior where only non-md extensions get a badge.
 *  Consumed by Explorer's `.explorer-ext` render. */
const DETECT_ALL_EXT_KEY = "geode.detectAllExtensions";
export const detectAllExtensions = new Store<boolean>(readBool(DETECT_ALL_EXT_KEY, true));

export function setDetectAllExtensions(on: boolean): void {
  detectAllExtensions.set(on);
  persistBool(DETECT_ALL_EXT_KEY, on);
}

/** R156 (㊶): Obsidian's "Fold heading" Editor setting — whether the editor offers fold points
 *  for heading sections. Default ON (Obsidian default + zero regression — Geode's foldService
 *  offered heading folds unconditionally). Gates the heading branch of markdownFoldRange; the
 *  foldService lives in a Compartment that EditorPane reconfigures (mirrors R153's closeBrackets).
 *  NOTE: Obsidian's sibling "Fold indent" is deferred — CM's foldable() falls back to the built-in
 *  syntaxFolding (foldNodeProp) for multi-line blocks, which folds a list item's inner paragraph
 *  even when our list foldService is gated off; suppressing it needs parser surgery on the frozen
 *  R17 fold language (out of scope). Heading folds are NOT subject to that fallback (foldNodeProp
 *  excludes headings), so "Fold heading" is fully gateable here. */
const FOLD_HEADING_KEY = "geode.foldHeading";
export const foldHeading = new Store<boolean>(readBool(FOLD_HEADING_KEY, true));

export function setFoldHeading(on: boolean): void {
  foldHeading.set(on);
  persistBool(FOLD_HEADING_KEY, on);
}

/** Issue #396: remember the per-file reading breakpoint (line + inline offset +
 *  scrollTop) in `geode.cursor.<path>` localStorage. Default ON so reopening a
 *  long note resumes where you left off (mirrors per-file fold persistence). */
const REMEMBER_CURSOR_PER_FILE_KEY = "geode.rememberCursorPerFile";
export const rememberCursorPerFile = new Store<boolean>(
  readBool(REMEMBER_CURSOR_PER_FILE_KEY, true),
);

export function setRememberCursorPerFile(on: boolean): void {
  rememberCursorPerFile.set(on);
  persistBool(REMEMBER_CURSOR_PER_FILE_KEY, on);
}

/** The combined mode a NEW tab opens in: reading view ("preview") or editing
 *  view ("live" / "source"). An explicit persisted value always wins. Out of
 *  the box the stored default is "source" so AsciiDoc notes never start in
 *  Markdown Live Preview; `resolveDefaultNewTabMode` splits the fresh-install
 *  default by file format so Markdown notes still open in Live Preview. */
export type NewTabMode = "live" | "source" | "preview";
const DEFAULT_TAB_MODE_KEY = "geode.defaultNewTabMode";

function readTabMode(): NewTabMode {
  try {
    const v = localStorage.getItem(DEFAULT_TAB_MODE_KEY);
    return v === "source" || v === "preview" ? v : "source";
  } catch {
    return "source";
  }
}

export const defaultNewTabMode = new Store<NewTabMode>(readTabMode());

/** True when the user has explicitly persisted an opening-mode preference. */
export function hasExplicitDefaultNewTabMode(): boolean {
  try {
    return localStorage.getItem(DEFAULT_TAB_MODE_KEY) !== null;
  } catch {
    return false;
  }
}

/** Resolve the opening mode for one file. AsciiDoc never uses Markdown Live
 *  Preview; an explicit user choice is otherwise honoured verbatim. */
export function resolveDefaultNewTabMode(path: string): NewTabMode {
  const configured = defaultNewTabMode.get();
  const format = formatOfPath(path);
  if (format === "adoc") return configured === "live" ? "source" : configured;
  if (!hasExplicitDefaultNewTabMode()) return format === "md" ? "live" : "source";
  return configured;
}

/** R272: the remembered "Default editing mode" (Obsidian splits 视图模式 × 编辑模式 into
 *  two independent dropdowns). Persisted separately so the edit-mode choice survives switching
 *  the view to Reading (where the combined value collapses to "preview" and would otherwise
 *  lose live-vs-source). First run derives from the combined default. */
export type EditMode = "live" | "source";
const DEFAULT_EDIT_MODE_KEY = "geode.defaultEditMode";

function readEditMode(): EditMode {
  try {
    const v = localStorage.getItem(DEFAULT_EDIT_MODE_KEY);
    if (v === "source" || v === "live") return v;
  } catch {
    /* fall through to derive */
  }
  return defaultNewTabMode.get() === "source" ? "source" : "live";
}

export const defaultEditMode = new Store<EditMode>(readEditMode());

export function setDefaultEditMode(mode: EditMode): void {
  defaultEditMode.set(mode);
  persistString(DEFAULT_EDIT_MODE_KEY, mode);
}

export function setDefaultNewTabMode(mode: NewTabMode): void {
  defaultNewTabMode.set(mode);
  persistString(DEFAULT_TAB_MODE_KEY, mode);
  // remember the last EDIT mode so the edit-mode dropdown persists across read↔edit (R272).
  // also keeps defaultEditMode synced when the cycle command (App.tsx) drives the combined value.
  if (mode === "live" || mode === "source") setDefaultEditMode(mode);
}

/** R272: convenience writer for the Settings → Editor "默认打开预览模式" switch.
 *  ON → open new notes in Reading view (the combined `defaultNewTabMode` collapses
 *  to "preview"); OFF → fall back to the remembered edit mode (live/source). The
 *  combined `defaultNewTabMode` remains the single source of truth consumed by
 *  workspace.openFile, so this never diverges from the Ctrl+E cycle command. */
export function setDefaultPreviewMode(on: boolean): void {
  setDefaultNewTabMode(on ? "preview" : defaultEditMode.get());
}

/** R234: Obsidian native Note composer "Replace selection with" (笔记重组「替代原文的方式」).
 *  After extracting a selection/heading section to a new note, what to leave in the source:
 *  a link `[[note]]` (default), an embed `![[note]]`, or nothing ("none"). Consumed by
 *  noteComposerCommands.extractRange. Default "link" = the prior hardcoded behaviour
 *  (zero regression). Named extractReplaceMode to avoid clashing with the pure helper
 *  extractReplacement (core/noteComposer.ts). */
export type ExtractReplaceMode = "link" | "embed" | "none";
const EXTRACT_REPLACE_KEY = "geode.extractReplaceMode";

function readExtractReplaceMode(): ExtractReplaceMode {
  try {
    const v = localStorage.getItem(EXTRACT_REPLACE_KEY);
    return v === "embed" || v === "none" ? v : "link";
  } catch {
    return "link";
  }
}

export const extractReplaceMode = new Store<ExtractReplaceMode>(readExtractReplaceMode());

export function setExtractReplaceMode(mode: ExtractReplaceMode): void {
  extractReplaceMode.set(mode);
  persistString(EXTRACT_REPLACE_KEY, mode);
}

/** R235: Obsidian native Note composer "Ask to confirm before merging" (合并提示). Default ON =
 *  Obsidian's behaviour ("Note composer asks you to confirm when merging notes"). Consumed by
 *  QuickSwitcher's merge path: when ON, a confirm dialog gates the (vetted) mergeNotes call.
 *  NB: default ON CHANGES Geode's prior behaviour (it merged immediately) — matching native. */
const MERGE_CONFIRM_KEY = "geode.mergeConfirm";
export const mergeConfirm = new Store<boolean>(readBool(MERGE_CONFIRM_KEY, true));

export function setMergeConfirm(on: boolean): void {
  mergeConfirm.set(on);
  persistBool(MERGE_CONFIRM_KEY, on);
}

/** R242: Obsidian native Files&Links "Confirm file deletion" (删除文件时确认). Gates the delete
 *  confirmation dialog at every delete site. Default ON = Geode's prior always-confirm behaviour
 *  (zero regression + accidental-delete protection). NB: this DEVIATES from Obsidian's default OFF
 *  — chosen for safety per an explicit user concern; deletes still go to the recoverable .trash, so
 *  turning it OFF (Obsidian-faithful) is safe (recoverable). */
const DELETE_CONFIRM_KEY = "geode.deleteConfirm";
export const deleteConfirm = new Store<boolean>(readBool(DELETE_CONFIRM_KEY, true));

export function setDeleteConfirm(on: boolean): void {
  deleteConfirm.set(on);
  persistBool(DELETE_CONFIRM_KEY, on);
}

/** R244: Obsidian native Files&Links "删除文件时删除附件" (reference 02:30, default 「每次都询问」).
 *  When deleting a note, how to handle the attachments referenced ONLY by it (orphaned by the
 *  delete): "ask" prompts with the orphan list (default = Obsidian's 「每次都询问」), "delete" trashes
 *  them outright, "keep" leaves them (Geode's prior behaviour). Consumed by resolveAttachmentDeletion
 *  (core/attachmentDeletion.ts) at every delete site. Orphan detection covers body + frontmatter refs
 *  (the R243 blind spot); deletions go to the recoverable .trash, never a permanent delete. */
export type AttachmentDeleteMode = "ask" | "delete" | "keep";
const ATTACHMENT_DELETE_KEY = "geode.attachmentDeleteMode";

function readAttachmentDeleteMode(): AttachmentDeleteMode {
  try {
    const v = localStorage.getItem(ATTACHMENT_DELETE_KEY);
    return v === "delete" || v === "keep" ? v : "ask";
  } catch {
    return "ask";
  }
}

export const attachmentDeleteMode = new Store<AttachmentDeleteMode>(readAttachmentDeleteMode());

export function setAttachmentDeleteMode(mode: AttachmentDeleteMode): void {
  attachmentDeleteMode.set(mode);
  persistString(ATTACHMENT_DELETE_KEY, mode);
}

/** Issue #273: how clicking a resolved cross-file AsciiDoc xref opens its target.
 *  "new-window" (default) launches / focuses a dedicated Tauri WebviewWindow;
 *  "same-window" restores the original `workspace.openFile` overwrite behaviour.
 *  Scoped to `.adoc` cross-file xrefs only — same-document anchors, external
 *  links, Markdown and wikilinks are untouched. */
export type AdocXrefOpenMode = "new-window" | "same-window";
const ADOC_XREF_OPEN_MODE_KEY = "geode.adocXrefOpenMode";

function readAdocXrefOpenMode(): AdocXrefOpenMode {
  try {
    return localStorage.getItem(ADOC_XREF_OPEN_MODE_KEY) === "same-window" ? "same-window" : "new-window";
  } catch {
    return "new-window";
  }
}

export const adocXrefOpenMode = new Store<AdocXrefOpenMode>(readAdocXrefOpenMode());

export function setAdocXrefOpenMode(mode: AdocXrefOpenMode): void {
  adocXrefOpenMode.set(mode);
  persistString(ADOC_XREF_OPEN_MODE_KEY, mode === "same-window" ? "same-window" : "new-window");
}

/** R236: Obsidian native Note composer "Template file location" (模板文件位置). A vault-relative
 *  path to a template applied when extracting a selection into a new note ({{content}}/{{fromTitle}}/
 *  {{newTitle}}/{{date}} vars). Default "" = no template = verbatim content (zero regression).
 *  Stored RAW (trimmed at consumption — same controlled-input idiom as templateFolder). */
const EXTRACT_TEMPLATE_KEY = "geode.extractTemplatePath";
export const extractTemplatePath = new Store<string>(readString(EXTRACT_TEMPLATE_KEY, ""));

export function setExtractTemplatePath(v: string): void {
  extractTemplatePath.set(v);
  persistString(EXTRACT_TEMPLATE_KEY, v);
}

/** R92 (㊶ 续续): editor indentation. Mirrors Obsidian's "Indent using tabs"
 *  (default ON → insert a tab char; OFF → spaces) + "Tab indent size" (default 4 =
 *  one indent level's width). Both default to Obsidian's shipped values; this is a
 *  deliberate alignment (Geode previously inserted CM's default 2 spaces on Tab —
 *  no existing .md is rewritten, only future Tab presses differ). The CM translation
 *  lives in cmExtensions.indentExtensions — a Compartment reconfigured per-view in
 *  EditorPane, mirroring R88's lineNumberCompartment. */
const TAB_SIZE_KEY = "geode.tabIndentSize";
const INDENT_TABS_KEY = "geode.indentUsingTabs";

/** Clamp a tab indent size to a sane integer width (1–8, Obsidian-style); junk → 4. */
export function clampTabSize(n: number): number {
  return Number.isFinite(n) ? Math.min(8, Math.max(1, Math.round(n))) : 4;
}

function readTabSize(): number {
  try {
    const v = localStorage.getItem(TAB_SIZE_KEY);
    return v === null ? 4 : clampTabSize(Number(v));
  } catch {
    return 4;
  }
}

export const tabIndentSize = new Store<number>(readTabSize());
export const indentUsingTabs = new Store<boolean>(readBool(INDENT_TABS_KEY, true));

export function setTabIndentSize(n: number): void {
  const size = clampTabSize(n);
  tabIndentSize.set(size);
  persistString(TAB_SIZE_KEY, String(size));
}

export function setIndentUsingTabs(on: boolean): void {
  indentUsingTabs.set(on);
  persistBool(INDENT_TABS_KEY, on);
}

/** R94 (㊺ 续续): Obsidian "Show inline title" — render the note's filename as an
 *  H1 at the top of the editor (source / live preview). #257: reading view hides it
 *  so the note's own `# Heading` is not duplicated. Default ON = Obsidian's shipped
 *  default (a deliberate alignment; Geode had none). Consumed reactively by EditorPane. */
const INLINE_TITLE_KEY = "geode.showInlineTitle";
export const showInlineTitle = new Store<boolean>(readBool(INLINE_TITLE_KEY, true));

export function setShowInlineTitle(on: boolean): void {
  showInlineTitle.set(on);
  persistBool(INLINE_TITLE_KEY, on);
}

/** R94 (㊺ 续续): show the left ribbon (primary nav). Default ON = current behaviour
 *  + Obsidian default. OFF hides it; settings stay reachable via Ctrl+, / the command
 *  palette. Consumed reactively by App. */
const RIBBON_KEY = "geode.showRibbon";
export const showRibbon = new Store<boolean>(readBool(RIBBON_KEY, true));

export function setShowRibbon(on: boolean): void {
  showRibbon.set(on);
  persistBool(RIBBON_KEY, on);
}

/** R100 (㊺ 续续续): Obsidian "Show tab title bar" — show each pane's tab strip.
 *  Default ON = current behaviour + Obsidian default. OFF hides every tab bar (tabs
 *  stay switchable via Ctrl+Tab / the command palette). Consumed reactively by App. */
const TAB_TITLE_BAR_KEY = "geode.showTabTitleBar";
export const showTabTitleBar = new Store<boolean>(readBool(TAB_TITLE_BAR_KEY, true));

export function setShowTabTitleBar(on: boolean): void {
  showTabTitleBar.set(on);
  persistBool(TAB_TITLE_BAR_KEY, on);
}

/** R229 (G8): Obsidian "Show view mode toggle" — show the edit/read view-mode toggle button
 *  group on each tab's header. Default ON = current behaviour + Obsidian default. OFF hides it
 *  (the mode is still switchable via the Ctrl+E / Ctrl+Shift+E commands). Consumed reactively by
 *  EditorPane (gates the .editor-mode-group render). */
const VIEW_MODE_TOGGLE_KEY = "geode.showViewModeToggle";
export const showViewModeToggle = new Store<boolean>(readBool(VIEW_MODE_TOGGLE_KEY, true));

export function setShowViewModeToggle(on: boolean): void {
  showViewModeToggle.set(on);
  persistBool(VIEW_MODE_TOGGLE_KEY, on);
}

/** R233: Obsidian native Editor "Always focus new tabs" (始终聚焦新标签页). Default ON =
 *  Geode's prior "new tabs always grab focus" behaviour (zero regression). When OFF, opening a
 *  file in a NEW tab keeps focus on the current tab (the new tab opens in the background) —
 *  matching native semantics ("创建或打开文件时，立即切换至该标签页"). Consumed by
 *  workspace.openFile's new-tab branch; explicit working-tab commands (Cmd+T / reopen-closed-tab)
 *  pass focus:true to bypass it. */
const FOCUS_NEW_TAB_KEY = "geode.focusNewTab";
export const focusNewTab = new Store<boolean>(readBool(FOCUS_NEW_TAB_KEY, true));

export function setFocusNewTab(on: boolean): void {
  focusNewTab.set(on);
  persistBool(FOCUS_NEW_TAB_KEY, on);
}

/** R231: Quick switcher settings (Obsidian core "Quick switcher"). All persisted, consumed by
 *  QuickSwitcher. existingOnly default OFF (create row shown = Geode prior); showAttachments
 *  default ON (Obsidian default — only adds rows when attachments exist, so zero-regression);
 *  showAllTypes default ON (#297: ADKM is a knowledge base for every file in the
 *  vault, not only notes and attachments; explicit opt-out is preserved). */
const SWITCHER_EXISTING_KEY = "geode.switcherShowExistingOnly";
export const switcherShowExistingOnly = new Store<boolean>(readBool(SWITCHER_EXISTING_KEY, false));
export function setSwitcherShowExistingOnly(on: boolean): void {
  switcherShowExistingOnly.set(on);
  persistBool(SWITCHER_EXISTING_KEY, on);
}

const SWITCHER_ATTACHMENTS_KEY = "geode.switcherShowAttachments";
export const switcherShowAttachments = new Store<boolean>(readBool(SWITCHER_ATTACHMENTS_KEY, true));
export function setSwitcherShowAttachments(on: boolean): void {
  switcherShowAttachments.set(on);
  persistBool(SWITCHER_ATTACHMENTS_KEY, on);
}

const SWITCHER_ALL_TYPES_KEY = "geode.switcherShowAllTypes";
export const switcherShowAllTypes = new Store<boolean>(readBool(SWITCHER_ALL_TYPES_KEY, true));
export function setSwitcherShowAllTypes(on: boolean): void {
  switcherShowAllTypes.set(on);
  persistBool(SWITCHER_ALL_TYPES_KEY, on);
}

/** Issue #383: `@` / `anchor:` AsciiDoc anchor jump mode in the Quick Switcher. */
const SWITCHER_ANCHOR_MODE_KEY = "geode.switcherAnchorModeEnabled";
export const switcherAnchorModeEnabled = new Store<boolean>(readBool(SWITCHER_ANCHOR_MODE_KEY, true));
export function setSwitcherAnchorModeEnabled(on: boolean): void {
  switcherAnchorModeEnabled.set(on);
  persistBool(SWITCHER_ANCHOR_MODE_KEY, on);
}

/** Issue #383: max rendered rows in the Quick Switcher (replaces the hardcoded
 *  CAP of 100). Clamped to 1–1000; junk values fall back to the default. */
export const SWITCHER_MAX_RESULTS_DEFAULT = 100;
const SWITCHER_MAX_RESULTS_KEY = "geode.switcherMaxResults";
export function clampSwitcherMaxResults(n: number): number {
  return Number.isFinite(n)
    ? Math.min(1000, Math.max(1, Math.round(n)))
    : SWITCHER_MAX_RESULTS_DEFAULT;
}
export const switcherMaxResults = new Store<number>(
  clampSwitcherMaxResults(readNumber(SWITCHER_MAX_RESULTS_KEY, SWITCHER_MAX_RESULTS_DEFAULT)),
);
export function setSwitcherMaxResults(n: number): void {
  const value = clampSwitcherMaxResults(n);
  switcherMaxResults.set(value);
  persistString(SWITCHER_MAX_RESULTS_KEY, String(value));
}

/** R100 (㊺ 续续续): show the bottom status bar. Default ON. OFF hides it (status-bar
 *  plugin items like word count keep working — only the display is hidden). */
const STATUS_BAR_KEY = "geode.showStatusBar";
export const showStatusBar = new Store<boolean>(readBool(STATUS_BAR_KEY, true));

export function setShowStatusBar(on: boolean): void {
  showStatusBar.set(on);
  persistBool(STATUS_BAR_KEY, on);
}

/* ---------------- Issue #475: focus writing mode (in-memory overlay) ----------------
 * The overlay state + the `adkm.focus.autoHideSidebars` preference live in
 * ./focusMode (DOM-free). These wrappers add the one DOM side effect: focus
 * mode enforces the readable column (`--readable-line-width`) and exiting
 * restores whatever the user's own toggle says. The showRibbon / showStatusBar
 * / showTabTitleBar stores and the workspace's sidebar flags are NEVER touched. */

export {
  FOCUS_AUTO_HIDE_SIDEBARS_KEY,
  focusAutoHideSidebars,
  focusMode,
  setFocusAutoHideSidebars,
} from "./focusMode";

/** Enter / leave focus mode. Memory only: nothing is persisted, so the
 *  underlying chrome preferences stay intact for the exit restore. */
export function setFocusMode(on: boolean): void {
  if (focusMode.get() === on) return;
  focusMode.set(on);
  applyReadableLineLength(readableLineLength.get());
}

export function toggleFocusMode(): void {
  setFocusMode(!focusMode.get());
}

export function exitFocusMode(): void {
  setFocusMode(false);
}

/** Issue #404: show search-index backfill progress ("索引 420/647" + cancel)
 *  in the status bar. Default ON; OFF keeps indexing silent. Consumed
 *  reactively by IndexProgressStatus. */
const INDEX_PROGRESS_KEY = "geode.indexProgressInStatusBar";
export const indexProgressInStatusBar = new Store<boolean>(readBool(INDEX_PROGRESS_KEY, true));
export function setIndexProgressInStatusBar(on: boolean): void {
  indexProgressInStatusBar.set(on);
  persistBool(INDEX_PROGRESS_KEY, on);
/** R87 (㊶): strict line breaks in the READING view. OFF (default) = a single
 *  newline renders as `<br>` (Obsidian's default reading behaviour); ON = strict
 *  CommonMark (single newline joins; needs two trailing spaces / a blank line).
 *  Consumed at render time (markdown-it `breaks` = `!strictLineBreaks`); no DOM
 *  side-effect, so no apply-on-boot. Live preview is unaffected (CM shows the
 *  newline you typed regardless, matching Obsidian). */
const STRICT_LINEBREAKS_KEY = "geode.strictLineBreaks";
export const strictLineBreaks = new Store<boolean>(readBool(STRICT_LINEBREAKS_KEY, false));

export function setStrictLineBreaks(on: boolean): void {
  strictLineBreaks.set(on);
  persistBool(STRICT_LINEBREAKS_KEY, on);
}

/** Markdown soft-break injection (`<br>` on a single newline) must never be
 *  applied to AsciiDoc sources: their paragraph breaks belong to the AsciiDoc
 *  renderer. Returning `true` for `.adoc` disables markdown-it's `breaks` flag;
 *  `.md` and other formats keep the user's setting. */
export function strictLineBreaksForPath(path: string, strict: boolean): boolean {
  return formatOfPath(path) === "adoc" ? true : strict;
}

/* ---------------- R79: accent color ---------------- */

function readString(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function persistString(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable — session-only */
  }
}

/** User accent override (`#rrggbb`), or "" = no override (use the theme default).
 *  Overrides `--accent` + derived `--accent-hover`/`--accent-muted`. */
export const accentColor = new Store<string>(readString(ACCENT_KEY, ""));

function applyAccentColor(color: string): void {
  try {
    const el = document.documentElement;
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
      // empty / invalid → drop the overrides, falling back to the :root defaults
      el.style.removeProperty("--accent");
      el.style.removeProperty("--accent-hover");
      el.style.removeProperty("--accent-muted");
      return;
    }
    el.style.setProperty("--accent", color);
    el.style.setProperty("--accent-hover", `color-mix(in srgb, ${color}, white 14%)`);
    el.style.setProperty("--accent-muted", `color-mix(in srgb, ${color} 18%, transparent)`);
  } catch {
    /* no DOM (non-browser test context) */
  }
}

export function setAccentColor(color: string): void {
  accentColor.set(color);
  persistString(ACCENT_KEY, color);
  applyAccentColor(color);
}

/* ---------------- R85 (㊺): font families ---------------- */

const INTERFACE_FONT_KEY = "geode.interfaceFont";
const TEXT_FONT_KEY = "geode.textFont";
const MONOSPACE_FONT_KEY = "geode.monospaceFont";

// default stacks — kept byte-identical to the CSS `var(--font-*, <stack>)`
// fallbacks so an unset font and a removed override render the same.
const STACK_INTERFACE = '"Segoe UI", -apple-system, system-ui, sans-serif';
// Text prose inherits the interface font before the default UI stack (matches the
// CSS `var(--font-text, var(--font-interface, ...))` chain in editor.scss).
const STACK_TEXT = `var(--font-interface, ${STACK_INTERFACE})`;
const STACK_MONOSPACE = 'ui-monospace, "Cascadia Code", Consolas, "SF Mono", Menlo, monospace';

/**
 * Clean a user-typed font family NAME into a single safe token (no CSS injection):
 * a custom-property value substituted via `var()` cannot break out of a rule per
 * spec, but we still strip quotes/`;{}()<>`/backslashes/newlines so the value is a
 * plain family name we then quote ourselves. "" = no override. Exported for the probe.
 */
export function sanitizeFontFamily(raw: string): string {
  // strip the breakout chars (quotes/backslash/`;{}()<>`) + control chars (which
  // would otherwise make the quoted value an invalid declaration and silently drop
  // the override) — but NOT \t\n\r, so `\s+` can normalise those to single spaces.
  return raw
    .replace(/["'\\;{}()<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Build the CSS value for a font override: the quoted user family + the default
 *  stack as fallback, or "" when there is no (valid) override. */
function fontValue(raw: string, stack: string): string {
  const name = sanitizeFontFamily(raw);
  return name ? `"${name}", ${stack}` : "";
}

function applyFont(prop: string, raw: string, stack: string): void {
  try {
    const el = document.documentElement;
    const value = fontValue(raw, stack);
    if (value) el.style.setProperty(prop, value);
    else el.style.removeProperty(prop); // → CSS var() fallback stack
  } catch {
    /* no DOM (non-browser test context) */
  }
}

/** Interface font: app chrome (menus, sidebars, tree). "" = theme default. */
export const interfaceFont = new Store<string>(readString(INTERFACE_FONT_KEY, ""));
/** Text font: note prose (editor + reading view). Inherits interface when unset. */
export const textFont = new Store<string>(readString(TEXT_FONT_KEY, ""));
/** Monospace font: code spans / blocks. "" = default mono stack. */
export const monospaceFont = new Store<string>(readString(MONOSPACE_FONT_KEY, ""));

export function setInterfaceFont(raw: string): void {
  interfaceFont.set(raw);
  persistString(INTERFACE_FONT_KEY, sanitizeFontFamily(raw));
  applyFont("--font-interface", raw, STACK_INTERFACE);
}
export function setTextFont(raw: string): void {
  textFont.set(raw);
  persistString(TEXT_FONT_KEY, sanitizeFontFamily(raw));
  // when the text font is set-but-missing, fall back to the user's interface
  // override (then its default stack) — mirrors the CSS var(--font-text, var(--font-interface, …)).
  applyFont("--font-text", raw, STACK_TEXT);
}
export function setMonospaceFont(raw: string): void {
  monospaceFont.set(raw);
  persistString(MONOSPACE_FONT_KEY, sanitizeFontFamily(raw));
  applyFont("--font-monospace", raw, STACK_MONOSPACE);
}

/** Issue #405 (settings batch 2): paste rich HTML as editor markup instead of
 *  raw HTML. Default OFF = the prior behaviour (HTML is pasted verbatim). The
 *  HTML-to-adoc/md conversion is tracked by the smart-paste feature issue. */
const PASTE_HTML_AS_SYNTAX_KEY = "geode.pasteHtmlAsSyntax";
export const pasteHtmlAsSyntax = new Store<boolean>(readBool(PASTE_HTML_AS_SYNTAX_KEY, false));

export function setPasteHtmlAsSyntax(on: boolean): void {
  pasteHtmlAsSyntax.set(on);
  persistBool(PASTE_HTML_AS_SYNTAX_KEY, on);
}

/** Issue #405 (settings batch 2): reopen a note at its last cursor line and
 *  scroll position. Default ON = the intended reading-breakpoint behaviour once
 *  the feature issue wires it; the store is the single setting skeleton. */
const REMEMBER_CURSOR_PER_FILE_KEY = "geode.rememberCursorPerFile";
export const rememberCursorPerFile = new Store<boolean>(
  readBool(REMEMBER_CURSOR_PER_FILE_KEY, true),
);

export function setRememberCursorPerFile(on: boolean): void {
  rememberCursorPerFile.set(on);
  persistBool(REMEMBER_CURSOR_PER_FILE_KEY, on);
}

/** Issue #405: editor/preview body line height (was hard-coded as 1.65 in
 *  `cmExtensions.ts`). Bounds 1.3–2.2; anything unreadable/out of range falls
 *  back to the historical 1.65. Wiring into the editor theme is tracked by the
 *  feature issue — the default keeps the current rendering identical. */
export const EDITOR_LINE_HEIGHT_MIN = 1.3;
export const EDITOR_LINE_HEIGHT_MAX = 2.2;
export const EDITOR_LINE_HEIGHT_DEFAULT = 1.65;
const EDITOR_LINE_HEIGHT_KEY = "geode.editorLineHeight";

export function clampEditorLineHeight(value: number): number {
  if (!Number.isFinite(value)) return EDITOR_LINE_HEIGHT_DEFAULT;
  const clamped = Math.min(EDITOR_LINE_HEIGHT_MAX, Math.max(EDITOR_LINE_HEIGHT_MIN, value));
  return Math.round(clamped * 100) / 100;
}

function readEditorLineHeight(): number {
  try {
    const raw = localStorage.getItem(EDITOR_LINE_HEIGHT_KEY);
    return raw === null ? EDITOR_LINE_HEIGHT_DEFAULT : clampEditorLineHeight(Number(raw));
  } catch {
    return EDITOR_LINE_HEIGHT_DEFAULT;
  }
}

export const editorLineHeight = new Store<number>(readEditorLineHeight());

export function setEditorLineHeight(value: number): void {
  const next = clampEditorLineHeight(value);
  editorLineHeight.set(next);
  persistString(EDITOR_LINE_HEIGHT_KEY, String(next));
}

/** Apply DOM-affecting appearance settings on boot (call once the document exists). */
export function applyAppearanceSettings(): void {
  applyReadableLineLength(readableLineLength.get());
  applyAccentColor(accentColor.get());
  applyFont("--font-interface", interfaceFont.get(), STACK_INTERFACE);
  applyFont("--font-text", textFont.get(), STACK_TEXT);
  applyFont("--font-monospace", monospaceFont.get(), STACK_MONOSPACE);
}
