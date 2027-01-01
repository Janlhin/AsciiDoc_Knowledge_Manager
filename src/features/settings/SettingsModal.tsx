import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import { confirmAction } from "@core/confirm";
import { clearSettingsSection, peekSettingsSection } from "@core/settingsNav";
import {
  localePref,
  setLocale,
  useI18n,
  type I18nKey,
  type LocalePref,
} from "@core/i18n";
import { PRODUCT } from "@core/product";
import { getPluginDescription } from "@core/plugins";
import { useStore } from "@core/store";
import { resolveSettingsSection } from "./settingsIa";
import {
  checkForUpdate,
  classifyUpdateError,
  downloadAndInstallUpdate,
  isReleaseBuild,
  updateSupported,
  type UpdateErrorInfo,
  type UpdateInfo,
} from "@core/update";
import { BackupSection } from "./BackupSection";
import { SettingsSearchBox } from "./SettingsSearchBox";
import { SettingsSnapshotSection } from "./SettingsSnapshotSection";
import {
  buildSettingsSearchIndex,
  NAV_GROUPS,
  searchSettingsOnce,
  type SettingsSearchEntry,
} from "./settingsSearch";
import { StartupSection, AppearanceSection } from "./settingsSections/DisplaySections";
import { SidebarSection } from "./settingsSections/SidebarSection";
import { EditorSection, FilesAndLinksSection } from "./settingsSections/EditorAndFilesSections";
import {
  TemplatesSection,
  DailyNotesSection,
  UniqueNotesSection,
  QuickSwitcherSection,
  NoteComposerSection,
  PagePreviewSection,
} from "./settingsSections/NoteSections";
import { KeychainSection, AiSection, DocAuditSection } from "./settingsSections/AiAndAuditSections";
import { ReviewSection } from "./settingsSections/ReviewSection";
import {
  PluginIssueBanner,
  PluginsSection,
  PluginSettingsBody,
  HotkeysSection,
  CommandPaletteSection,
} from "./settingsSections/PluginsSections";
import "./settings.scss";

/** Current app version — single source for the About card and the update row.
 *  ADKM: value comes from the product placeholder file; see docs/product-placeholders.adoc.
 *  Exported (R217) so app:show-debug-info reuses the same constant. */
export const APP_VERSION: string = PRODUCT.version;

/**
 * Set by the `app:check-updates` command right before it opens the settings
 * modal: the modal then opens on the About section and the update area runs
 * one check automatically. Module-level on purpose — the command fires before
 * the modal component exists.
 */
let pendingAutoCheck = false;

export function requestUpdateAutoCheck(): void {
  pendingAutoCheck = true;
}

/* Issue #261: 7 single-purpose left-nav groups (scheme B, by user task).
   Group definitions and legacy deep-link aliases live in ./settingsIa. */

