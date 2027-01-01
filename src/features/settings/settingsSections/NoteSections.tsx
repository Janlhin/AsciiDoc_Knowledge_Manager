import { useApp } from "@app/AppContext";
import {
  switcherShowExistingOnly,
  setSwitcherShowExistingOnly,
  switcherShowAttachments,
  setSwitcherShowAttachments,
  switcherShowAllTypes,
  setSwitcherShowAllTypes,
  switcherAnchorModeEnabled,
  setSwitcherAnchorModeEnabled,
  switcherMaxResults,
  setSwitcherMaxResults,
  extractReplaceMode,
  setExtractReplaceMode,
  type ExtractReplaceMode,
  mergeConfirm,
  setMergeConfirm,
  extractTemplatePath,
  setExtractTemplatePath,
} from "@core/appearance";
import {
  dailyNoteFolder,
  dailyNoteFormat,
  dailyNoteTemplate,
  dailyNoteExtension,
  setDailyNoteFolder,
  setDailyNoteFormat,
  setDailyNoteTemplate,
  setDailyNoteExtension,
} from "@core/dailyNote";
import {
  uniqueNoteFolder,
  uniqueNoteFormat,
  uniqueNoteTemplate,
  setUniqueNoteFolder,
  setUniqueNoteFormat,
  setUniqueNoteTemplate,
} from "@core/uniqueNote";
import {
  pagePreviewEnabled,
  pagePreviewRequireModifier,
  setPagePreviewRequireModifier,
} from "@core/hover";
import { useI18n } from "@core/i18n";
import {
  SWITCHER_MAX_RESULTS_RANGE,
  switcherAnchorModeEnabled,
  setSwitcherAnchorModeEnabled,
  switcherMaxResults,
  setSwitcherMaxResults,
} from "@core/issue388Settings";
import { useStore } from "@core/store";
import {
  asciidoctorRespectHeaderAttributes,
  setAsciidoctorRespectHeaderAttributes,
} from "@core/settingsBatch3";
import {
  setTemplateDateFormat,
  setTemplateFolder,
  setTemplateTimeFormat,
  templateDateFormat,
  templateFolder,
  templateTimeFormat,
} from "@core/templates";
import { setSnippetFolder, snippetFolder } from "@core/snippets";

export { TemplatesSection, DailyNotesSection, UniqueNotesSection, QuickSwitcherSection, NoteComposerSection, PagePreviewSection };

/* ---------------- Templates ---------------- */

