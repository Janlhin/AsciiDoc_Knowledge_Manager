import { useApp } from "@app/AppContext";
import { setStartupMode, startupMode, type StartupMode } from "@core/startup";
import {
  indexProgressInStatusBar,
  largeNoteEditorWarnKb,
  setIndexProgressInStatusBar,
  setLargeNoteEditorWarnKb,
} from "@core/startup";
import { heavyLoadMode, setHeavyLoadMode, type HeavyLoadMode } from "@core/heavyLoad";
import { setVaultHealthDigestOnStartup, vaultHealthDigestOnStartup } from "@core/vaultHealth";
import {
  EDITOR_LINE_HEIGHT_MAX,
  EDITOR_LINE_HEIGHT_MIN,
  READABLE_LINE_WIDTH_MAX,
  READABLE_LINE_WIDTH_MIN,
  editorLineHeight,
  setEditorLineHeight,
  readableLineLength,
  readableLineWidth,
  setReadableLineLength,
  setReadableLineWidth,
  showLineNumbers,
  setShowLineNumbers,
  quickFontZoom,
  setQuickFontZoom,
  detectAllExtensions,
  setDetectAllExtensions,
  showInlineTitle,
  setShowInlineTitle,
  showRibbon,
  setShowRibbon,
  showTabTitleBar,
  setShowTabTitleBar,
  showStatusBar,
  setShowStatusBar,
  focusAutoHideSidebars,
  setFocusAutoHideSidebars,
  indexProgressInStatusBar,
  setIndexProgressInStatusBar,
  accentColor,
  setAccentColor,
  interfaceFont,
  setInterfaceFont,
  textFont,
  setTextFont,
  monospaceFont,
  setMonospaceFont,
} from "@core/appearance";
import {
  setStartupTemplate,
  setStartupTemplateMode,
  startupTemplate,
  startupTemplateMode,
  type StartupTemplateMode,
  type WorkspaceStartupTemplate,
} from "@core/workspaceStartup";
import { WORKSPACE_PRESETS } from "@core/workspacePresets";
import { useI18n } from "@core/i18n";
import { vaultHealthDigestOnStartup, setVaultHealthDigestOnStartup } from "@core/issue388Settings";
import type { ThemeKind } from "@core/types";
import { useStore } from "@core/store";
import {
  isMotionDowngraded,
  motionIntensity,
  reducedMotion,
  setMotionIntensity,
  type MotionIntensity,
} from "@core/motion";
import {
  workspaceStartupTemplate,
  setWorkspaceStartupTemplate,
  focusAutoHideSidebars,
  setFocusAutoHideSidebars,
} from "@core/settingsBatch3";

export { StartupSection, AppearanceSection };

/* ---------------- Startup (T-058 / D-027) ---------------- */

/** "Continue where you left off" vs "fresh window" — the browser-style startup
 *  choice. It takes effect on the NEXT launch (the current window keeps its
 *  tabs), which the trailing hint states so the radio does not look broken. */