export function SettingsModal() {
  const app = useApp();
  const t = useI18n();
  /* peek (don't consume) the auto-check flag — UpdateSection consumes it on mount */
  // R163: section is a string — fixed ids (SectionId) OR `plugin:<sectionId>` for
  // a per-plugin settings tab (Obsidian "one plugin, one tab" left-nav IA).
  const [section, setSection] = useState<string>(() => {
    if (pendingAutoCheck) return "about";
    const requested = peekSettingsSection();
    // Dynamic per-plugin tabs (`plugin:<id>`) are not in SECTION_IDS; keep them intact.
    return requested?.startsWith("plugin:") ? requested : resolveSettingsSection(requested);
  });
  const canonicalSection = section.startsWith("plugin:")
    ? section
    : resolveSettingsSection(section);
  const [pluginResetNotice, setPluginResetNotice] = useState<string | null>(null);
  /* #275: global search state — filters the nav and offers jump-to-control results */
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightTestId, setHighlightTestId] = useState<string | null>(null);
  const close = () => app.workspace.closeModal();
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const resetBuiltins = async () => {
    const ok = await confirmAction(
      t("settings.pluginResetConfirm"),
      t("settings.pluginResetConfirmTitle"),
    );
    if (!ok) return;
    const restored = await app.plugins.resetToDefaults();
    setPluginResetNotice(t("settings.pluginResetDone", { n: restored }));
  };

  // Consume the deep-link request so a later open starts on the default section.
  useEffect(() => {
    clearSettingsSection();
  }, []);

  /* R163: enabled plugins that contribute a settings section → one left-nav tab each */
  useStore(app.plugins.revision); // re-render on enable/disable/register
  const settingsSections = useStore(app.plugins.settingsSections);
  const pluginEntries = app.plugins.list();
  const enabledPluginIds = new Set(
    pluginEntries.filter((e) => e.enabled).map((e) => e.plugin.id),
  );
  const pluginTabs = settingsSections.filter((s) => enabledPluginIds.has(s.pluginId));
  const pluginTab = pluginTabs.find((s) => `plugin:${s.id}` === section);

  const descriptionByPluginId = new Map(
    pluginEntries.map((e) => [e.plugin.id, getPluginDescription(e.plugin)]),
  );
  const searchIndex = buildSettingsSearchIndex(
    pluginTabs.map((s) => ({
      id: s.id,
      pluginId: s.pluginId,
      name: s.name,
      description: descriptionByPluginId.get(s.pluginId),
    })),
  );
  const searchActive = searchQuery.trim() !== "";
  // Cache the index by (locale, plugin tabs) and score each entry once per keystroke (#650).
  const { results: searchResults, sectionIds } = useMemo(
    () => searchSettingsOnce(searchIndex, searchQuery),
    [searchIndex, searchQuery],
  );
  const visibleSections = searchActive ? sectionIds : null;
  const visiblePluginTabs = visibleSections === null
    ? pluginTabs
    : pluginTabs.filter((s) => visibleSections.has(`plugin:${s.id}`));

  const jumpToSearchEntry = (entry: SettingsSearchEntry) => {
    setSection(entry.sectionId);
    setSearchQuery("");
    setHighlightTestId(entry.targetTestId ?? null);
  };

  /* take focus away from the editor so keystrokes don't keep editing the note behind */
  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  /* #275: `/` or Ctrl/Cmd+F focuses global search; Esc clears it. */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target;
      const inEditable =
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !inEditable) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (e.key === "Escape" && searchQuery !== "" && !inEditable) {
        e.preventDefault();
        setSearchQuery("");
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [searchQuery]);

  /* #275: scroll the jumped-to control into view and briefly highlight it. */
  useEffect(() => {
    if (!highlightTestId) return;
    const el = panelRef.current?.querySelector<HTMLElement>(`[data-testid="${highlightTestId}"]`);
    if (!el) return;
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
    el.classList.add("settings-search-highlight");
    const timer = window.setTimeout(() => {
      el.classList.remove("settings-search-highlight");
    }, 1800);
    return () => {
      window.clearTimeout(timer);
      el.classList.remove("settings-search-highlight");
    };
  }, [highlightTestId, section]);

  /* if the open plugin tab's plugin gets disabled/uninstalled, fall back to Plugins */
  useEffect(() => {
    if (section.startsWith("plugin:") && pluginTab === undefined) setSection("plugins");
  }, [section, pluginTab]);

  return (
    <div
      className="modal-overlay"
      data-testid="settings-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="modal-panel settings-panel"
        role="dialog"
        aria-label={t("settings.title")}
        data-testid="settings-modal"
      >
        <button
          className="settings-close"
          aria-label={t("settings.close")}
          data-testid="settings-close"
          onClick={close}
        >
          <Icon name="x" size={16} />
        </button>

        <nav className="settings-nav" aria-label={t("settings.navAria")}>
          <SettingsSearchBox
            value={searchQuery}
            onChange={setSearchQuery}
            results={searchResults}
            onSelect={jumpToSearchEntry}
            inputRef={searchInputRef}
          />
          <div className="settings-nav-title settings-nav-root-title">{t("settings.title")}</div>
          {/* Issue #261: 7 fixed nav groups, each rendering a sub-title then its items */}
          {NAV_GROUPS.map((group) => {
            const items = group.items.filter(
              (item) => visibleSections === null || visibleSections.has(item.id),
            );
            if (items.length === 0) return null;
            return (
              <div key={group.testid}>
                <div className="settings-nav-title settings-nav-subtitle" data-testid={group.testid}>
                  {t(group.titleKey)}
                </div>
                {items.map((s) => (
                  <button
                    key={s.id}
                    hidden={s.alias === true}
                    className={`settings-nav-item${canonicalSection === resolveSettingsSection(s.id) ? " is-active" : ""}`}
                    data-testid={`settings-nav-${s.id}`}
                    onClick={() => setSection(resolveSettingsSection(s.id))}
                  >
                    <Icon name={s.icon} size={15} />
                    <span>{t(s.labelKey)}</span>
                  </button>
                ))}
              </div>
            );
          })}
          {/* R163: one left-nav entry per enabled plugin's settings tab */}
          {visiblePluginTabs.length > 0 && (
            <>
              <div className="settings-nav-title settings-nav-subtitle">
                {t("settings.pluginSettingsGroup")}
              </div>
              {visiblePluginTabs.map((s) => (
                <button
                  key={s.id}
                  className={`settings-nav-item${section === `plugin:${s.id}` ? " is-active" : ""}`}
                  data-testid={`settings-nav-plugin-${s.id}`}
                  onClick={() => setSection(`plugin:${s.id}`)}
                >
                  <Icon name="puzzle" size={15} />
                  <span>{s.name}</span>
                </button>
              ))}
            </>
          )}
        </nav>

        <div className="settings-content" data-testid={`settings-section-${canonicalSection}`}>
          <PluginIssueBanner onReset={() => void resetBuiltins()} />
          {pluginResetNotice !== null && (
            <div className="settings-plugin-reset-notice" data-testid="settings-plugin-reset-notice">
              {pluginResetNotice}
            </div>
          )}
          {canonicalSection === "about" && <AboutSection />}
          {canonicalSection === "editor" && <EditorSection />}
          {canonicalSection === "files-and-links" && <FilesAndLinksSection />}
          {canonicalSection === "appearance" && <AppearanceSection />}
          {canonicalSection === "sidebar" && <SidebarSection />}
          {canonicalSection === "startup" && <StartupSection />}
          {canonicalSection === "backup" && <BackupSection />}
          {canonicalSection === "hotkeys" && <HotkeysSection />}
          {canonicalSection === "keychain" && <KeychainSection />}
          {canonicalSection === "ai" && <AiSection />}
          {canonicalSection === "doc-audit" && <DocAuditSection />}
          {canonicalSection === "plugins" && (
            <PluginsSection setSection={setSection} onReset={() => void resetBuiltins()} />
          )}
          {section === "command-palette" && <CommandPaletteSection />}
          {section === "quick-switcher" && <QuickSwitcherSection />}
          {section === "note-composer" && <NoteComposerSection />}
          {section === "templates" && <TemplatesSection />}
          {section === "daily-notes" && <DailyNotesSection />}
          {section === "unique-notes" && <UniqueNotesSection />}
          {section === "page-preview" && <PagePreviewSection />}
          {section === "review" && <ReviewSection />}
          {/* R163: per-plugin settings tab (Obsidian "one plugin, one tab") */}
          {pluginTab && (
            <section>
              <h2 className="settings-heading">{pluginTab.name}</h2>
              <PluginSettingsBody key={pluginTab.id} section={pluginTab} />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}


/* ---------------- About ---------------- */

function AboutSection() {
  const app = useApp();
  const t = useI18n();
  // ADKM: the dropdown binds the PREFERENCE (may be "system"), while `t()`
  // keeps reading the resolved `locale`. See core/i18n.ts.
  const currentPref = useStore(localePref);
  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.about")}</h2>
      {updateSupported() && <UpdateSection />}
      <div className="about-card">
        {/* ADKM: all identity strings come from one placeholder file. */}
        <div className="about-logo">{PRODUCT.logo}</div>
        <div className="about-title">
          {PRODUCT.name} <span className="about-version">{APP_VERSION}</span>
        </div>
        <p className="about-desc">{PRODUCT.description}</p>
        <p className="about-stack">{PRODUCT.techStack}</p>
      </div>

      {/* Vault row: shows the active vault and opens the vault switcher modal
          (same app:switch-vault command as the status-bar vault button). */}
      <div className="setting-item" data-testid="settings-vault-row">
        <div className="setting-info">
          <div className="setting-name">{t("settings.vaultHeading")}</div>
          <div className="setting-desc">{t("settings.vaultDesc", { name: app.vault.vaultName })}</div>
        </div>
        <button
          className="settings-action-btn"
          type="button"
          data-testid="settings-switch-vault"
          onClick={() => app.commands.execute("app:switch-vault")}
        >
          {t("cmd.switchVault")}
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.language")}</div>
          <div className="setting-desc">{t("settings.languageDesc")}</div>
        </div>
        <select
          className="settings-select"
          data-testid="settings-language"
          value={currentPref}
          aria-label={t("settings.language")}
          onChange={(e) => setLocale(e.target.value as LocalePref)}
        >
          {/* ADKM: "Follow system" is the default; option labels are self-named */}
          <option value="system">{t("settings.languageSystem")}</option>
          <option value="en">English</option>
          <option value="zh">中文</option>
          <option value="zh-Hant">繁體中文</option>
        </select>
      </div>

      <SettingsSnapshotSection />
    </section>
  );
}

/* ---------------- Updates (desktop only) ---------------- */

type UpdatePhase = "idle" | "checking" | "none" | "available" | "downloading" | "installing";

interface UpdateProgressState {
  downloaded: number;
  contentLength: number | null;
}

interface UpdateErrorState extends UpdateErrorInfo {
  stage: "check" | "install";
}

/** Map a classified updater error to a localized, non-technical message key. */
function updateErrorKey(error: UpdateErrorState): I18nKey {
  if (error.stage === "install") {
    return error.kind === "security" ? "settings.update.securityError" : "settings.update.installFailed";
  }
  switch (error.kind) {
    case "no-channel":
      return "settings.update.noChannel";
    case "network":
      return "settings.update.networkError";
    case "security":
      return "settings.update.securityError";
    default:
      return "settings.update.checkFailed";
  }
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

/**
 * Update area at the top of the About section. Rendered only when
 * updateSupported(). State machine: idle→checking→(none|available)→
 * downloading→installing. Unmounting does NOT cancel a download (the plugin
 * cannot cancel); reopening the modal degrades the button back to idle —
 * known limitation per the R9 contract.
 */
function UpdateSection() {
  const t = useI18n();
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState<UpdateProgressState | null>(null);
  const [error, setError] = useState<UpdateErrorState | null>(null);
  /* drop state updates from promises that settle after unmount */
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const runCheck = async () => {
    setError(null);
    setInfo(null);
    setPhase("checking");
    try {
      const result = await checkForUpdate();
      if (!aliveRef.current) return;
      if (result !== null) {
        setInfo(result);
        setPhase("available");
      } else {
        setPhase("none");
      }
    } catch (err) {
      if (!aliveRef.current) return;
      setError({ stage: "check", ...classifyUpdateError(err, isReleaseBuild()) });
      setPhase("idle");
    }
  };

  const runInstall = async () => {
    setError(null);
    setProgress(null);
    setPhase("downloading");
    try {
      await downloadAndInstallUpdate((p) => {
        if (!aliveRef.current) return;
        if (p.kind === "finished") setPhase("installing");
        else setProgress({ downloaded: p.kind === "progress" ? p.downloaded : 0, contentLength: p.contentLength });
      });
      // on success relaunch() exits the app — nothing to do here
    } catch (err) {
      if (!aliveRef.current) return;
      const classified = classifyUpdateError(err, isReleaseBuild());
      setError({ stage: "install", ...classified });
      if (classified.kind === "security") {
        // Never offer another install attempt after a verification failure.
        setInfo(null);
        setPhase("idle");
      } else {
        setPhase("available"); // keep the install button so the user can retry
      }
    }
  };

  /* the app:check-updates command requested an automatic check on open */
  useEffect(() => {
    if (pendingAutoCheck) {
      pendingAutoCheck = false;
      void runCheck();
    }
    // mount-only: consume the command flag exactly once per modal open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const progressLabel =
    phase === "installing"
      ? t("settings.update.installing")
      : progress?.contentLength != null && progress.contentLength > 0
        ? t("settings.update.downloadingPct", {
            pct: Math.min(100, Math.round((progress.downloaded / progress.contentLength) * 100)),
          })
        : t("settings.update.downloadingBytes", {
            size: formatBytes(progress?.downloaded ?? 0),
          });

  return (
    <div className="update-section" data-testid="settings-update-section">
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.update.title")}</div>
          <div className="setting-desc">
            {t("settings.update.currentVersion", { version: APP_VERSION })}
            {!isReleaseBuild() && (
              <div className="update-release-only" data-testid="settings-update-release-only">
                {t("settings.update.releaseOnly")}
              </div>
            )}
          </div>
        </div>
        <button
          className="update-check-btn"
          data-testid="settings-check-updates"
          disabled={phase === "checking" || phase === "downloading" || phase === "installing"}
          onClick={() => void runCheck()}
        >
          {phase === "checking" ? t("settings.update.checking") : t("settings.update.check")}
        </button>
      </div>

      {phase === "none" && (
        <div className="update-status" data-testid="settings-update-status">
          {t("settings.update.upToDate")}
        </div>
      )}

      {info !== null && (phase === "available" || phase === "downloading" || phase === "installing") && (
        <div className="update-available">
          <div className="update-available-info">
            <div className="update-available-version">
              {t("settings.update.available", { version: info.version })}
            </div>
            {info.body && <p className="update-notes">{info.body}</p>}
          </div>
          {phase === "available" ? (
            <button
              className="update-install-btn"
              data-testid="settings-install-update"
              onClick={() => void runInstall()}
            >
              {t("settings.update.installRestart")}
            </button>
          ) : (
            <div className="update-progress" data-testid="settings-update-progress">
              <span className="update-progress-label">{progressLabel}</span>
              <div className="update-progress-track" aria-hidden="true">
                <div
                  className={`update-progress-fill${
                    phase === "installing" || progress?.contentLength == null
                      ? " is-indeterminate"
                      : ""
                  }`}
                  style={
                    phase !== "installing" && progress?.contentLength != null && progress.contentLength > 0
                      ? {
                          width: `${Math.min(
                            100,
                            (progress.downloaded / progress.contentLength) * 100,
                          )}%`,
                        }
                      : undefined
                  }
                />
              </div>
            </div>
          )}
        </div>
      )}

      {error !== null && (
        <div className="update-error-row">
          <div className="update-error" data-testid="settings-update-error">
            {t(updateErrorKey(error))}
          </div>
          {error.retryable && (
            <button
              className="update-error-retry"
              data-testid="settings-update-retry"
              onClick={() => void (error.stage === "check" ? runCheck() : runInstall())}
            >
              {t("settings.update.retry")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