function TemplatesSection() {
  const t = useI18n();
  /* R23: templates — stored verbatim (no trim), consumers trim (R17 precedent) */
  const tplFolder = useStore(templateFolder);
  const tplDateFormat = useStore(templateDateFormat);
  const tplTimeFormat = useStore(templateTimeFormat);
  const snipFolder = useStore(snippetFolder);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.templates")}</h2>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.templateFolder")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={tplFolder}
          placeholder="templates"
          spellCheck={false}
          aria-label={t("settings.templateFolder")}
          data-testid="settings-template-folder"
          onChange={(e) => setTemplateFolder(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.templateDateFormat")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={tplDateFormat}
          placeholder="YYYY-MM-DD"
          spellCheck={false}
          aria-label={t("settings.templateDateFormat")}
          data-testid="settings-template-date-format"
          onChange={(e) => setTemplateDateFormat(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.templateTimeFormat")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={tplTimeFormat}
          placeholder="HH:mm"
          spellCheck={false}
          aria-label={t("settings.templateTimeFormat")}
          data-testid="settings-template-time-format"
          onChange={(e) => setTemplateTimeFormat(e.target.value)}
        />
      </div>

      {/* #471: inline snippet folder — `.txt` / `.adoc` snippets expanded with `;trigger` */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.snippetFolder")}</div>
          <div className="setting-desc">{t("settings.snippetFolderDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={snipFolder}
          placeholder="snippets"
          spellCheck={false}
          aria-label={t("settings.snippetFolder")}
          data-testid="settings-snippet-folder"
          onChange={(e) => setSnippetFolder(e.target.value)}
        />
      </div>
    </section>
  );
}

/* ---------------- Daily notes ---------------- */

function DailyNotesSection() {
  const t = useI18n();
  /* R48: daily notes — folder / date format / template, stored verbatim (R17/R23 precedent) */
  const dailyFolder = useStore(dailyNoteFolder);
  const dailyFormat = useStore(dailyNoteFormat);
  const dailyTemplate = useStore(dailyNoteTemplate);
  const dailyExt = useStore(dailyNoteExtension);
  const dailyExtension = useStore(dailyNoteExtension);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.dailyNotes")}</h2>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.dailyNoteFolder")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={dailyFolder}
          placeholder="Daily Notes"
          spellCheck={false}
          aria-label={t("settings.dailyNoteFolder")}
          data-testid="settings-daily-folder"
          onChange={(e) => setDailyNoteFolder(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.dailyNoteFormat")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={dailyFormat}
          placeholder="YYYY-MM-DD"
          spellCheck={false}
          aria-label={t("settings.dailyNoteFormat")}
          data-testid="settings-daily-format"
          onChange={(e) => setDailyNoteFormat(e.target.value)}
        />
      </div>

      {/* Issue #405 (settings batch 2): daily-note file extension (.md default) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.dailyNoteExtension")}</div>
          <div className="setting-desc">{t("settings.dailyNoteExtensionDesc")}</div>
        </div>
        <select
          className="settings-select"
          value={dailyExtension}
          aria-label={t("settings.dailyNoteExtension")}
          data-testid="settings-daily-extension"
          onChange={(e) => setDailyNoteExtension(e.target.value)}
        >
          <option value=".md">.md</option>
          <option value=".adoc">.adoc</option>
        </select>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.dailyNoteTemplate")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={dailyTemplate}
          placeholder=""
          spellCheck={false}
          aria-label={t("settings.dailyNoteTemplate")}
          data-testid="settings-daily-template"
          onChange={(e) => setDailyNoteTemplate(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.dailyNoteExtension")}</div>
        </div>
        <select
          className="settings-select"
          value={dailyExt === ".adoc" ? ".adoc" : ".md"}
          aria-label={t("settings.dailyNoteExtension")}
          data-testid="settings-daily-extension"
          onChange={(e) => setDailyNoteExtension(e.target.value)}
        >
          <option value=".md">.md</option>
          <option value=".adoc">.adoc</option>
        </select>
      </div>
    </section>
  );
}

/* ---------------- Unique notes ---------------- */

function UniqueNotesSection() {
  const t = useI18n();
  /* R53: unique note creator — folder / prefix format / template, stored verbatim */
  const uniqueFolder = useStore(uniqueNoteFolder);
  const uniqueFormat = useStore(uniqueNoteFormat);
  const uniqueTemplate = useStore(uniqueNoteTemplate);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.uniqueNotes")}</h2>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.uniqueNoteFolder")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={uniqueFolder}
          placeholder="/"
          spellCheck={false}
          aria-label={t("settings.uniqueNoteFolder")}
          data-testid="settings-unique-folder"
          onChange={(e) => setUniqueNoteFolder(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.uniqueNoteFormat")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={uniqueFormat}
          placeholder="YYYYMMDDHHmmss"
          spellCheck={false}
          aria-label={t("settings.uniqueNoteFormat")}
          data-testid="settings-unique-format"
          onChange={(e) => setUniqueNoteFormat(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.uniqueNoteTemplate")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={uniqueTemplate}
          placeholder=""
          spellCheck={false}
          aria-label={t("settings.uniqueNoteTemplate")}
          data-testid="settings-unique-template"
          onChange={(e) => setUniqueNoteTemplate(e.target.value)}
        />
      </div>
    </section>
  );
}

/* ---------------- Page preview ---------------- */

/* ---------------- Quick switcher (R231) ---------------- */

function QuickSwitcherSection() {
  const t = useI18n();
  const existingOnly = useStore(switcherShowExistingOnly);
  const showAttachments = useStore(switcherShowAttachments);
  const showAllTypes = useStore(switcherShowAllTypes);
  const anchorModeEnabled = useStore(switcherAnchorModeEnabled);
  const maxResults = useStore(switcherMaxResults);
  const anchorMode = useStore(switcherAnchorModeEnabled);
  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.quickSwitcher")}</h2>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.switcherExistingOnly")}</div>
          <div className="setting-desc">{t("settings.switcherExistingOnlyDesc")}</div>
        </div>
        <button
          className={`settings-toggle${existingOnly ? " is-on" : ""}`}
          role="switch"
          aria-checked={existingOnly}
          aria-label={t("settings.switcherExistingOnly")}
          data-testid="settings-switcher-existing-only"
          onClick={() => setSwitcherShowExistingOnly(!existingOnly)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.switcherShowAttachments")}</div>
          <div className="setting-desc">{t("settings.switcherShowAttachmentsDesc")}</div>
        </div>
        <button
          className={`settings-toggle${showAttachments ? " is-on" : ""}`}
          role="switch"
          aria-checked={showAttachments}
          aria-label={t("settings.switcherShowAttachments")}
          data-testid="settings-switcher-attachments"
          onClick={() => setSwitcherShowAttachments(!showAttachments)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.switcherShowAllTypes")}</div>
          <div className="setting-desc">{t("settings.switcherShowAllTypesDesc")}</div>
        </div>
        <button
          className={`settings-toggle${showAllTypes ? " is-on" : ""}`}
          role="switch"
          aria-checked={showAllTypes}
          aria-label={t("settings.switcherShowAllTypes")}
          data-testid="settings-switcher-all-types"
          onClick={() => setSwitcherShowAllTypes(!showAllTypes)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.switcherAnchorModeEnabled")}</div>
          <div className="setting-desc">{t("settings.switcherAnchorModeEnabledDesc")}</div>
        </div>
        <button
          className={`settings-toggle${anchorModeEnabled ? " is-on" : ""}`}
          role="switch"
          aria-checked={anchorModeEnabled}
          aria-label={t("settings.switcherAnchorModeEnabled")}
          data-testid="settings-switcher-anchor-mode"
          onClick={() => setSwitcherAnchorModeEnabled(!anchorModeEnabled)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.switcherMaxResults")}</div>
          <div className="setting-desc">{t("settings.switcherMaxResultsDesc")}</div>
        </div>
        <input
          type="number"
          className="settings-text-input"
          min={1}
          max={1000}
          step={1}
          aria-label={t("settings.switcherMaxResults")}
          data-testid="settings-switcher-max-results"
          value={maxResults}
          onChange={(e) => {
            const value = Number(e.target.value);
            if (e.target.value.trim() !== "") setSwitcherMaxResults(value);
          }}
        />
      </div>
      {/* #388: @ anchor mode + result cap */}
          className={`settings-toggle${anchorMode ? " is-on" : ""}`}
          aria-checked={anchorMode}
          onClick={() => setSwitcherAnchorModeEnabled(!anchorMode)}
          min={SWITCHER_MAX_RESULTS_RANGE.min}
          max={SWITCHER_MAX_RESULTS_RANGE.max}
            const n = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(n)) setSwitcherMaxResults(n);
    </section>
  );
}

/* R234: Note composer core-plugin settings tab (Obsidian "Note composer"). Slice 1 = the
 * "Replace selection with" dropdown; merge-confirmation + template location land in R235. */
function NoteComposerSection() {
  const t = useI18n();
  const replaceMode = useStore(extractReplaceMode);
  const askMerge = useStore(mergeConfirm);
  const templatePath = useStore(extractTemplatePath);
  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.noteComposer")}</h2>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.extractReplacement")}</div>
          <div className="setting-desc">{t("settings.extractReplacementDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-extract-replacement"
          value={replaceMode}
          aria-label={t("settings.extractReplacement")}
          onChange={(e) => setExtractReplaceMode(e.target.value as ExtractReplaceMode)}
        >
          <option value="link">{t("settings.extractReplaceLink")}</option>
          <option value="embed">{t("settings.extractReplaceEmbed")}</option>
          <option value="none">{t("settings.extractReplaceNone")}</option>
        </select>
      </div>

      {/* R235: ask to confirm before merging notes (Obsidian "Note composer", default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.mergeConfirm")}</div>
          <div className="setting-desc">{t("settings.mergeConfirmDesc")}</div>
        </div>
        <button
          className={`settings-toggle${askMerge ? " is-on" : ""}`}
          role="switch"
          aria-checked={askMerge}
          aria-label={t("settings.mergeConfirm")}
          data-testid="settings-merge-confirm-toggle"
          onClick={() => setMergeConfirm(!askMerge)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R236: template file location — structures notes created by "extract selection" */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.extractTemplate")}</div>
          <div className="setting-desc">{t("settings.extractTemplateDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={templatePath}
          placeholder="templates/extract.md"
          spellCheck={false}
          aria-label={t("settings.extractTemplate")}
          data-testid="settings-extract-template"
          onChange={(e) => setExtractTemplatePath(e.target.value)}
        />
      </div>
    </section>
  );
}

function PagePreviewSection() {
  const app = useApp();
  const t = useI18n();
  /* R25: page preview (hover) — settings Stores from core/hover.
     Issue #70: the toggle writes through the plugin registry; the hover store
     is a derived view updated by the plugin's onload/onunload. */
  const pagePreview = useStore(pagePreviewEnabled);
  useStore(app.plugins.revision); // mirror Core-plugins toggle changes
  const pagePreviewModifier = useStore(pagePreviewRequireModifier);
  /* Issue #482: AsciiDoc preview/export honors :toc: / :sectnums: / :icons: (default OFF) */
  const respectHeaders = useStore(asciidoctorRespectHeaderAttributes);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.pagePreviewHeading")}</h2>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.pagePreview")}</div>
          <div className="setting-desc">{t("settings.pagePreviewDesc")}</div>
        </div>
        <button
          className={`settings-toggle${pagePreview ? " is-on" : ""}`}
          role="switch"
          aria-checked={pagePreview}
          aria-label={t("settings.pagePreview")}
          data-testid="settings-page-preview"
          onClick={() => {
            if (pagePreview) app.plugins.disable("page-preview");
            else void app.plugins.enable("page-preview", { userAction: true });
          }}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.pagePreviewModifier")}</div>
          <div className="setting-desc">{t("settings.pagePreviewModifierDesc")}</div>
        </div>
        <button
          className={`settings-toggle${pagePreviewModifier ? " is-on" : ""}`}
          role="switch"
          aria-checked={pagePreviewModifier}
          aria-label={t("settings.pagePreviewModifier")}
          data-testid="settings-page-preview-modifier"
          onClick={() => setPagePreviewRequireModifier(!pagePreviewModifier)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* Issue #482: respect document header attributes when rendering / exporting AsciiDoc */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.asciidoctorRespectHeaderAttributes")}</div>
          <div className="setting-desc">{t("settings.asciidoctorRespectHeaderAttributesDesc")}</div>
        </div>
        <button
          className={`settings-toggle${respectHeaders ? " is-on" : ""}`}
          role="switch"
          aria-checked={respectHeaders}
          aria-label={t("settings.asciidoctorRespectHeaderAttributes")}
          data-testid="settings-asciidoctor-respect-header-toggle"
          onClick={() => setAsciidoctorRespectHeaderAttributes(!respectHeaders)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
    </section>
  );
}