function StartupSection() {
  const t = useI18n();
  const mode = useStore(startupMode);
  const loadMode = useStore(heavyLoadMode);
  /* #474: startup workspace template — "" restores the last layout; a preset id
     applies that preset when a vault opens, gated by the apply mode below. */
  const template = useStore(startupTemplate);
  const templateMode = useStore(startupTemplateMode);
  /* Issue #482: workspace template applied at launch ("" = restore last layout) */
  const startupTemplate = useStore(workspaceStartupTemplate);
  const warnKb = useStore(largeNoteEditorWarnKb);
  const indexProgress = useStore(indexProgressInStatusBar);
  const digestHint = useStore(vaultHealthDigestOnStartup);
  const healthDigest = useStore(vaultHealthDigestOnStartup);
  const options: Array<{ value: StartupMode; label: string; desc: string }> = [
    { value: "restore", label: t("settings.startup.restore"), desc: t("settings.startup.restoreDesc") },
    { value: "fresh", label: t("settings.startup.fresh"), desc: t("settings.startup.freshDesc") },
  ];
  return (
    <>
      <h3 className="settings-subheader" data-testid="settings-subheader-startup">
        {t("settings.startupHeading")}
      </h3>
      <div
        className="settings-card"
        role="radiogroup"
        aria-label={t("settings.startupHeading")}
      >
        {options.map((opt) => (
          <label
            key={opt.value}
            className={`setting-item setting-item-choice${mode === opt.value ? " is-selected" : ""}`}
            data-testid={`settings-startup-${opt.value}`}
          >
            <input
              type="radio"
              name="settings-startup-mode"
              checked={mode === opt.value}
              onChange={() => setStartupMode(opt.value)}
              data-testid={`settings-startup-radio-${opt.value}`}
            />
            <div className="setting-info">
              <div className="setting-name">{opt.label}</div>
              <div className="setting-desc">{opt.desc}</div>
            </div>
          </label>
        ))}
      </div>
      <div className="setting-desc" data-testid="settings-startup-hint">
        {t("settings.startup.hint")}
      </div>

      {/* #474: startup workspace template + "first open only / explicit always" gate */}
      <div className="settings-card">
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.startup.template")}</div>
            <div className="setting-desc">{t("settings.startup.templateDesc")}</div>
          </div>
          <select
            className="settings-select"
            value={template}
            aria-label={t("settings.startup.template")}
            data-testid="settings-startup-template"
            onChange={(e) => setStartupTemplate(e.target.value as WorkspaceStartupTemplate)}
          >
            <option value="">{t("settings.startup.templateRestore")}</option>
            {WORKSPACE_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {t(preset.nameKey)}
              </option>
            ))}
          </select>
        </div>
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.startup.templateMode")}</div>
            <div className="setting-desc">{t("settings.startup.templateModeDesc")}</div>
          </div>
          <select
            className="settings-select"
            value={templateMode}
            aria-label={t("settings.startup.templateMode")}
            data-testid="settings-startup-template-mode"
            onChange={(e) => setStartupTemplateMode(e.target.value as StartupTemplateMode)}
          >
            <option value="first">{t("settings.startup.templateModeFirst")}</option>
            <option value="always">{t("settings.startup.templateModeAlways")}</option>
          </select>
        </div>
      </div>
      <h3 className="settings-subheader" data-testid="settings-subheader-heavy-load">
        {t("settings.heavyLoadHeading")}
      </h3>
      <div
        className="settings-card"
        role="radiogroup"
        aria-label={t("settings.heavyLoadHeading")}
      >
        {([
          { value: "auto", label: "settings.heavyLoad.auto", desc: "settings.heavyLoad.autoDesc" },
          { value: "onDemand", label: "settings.heavyLoad.onDemand", desc: "settings.heavyLoad.onDemandDesc" },
        ] as Array<{ value: HeavyLoadMode; label: "settings.heavyLoad.auto" | "settings.heavyLoad.onDemand"; desc: "settings.heavyLoad.autoDesc" | "settings.heavyLoad.onDemandDesc" }>).map((opt) => (
          <label
            key={opt.value}
            className={`setting-item setting-item-choice${loadMode === opt.value ? " is-selected" : ""}`}
            data-testid={`settings-heavy-load-${opt.value}`}
          >
            <input
              type="radio"
              name="settings-heavy-load-mode"
              checked={loadMode === opt.value}
              onChange={() => setHeavyLoadMode(opt.value)}
              data-testid={`settings-heavy-load-radio-${opt.value}`}
            />
            <div className="setting-info">
              <div className="setting-name">{t(opt.label)}</div>
              <div className="setting-desc">{t(opt.desc)}</div>
            </div>
          </label>
        ))}
      </div>

      {/* Issue #482: workspace template applied on launch (empty = restore last layout) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.workspaceStartupTemplate")}</div>
          <div className="setting-desc">{t("settings.workspaceStartupTemplateDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={startupTemplate}
          spellCheck={false}
          aria-label={t("settings.workspaceStartupTemplate")}
          data-testid="settings-startup-template"
          onChange={(e) => setWorkspaceStartupTemplate(e.target.value)}
        />
      </div>
      {/* Issue #405 (settings batch 2): large-note warning threshold + index progress */}
      <h3 className="settings-subheader" data-testid="settings-subheader-large-notes">
        {t("settings.subheaderLargeNotes")}
      </h3>
      <div className="settings-card">
            <div className="setting-name">{t("settings.largeNoteEditorWarnKb")}</div>
            <div className="setting-desc">{t("settings.largeNoteEditorWarnKbDesc")}</div>
            type="number"
            min={1}
            step={1}
            value={warnKb}
            aria-label={t("settings.largeNoteEditorWarnKb")}
            data-testid="settings-large-note-editor-warn-kb"
            onChange={(e) => {
              const kb = Number(e.target.value);
              if (Number.isFinite(kb)) setLargeNoteEditorWarnKb(kb);
            }}
            <div className="setting-name">{t("settings.indexProgressInStatusBar")}</div>
            <div className="setting-desc">{t("settings.indexProgressInStatusBarDesc")}</div>
          <button
            className={`settings-toggle${indexProgress ? " is-on" : ""}`}
            role="switch"
            aria-checked={indexProgress}
            aria-label={t("settings.indexProgressInStatusBar")}
            data-testid="settings-index-progress-status-bar-toggle"
            onClick={() => setIndexProgressInStatusBar(!indexProgress)}
          >
            <span className="settings-toggle-thumb" />
          </button>
          <div className="setting-name">{t("settings.vaultHealthDigestOnStartup")}</div>
          <div className="setting-desc">{t("settings.vaultHealthDigestOnStartupDesc")}</div>
          className={`settings-toggle${digestHint ? " is-on" : ""}`}
          aria-checked={digestHint}
          aria-label={t("settings.vaultHealthDigestOnStartup")}
          data-testid="settings-vault-health-digest-toggle"
          onClick={() => setVaultHealthDigestOnStartup(!digestHint)}
            className={`settings-toggle${healthDigest ? " is-on" : ""}`}
            aria-checked={healthDigest}
            data-testid="settings-vault-health-digest-on-startup"
            onClick={() => setVaultHealthDigestOnStartup(!healthDigest)}
    </>
  );
}

/* ---------------- Appearance ---------------- */

/** The theme's current `--accent` (a 6-digit hex) for the color picker's
 *  no-override swatch. Falls back only if the var is unreadable/non-hex. */
function readCssAccent(): string {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    return /^#[0-9a-fA-F]{6}$/.test(v) ? v : "#8b7cf6";
  } catch {
    return "#8b7cf6";
  }
}

function AppearanceSection() {
  const intensity = useStore(motionIntensity);
  const systemReduced = useStore(reducedMotion);
  const motionDowngraded = isMotionDowngraded(intensity);
  const app = useApp();
  const t = useI18n();
  const ws = useStore(app.workspace.state);
  const quickZoom = useStore(quickFontZoom);
  /* Issue #482: focus mode also hides sidebars / ribbon / status bar (default ON) */
  const focusAutoHide = useStore(focusAutoHideSidebars);
  /* R94: interface — show inline title + show ribbon */
  const inlineTitle = useStore(showInlineTitle);
  const ribbon = useStore(showRibbon);
  /* R100: interface — show tab title bar + show status bar */
  const tabTitleBar = useStore(showTabTitleBar);
  const statusBar = useStore(showStatusBar);
  /* #475: focus writing mode — also hide both sidebars while focused (default ON) */
  const focusAutoHide = useStore(focusAutoHideSidebars);
  /* Issue #404: show search-index backfill progress in the status bar */
  const indexProgressOn = useStore(indexProgressInStatusBar);
  const accent = useStore(accentColor);
  // the <input type=color> needs a literal hex; with no override, reflect the
  // theme's actual --accent (read live) rather than hardcoding a color value.
  const accentSwatch = accent || readCssAccent();
  /* R85: font families (interface / text / monospace) — "" = theme default */
  const iFont = useStore(interfaceFont);
  const tFont = useStore(textFont);
  const mFont = useStore(monospaceFont);
  /* R20: Obsidian CSS compat — via the AppContext handle (features never import @compat) */
  const obsidianCss = useStore(app.obsidianCss.state);
  const obsidianEnabled = obsidianCss.enabled;
  /* Issue #261: display controls consolidated here from Editor / Files & links */
  const readable = useStore(readableLineLength);
  const lineWidth = useStore(readableLineWidth);
  const lineHeight = useStore(editorLineHeight);
  const lineNo = useStore(showLineNumbers);
  const detectExt = useStore(detectAllExtensions);
  const activeThemeListed =
    obsidianCss.activeTheme === "" ||
    obsidianCss.themes.some((th) => th.dir === obsidianCss.activeTheme);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.appearance")}</h2>

      <div className="settings-card">
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.baseColor")}</div>
          <div className="setting-desc">{t("settings.baseColorDesc")}</div>
        </div>
        {/* G2: Obsidian「基础颜色方案」is a dropdown (跟随系统/浅色/深色), not segmented */}
        <select
          className="settings-select"
          value={ws.theme}
          aria-label={t("settings.theme")}
          data-testid="settings-theme-select"
          onChange={(e) => app.workspace.setTheme(e.target.value as ThemeKind)}
        >
          <option value="system">{t("settings.themeSystem")}</option>
          <option value="light">{t("settings.themeLight")}</option>
          <option value="dark">{t("settings.themeDark")}</option>
        </select>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.accentColor")}</div>
          <div className="setting-desc">{t("settings.accentColorDesc")}</div>
        </div>
        <div className="settings-accent">
          <input
            type="color"
            className="settings-accent-input"
            value={accentSwatch}
            aria-label={t("settings.accentColor")}
            data-testid="settings-accent-color"
            onChange={(e) => setAccentColor(e.target.value)}
          />
          <button
            type="button"
            className="settings-accent-reset"
            data-testid="settings-accent-reset"
            onClick={() => setAccentColor("")}
          >
            {t("settings.accentReset")}
          </button>
        </div>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.theme")}</div>
          <div className="setting-desc">{t("settings.themeManageDesc")}</div>
        </div>
        <div className="settings-control-group">
          <select
            className="settings-select"
            data-testid="obsidian-theme-select"
            value={obsidianCss.activeTheme}
            aria-label={t("settings.obsidianTheme")}
            disabled={!obsidianEnabled}
            aria-disabled={!obsidianEnabled}
            onChange={(e) =>
              void app.obsidianCss
                .setTheme(e.target.value)
                .catch((err) => console.warn("[settings] obsidian theme change failed", err))
            }
          >
            <option value="">{t("settings.obsidianThemeDefault")}</option>
            {obsidianCss.themes.map((th) => (
              <option key={th.dir} value={th.dir}>
                {th.name}
              </option>
            ))}
            {/* active theme missing from the discovery list (e.g. files deleted):
                still shown so the persisted value stays visible (Obsidian口径) */}
            {!activeThemeListed && (
              <option value={obsidianCss.activeTheme}>{obsidianCss.activeTheme}</option>
            )}
          </select>
          <button
            className="settings-action-btn"
            type="button"
            disabled
            aria-disabled
            title={t("settings.themeManageDesc")}
            data-testid="settings-theme-manage"
          >
            {t("settings.manage")}
          </button>
        </div>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.installedThemes")}</div>
          <div className="setting-desc">{t("settings.installedThemesCount", { count: obsidianCss.themes.length })}</div>
        </div>
      </div>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-interface">{t("settings.subheaderInterface")}</h3>
      <div className="settings-card">

      {/* R100: show tab title bar (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.showTabTitleBar")}</div>
          <div className="setting-desc">{t("settings.showTabTitleBarDesc")}</div>
        </div>
        <button
          className={`settings-toggle${tabTitleBar ? " is-on" : ""}`}
          role="switch"
          aria-checked={tabTitleBar}
          aria-label={t("settings.showTabTitleBar")}
          data-testid="settings-tab-title-bar-toggle"
          onClick={() => setShowTabTitleBar(!tabTitleBar)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R94: show the left ribbon (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.showRibbon")}</div>
          <div className="setting-desc">{t("settings.showRibbonDesc")}</div>
        </div>
        <button
          className={`settings-toggle${ribbon ? " is-on" : ""}`}
          role="switch"
          aria-checked={ribbon}
          aria-label={t("settings.showRibbon")}
          data-testid="settings-ribbon-toggle"
          onClick={() => setShowRibbon(!ribbon)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R100: show the bottom status bar (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.showStatusBar")}</div>
          <div className="setting-desc">{t("settings.showStatusBarDesc")}</div>
        </div>
        <button
          className={`settings-toggle${statusBar ? " is-on" : ""}`}
          role="switch"
          aria-checked={statusBar}
          aria-label={t("settings.showStatusBar")}
          data-testid="settings-status-bar-toggle"
          onClick={() => setShowStatusBar(!statusBar)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* #475: focus writing mode — auto-hide both sidebars (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.focusAutoHideSidebars")}</div>
          <div className="setting-desc">{t("settings.focusAutoHideSidebarsDesc")}</div>
        </div>
        <button
          className={`settings-toggle${focusAutoHide ? " is-on" : ""}`}
          role="switch"
          aria-checked={focusAutoHide}
          aria-label={t("settings.focusAutoHideSidebars")}
          data-testid="settings-focus-auto-hide-sidebars"
          onClick={() => setFocusAutoHideSidebars(!focusAutoHide)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
      {/* Issue #404: search-index backfill progress in the status bar (default ON) */}
          <div className="setting-name">{t("settings.indexProgressInStatusBar")}</div>
          <div className="setting-desc">{t("settings.indexProgressInStatusBarDesc")}</div>
          className={`settings-toggle${indexProgressOn ? " is-on" : ""}`}
          aria-checked={indexProgressOn}
          aria-label={t("settings.indexProgressInStatusBar")}
          data-testid="settings-index-progress-toggle"
          onClick={() => setIndexProgressInStatusBar(!indexProgressOn)}
      {/* Issue #482: focus writing mode auto-hides sidebars / ribbon / status bar (default ON) */}
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-display">{t("settings.subheaderDisplay")}</h3>
      <div className="settings-card">

      {/* R94: show inline title (filename as H1 atop the note, default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.showInlineTitle")}</div>
          <div className="setting-desc">{t("settings.showInlineTitleDesc")}</div>
        </div>
        <button
          className={`settings-toggle${inlineTitle ? " is-on" : ""}`}
          role="switch"
          aria-checked={inlineTitle}
          aria-label={t("settings.showInlineTitle")}
          data-testid="settings-inline-title-toggle"
          onClick={() => setShowInlineTitle(!inlineTitle)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R50: readable line length — caps the body column width (default ON) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.readableLineLength")}</div>
        </div>
        <button
          className={`settings-toggle${readable ? " is-on" : ""}`}
          role="switch"
          aria-checked={readable}
          aria-label={t("settings.readableLineLength")}
          data-testid="settings-readable-toggle"
          onClick={() => setReadableLineLength(!readable)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.readableLineWidth")}</div>
          <div className="setting-desc">{t("settings.readableLineWidthDesc")}</div>
        </div>
        <div className="settings-slider">
          <input
            type="range"
            min={READABLE_LINE_WIDTH_MIN}
            max={READABLE_LINE_WIDTH_MAX}
            step={1}
            value={lineWidth}
            disabled={!readable}
            aria-label={t("settings.readableLineWidth")}
            data-testid="settings-readable-width"
            onChange={(e) => setReadableLineWidth(Number(e.target.value))}
          />
          <span
            className="settings-slider-value"
            data-testid="settings-readable-width-value"
          >
            {lineWidth}em
          </span>
        </div>
      </div>

      {/* Issue #405 (settings batch 2): body line height (default matches the old 1.65) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.editorLineHeight")}</div>
          <div className="setting-desc">{t("settings.editorLineHeightDesc")}</div>
        </div>
        <div className="settings-slider">
          <input
            type="range"
            min={EDITOR_LINE_HEIGHT_MIN}
            max={EDITOR_LINE_HEIGHT_MAX}
            step={0.05}
            value={lineHeight}
            aria-label={t("settings.editorLineHeight")}
            data-testid="settings-editor-line-height"
            onChange={(e) => setEditorLineHeight(Number(e.target.value))}
          />
          <span
            className="settings-slider-value"
            data-testid="settings-editor-line-height-value"
          >
            {lineHeight.toFixed(2)}
          </span>
        </div>
      </div>

      {/* R88: show line-number gutter in the editor (default OFF) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.showLineNumbers")}</div>
        </div>
        <button
          className={`settings-toggle${lineNo ? " is-on" : ""}`}
          role="switch"
          aria-checked={lineNo}
          aria-label={t("settings.showLineNumbers")}
          data-testid="settings-line-numbers-toggle"
          onClick={() => setShowLineNumbers(!lineNo)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {/* R155 / #205: show every file's extension in the explorer, incl .md */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.detectAllExtensions")}</div>
          <div className="setting-desc">{t("settings.detectAllExtensionsDesc")}</div>
        </div>
        <button
          className={`settings-toggle${detectExt ? " is-on" : ""}`}
          role="switch"
          aria-checked={detectExt}
          aria-label={t("settings.detectAllExtensions")}
          data-testid="settings-detect-extensions-toggle"
          onClick={() => setDetectAllExtensions(!detectExt)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.motionIntensity")}</div>
          <div className="setting-desc">{t("settings.motionIntensityDesc")}</div>
          {motionDowngraded && (
            <div className="setting-desc" data-testid="settings-motion-downgrade-hint">
              {t("settings.motionDowngradeHint")}
            </div>
          )}
          {systemReduced && (
            <div className="setting-desc" data-testid="settings-motion-reduced-hint">
              {t("settings.motionReducedHint")}
            </div>
          )}
        </div>
        <select
          className="settings-select"
          data-testid="settings-motion-intensity"
          value={intensity}
          aria-label={t("settings.motionIntensity")}
          onChange={(e) => setMotionIntensity(e.target.value as MotionIntensity)}
        >
          <option value="off">{t("settings.motionIntensityOff")}</option>
          <option value="restricted">{t("settings.motionIntensityRestricted")}</option>
          <option value="expressive">{t("settings.motionIntensityExpressive")}</option>
        </select>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-fonts">{t("settings.subheaderFonts")}</h3>
      <div className="settings-card">

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.interfaceFont")}</div>
          <div className="setting-desc">{t("settings.interfaceFontDesc")}</div>
        </div>
        <input
          type="text"
          className="settings-text-input"
          value={iFont}
          placeholder={t("settings.fontDefault")}
          aria-label={t("settings.interfaceFont")}
          data-testid="settings-font-interface"
          onChange={(e) => setInterfaceFont(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.textFont")}</div>
          <div className="setting-desc">{t("settings.textFontDesc")}</div>
        </div>
        <input
          type="text"
          className="settings-text-input"
          value={tFont}
          placeholder={t("settings.fontDefault")}
          aria-label={t("settings.textFont")}
          data-testid="settings-font-text"
          onChange={(e) => setTextFont(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.monospaceFont")}</div>
          <div className="setting-desc">{t("settings.monospaceFontDesc")}</div>
        </div>
        <input
          type="text"
          className="settings-text-input"
          value={mFont}
          placeholder={t("settings.fontDefault")}
          aria-label={t("settings.monospaceFont")}
          data-testid="settings-font-monospace"
          onChange={(e) => setMonospaceFont(e.target.value)}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.fontSize")}</div>
          <div className="setting-desc">{t("settings.fontSizeDesc")}</div>
        </div>
        <div className="settings-slider">
          <input
            type="range"
            min={11}
            max={28}
            step={1}
            value={ws.fontSize}
            aria-label={t("settings.fontSize")}
            data-testid="settings-font-size"
            onChange={(e) => app.workspace.setFontSize(Number(e.target.value))}
          />
          <span className="settings-slider-value" data-testid="settings-font-size-value">
            {ws.fontSize}px
          </span>
        </div>
      </div>

      {/* R227: quick font size adjustment — Ctrl/Cmd + scroll changes the font size (default OFF) */}
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.quickFontZoom")}</div>
          <div className="setting-desc">{t("settings.quickFontZoomDesc")}</div>
        </div>
        <button
          className={`settings-toggle${quickZoom ? " is-on" : ""}`}
          role="switch"
          aria-checked={quickZoom}
          aria-label={t("settings.quickFontZoom")}
          data-testid="settings-quick-font-zoom-toggle"
          onClick={() => setQuickFontZoom(!quickZoom)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-appearance-advanced">{t("settings.subheaderAdvanced")}</h3>
      <div className="settings-card">
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.obsidianCss")}</div>
            <div className="setting-desc">{t("settings.obsidianCssDesc")}</div>
          </div>
          <button
            className={`settings-toggle${obsidianEnabled ? " is-on" : ""}`}
            role="switch"
            aria-checked={obsidianEnabled}
            aria-label={t("settings.obsidianCss")}
            data-testid="obsidian-css-toggle"
            onClick={() =>
              void app.obsidianCss
                .setEnabled(!obsidianEnabled)
                .catch((err) => console.warn("[settings] obsidian css toggle failed", err))
            }
          >
            <span className="settings-toggle-thumb" />
          </button>
        </div>

        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.obsidianSnippets")}</div>
            <div className="setting-desc">{t("settings.obsidianSnippetsDesc")}</div>
          </div>
        </div>
        {obsidianCss.snippets.length === 0 ? (
          <div className="setting-item" data-testid="obsidian-snippets-empty">
            <div className="setting-info">
              <div className="setting-desc">{t("settings.obsidianSnippetsEmpty")}</div>
            </div>
          </div>
        ) : (
          obsidianCss.snippets.map((sn) => (
            <div className="setting-item" key={sn.name}>
              <div className="setting-info">
                <div className="setting-name">{sn.name}</div>
              </div>
              <button
                className={`settings-toggle${sn.enabled ? " is-on" : ""}`}
                role="switch"
                aria-checked={sn.enabled}
                aria-label={sn.name}
                disabled={!obsidianEnabled}
                aria-disabled={!obsidianEnabled}
                data-testid={`obsidian-snippet-toggle-${sn.name}`}
                onClick={() => {
                  void app.obsidianCss
                    .setSnippet(sn.name, !sn.enabled)
                    .catch((err) => console.warn("[settings] obsidian snippet toggle failed", err));
                }}
              >
                <span className="settings-toggle-thumb" />
              </button>
            </div>
          ))
        )}
      </div>

    </section>
  );
}

