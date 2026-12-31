// @vitest-environment jsdom
/**
 * Issue #405 — second-round settings batch (paste / cursor / quick capture /
 * daily-note extension / editor line height / export links / plugin denial log /
 * secret idle timeout / backup options / startup options).
 *
 * Pins the contract the rest of the app and the settings UI rely on:
 *  - exact localStorage keys + documented defaults (zero-regression defaults);
 *  - tolerant parsing / clamping for numeric and enum settings;
 *  - every row registered in SETTING_ROW_INDEX under the issue's section and
 *    findable by both English and Chinese search text;
 *  - en / zh / zh-Hant dictionary coverage for every new label and description.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localizedTexts, setLocale, type I18nKey } from "@core/i18n";
import {
  buildSettingsSearchIndex,
  searchSettingsEntries,
  SETTING_ROW_INDEX,
} from "@features/settings/settingsSearch";

const KEYS = {
  pasteHtmlAsSyntax: "geode.pasteHtmlAsSyntax",
  rememberCursorPerFile: "geode.rememberCursorPerFile",
  quickCaptureFolder: "geode.quickCaptureFolder",
  dailyNoteExtension: "geode.dailyNoteExtension",
  editorLineHeight: "geode.editorLineHeight",
  exportPreserveInternalLinks: "geode.exportPreserveInternalLinks",
  pluginDenialLogMax: "geode.pluginDenialLogMax",
  secretIdleTimeoutMinutes: "geode.secretIdleTimeoutMinutes",
  backupIncremental: "geode.backupIncremental",
  backupVerifyZip: "geode.backupVerifyZip",
  largeNoteEditorWarnKb: "geode.largeNoteEditorWarnKb",
  indexProgressInStatusBar: "geode.indexProgressInStatusBar",
} as const;

async function loadSettings() {
  vi.resetModules();
  const appearance = await import("@core/appearance");
  const quickCapture = await import("@core/quickCapture");
  const dailyNote = await import("@core/dailyNote");
  const exportMod = await import("@core/export");
  const denialLog = await import("@core/pluginDenialLog");
  const secrets = await import("@core/llm/secrets");
  const backup = await import("@core/backup");
  const startup = await import("@core/startup");
  return { appearance, quickCapture, dailyNote, exportMod, denialLog, secrets, backup, startup };
}

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
});

afterEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("settings batch 2 — defaults (#405)", () => {
  it("uses the issue's documented out-of-box values for all 12 settings", async () => {
    const s = await loadSettings();
    expect(s.appearance.pasteHtmlAsSyntax.get()).toBe(false);
    expect(s.appearance.rememberCursorPerFile.get()).toBe(true);
    expect(s.quickCapture.quickCaptureFolder.get()).toBe("00 Inbox");
    expect(s.dailyNote.dailyNoteExtension.get()).toBe(".md");
    expect(s.appearance.editorLineHeight.get()).toBe(1.65);
    expect(s.exportMod.exportPreserveInternalLinks.get()).toBe(false);
    expect(s.denialLog.pluginDenialLogMax.get()).toBe(200);
    expect(s.secrets.secretIdleTimeoutMinutes.get()).toBe(15);
    expect(s.backup.backupIncremental.get()).toBe(false);
    expect(s.backup.backupVerifyZip.get()).toBe(false);
    expect(s.startup.largeNoteEditorWarnKb.get()).toBe(1024);
    expect(s.startup.indexProgressInStatusBar.get()).toBe(true);
  });

  it("exports the documented bounds/default constants", async () => {
    const s = await loadSettings();
    expect(s.appearance.EDITOR_LINE_HEIGHT_DEFAULT).toBe(1.65);
    expect(s.appearance.EDITOR_LINE_HEIGHT_MIN).toBe(1.3);
    expect(s.appearance.EDITOR_LINE_HEIGHT_MAX).toBe(2.2);
    expect(s.quickCapture.QUICK_CAPTURE_FOLDER_DEFAULT).toBe("00 Inbox");
    expect(s.secrets.SECRET_IDLE_TIMEOUT_MINUTES_DEFAULT).toBe(15);
    expect(s.secrets.SECRET_IDLE_TIMEOUT_MINUTES_MIN).toBe(1);
    expect(s.secrets.SECRET_IDLE_TIMEOUT_MINUTES_MAX).toBe(120);
  });
});

describe("settings batch 2 — persistence (#405)", () => {
  it("persists every setting under the exact geode.* key and restores on reload", async () => {
    const s = await loadSettings();
    s.appearance.setPasteHtmlAsSyntax(true);
    s.appearance.setRememberCursorPerFile(false);
    s.quickCapture.setQuickCaptureFolder("Quick Notes");
    s.dailyNote.setDailyNoteExtension(".adoc");
    s.appearance.setEditorLineHeight(1.9);
    s.exportMod.setExportPreserveInternalLinks(true);
    s.denialLog.setPluginDenialLogMax(350);
    s.secrets.setSecretIdleTimeoutMinutes(30);
    s.backup.setBackupIncremental(true);
    s.backup.setBackupVerifyZip(true);
    s.startup.setLargeNoteEditorWarnKb(2048);
    s.startup.setIndexProgressInStatusBar(false);

    expect(localStorage.getItem(KEYS.pasteHtmlAsSyntax)).toBe("true");
    expect(localStorage.getItem(KEYS.rememberCursorPerFile)).toBe("false");
    expect(localStorage.getItem(KEYS.quickCaptureFolder)).toBe("Quick Notes");
    expect(localStorage.getItem(KEYS.dailyNoteExtension)).toBe(".adoc");
    expect(localStorage.getItem(KEYS.editorLineHeight)).toBe("1.9");
    expect(localStorage.getItem(KEYS.exportPreserveInternalLinks)).toBe("true");
    expect(localStorage.getItem(KEYS.pluginDenialLogMax)).toBe("350");
    expect(localStorage.getItem(KEYS.secretIdleTimeoutMinutes)).toBe("30");
    expect(localStorage.getItem(KEYS.backupIncremental)).toBe("true");
    expect(localStorage.getItem(KEYS.backupVerifyZip)).toBe("true");
    expect(localStorage.getItem(KEYS.largeNoteEditorWarnKb)).toBe("2048");
    expect(localStorage.getItem(KEYS.indexProgressInStatusBar)).toBe("false");

    const reloaded = await loadSettings();
    expect(reloaded.appearance.pasteHtmlAsSyntax.get()).toBe(true);
    expect(reloaded.appearance.rememberCursorPerFile.get()).toBe(false);
    expect(reloaded.quickCapture.quickCaptureFolder.get()).toBe("Quick Notes");
    expect(reloaded.dailyNote.dailyNoteExtension.get()).toBe(".adoc");
    expect(reloaded.appearance.editorLineHeight.get()).toBe(1.9);
    expect(reloaded.exportMod.exportPreserveInternalLinks.get()).toBe(true);
    expect(reloaded.denialLog.pluginDenialLogMax.get()).toBe(350);
    expect(reloaded.secrets.secretIdleTimeoutMinutes.get()).toBe(30);
    expect(reloaded.backup.backupIncremental.get()).toBe(true);
    expect(reloaded.backup.backupVerifyZip.get()).toBe(true);
    expect(reloaded.startup.largeNoteEditorWarnKb.get()).toBe(2048);
    expect(reloaded.startup.indexProgressInStatusBar.get()).toBe(false);
  });
});

describe("settings batch 2 — coercion and clamping (#405)", () => {
  it("clamps editor line height to 1.3–2.2 and falls back to 1.65", async () => {
    const s = await loadSettings();
    s.appearance.setEditorLineHeight(0.2);
    expect(s.appearance.editorLineHeight.get()).toBe(1.3);
    s.appearance.setEditorLineHeight(9);
    expect(s.appearance.editorLineHeight.get()).toBe(2.2);
    s.appearance.setEditorLineHeight(Number.NaN);
    expect(s.appearance.editorLineHeight.get()).toBe(1.65);
  });

  it("clamps secret idle timeout to 1–120 whole minutes", async () => {
    const s = await loadSettings();
    s.secrets.setSecretIdleTimeoutMinutes(0);
    expect(s.secrets.secretIdleTimeoutMinutes.get()).toBe(1);
    s.secrets.setSecretIdleTimeoutMinutes(999);
    expect(s.secrets.secretIdleTimeoutMinutes.get()).toBe(120);
    s.secrets.setSecretIdleTimeoutMinutes(15.6);
    expect(s.secrets.secretIdleTimeoutMinutes.get()).toBe(16);
  });

  it("whitelists the daily-note extension to .md / .adoc", async () => {
    const s = await loadSettings();
    expect(s.dailyNote.coerceDailyNoteExtension(".adoc")).toBe(".adoc");
    expect(s.dailyNote.coerceDailyNoteExtension(".md")).toBe(".md");
    expect(s.dailyNote.coerceDailyNoteExtension(".txt")).toBe(".md");
    expect(s.dailyNote.coerceDailyNoteExtension(null)).toBe(".md");
    s.dailyNote.setDailyNoteExtension(".txt");
    expect(s.dailyNote.dailyNoteExtension.get()).toBe(".md");
    expect(localStorage.getItem(KEYS.dailyNoteExtension)).toBe(".md");
  });

  it("recovers from corrupt stored values with the defaults", async () => {
    localStorage.setItem(KEYS.editorLineHeight, "not-a-number");
    localStorage.setItem(KEYS.secretIdleTimeoutMinutes, "999");
    localStorage.setItem(KEYS.dailyNoteExtension, ".txt");
    localStorage.setItem(KEYS.pluginDenialLogMax, "oops");
    localStorage.setItem(KEYS.largeNoteEditorWarnKb, "abc");
    const s = await loadSettings();
    expect(s.appearance.editorLineHeight.get()).toBe(1.65);
    expect(s.secrets.secretIdleTimeoutMinutes.get()).toBe(120);
    expect(s.dailyNote.dailyNoteExtension.get()).toBe(".md");
    expect(s.denialLog.pluginDenialLogMax.get()).toBe(200);
    expect(s.startup.largeNoteEditorWarnKb.get()).toBe(1024);
  });

  it("normalizes non-negative integer counts for the denial log and large-note threshold", async () => {
    const s = await loadSettings();
    s.denialLog.setPluginDenialLogMax(-10);
    expect(s.denialLog.pluginDenialLogMax.get()).toBe(0);
    s.denialLog.setPluginDenialLogMax(12.6);
    expect(s.denialLog.pluginDenialLogMax.get()).toBe(13);
    s.startup.setLargeNoteEditorWarnKb(0);
    expect(s.startup.largeNoteEditorWarnKb.get()).toBe(1);
    s.startup.setLargeNoteEditorWarnKb(512.4);
    expect(s.startup.largeNoteEditorWarnKb.get()).toBe(512);
  });
});

describe("settings batch 2 — settings search registration (#405)", () => {
  const EXPECTED: ReadonlyArray<{
    testid: string;
    sectionId: string;
    en: string;
    zh: string;
  }> = [
    { testid: "settings-paste-html-as-syntax-toggle", sectionId: "editor", en: "Paste HTML", zh: "粘贴 HTML" },
    { testid: "settings-remember-cursor-per-file-toggle", sectionId: "editor", en: "Remember cursor", zh: "光标位置" },
    { testid: "settings-quick-capture-folder", sectionId: "editor", en: "Quick capture folder", zh: "快速收集目录" },
    { testid: "settings-daily-extension", sectionId: "daily-notes", en: "Daily note extension", zh: "日记文件扩展名" },
    { testid: "settings-editor-line-height", sectionId: "appearance", en: "Body line height", zh: "正文行高" },
    { testid: "settings-export-preserve-internal-links-toggle", sectionId: "files-and-links", en: "Preserve internal links", zh: "内部链接" },
    { testid: "settings-plugin-denial-log-max", sectionId: "plugins", en: "Capability denial log", zh: "拒绝日志" },
    { testid: "settings-secret-idle-timeout", sectionId: "keychain", en: "Auto-lock after idle", zh: "自动重锁" },
    { testid: "settings-backup-incremental-toggle", sectionId: "backup", en: "Incremental backup", zh: "增量备份" },
    { testid: "settings-backup-verify-zip-toggle", sectionId: "backup", en: "Verify ZIP", zh: "校验 ZIP" },
    { testid: "settings-large-note-editor-warn-kb", sectionId: "startup", en: "large notes", zh: "超大笔记" },
    { testid: "settings-index-progress-status-bar-toggle", sectionId: "startup", en: "index progress", zh: "索引进度" },
  ];

  it("registers every row in SETTING_ROW_INDEX under the issue's section", () => {
    for (const item of EXPECTED) {
      const row = SETTING_ROW_INDEX.find((r) => r.targetTestId === item.testid);
      expect(row, item.testid).toBeDefined();
      expect(row?.sectionId, item.testid).toBe(item.sectionId);
      expect(row?.kind).toBe("setting");
      expect(row?.nameKey).toBeDefined();
      expect(row?.descKey).toBeDefined();
    }
  });

  it("finds every row by English and Chinese search text and jumps to its testid", () => {
    const entries = buildSettingsSearchIndex();
    for (const item of EXPECTED) {
      for (const query of [item.en, item.zh]) {
        const hits = searchSettingsEntries(entries, query);
        expect(
          hits.some((e) => e.kind === "setting" && e.targetTestId === item.testid),
          `${query} → ${item.testid}`,
        ).toBe(true);
      }
    }
  });

  it("does not disturb the existing 'line' ranking (inline title stays first)", () => {
    const entries = buildSettingsSearchIndex();
    expect(searchSettingsEntries(entries, "line")[0]?.targetTestId).toBe("settings-inline-title-toggle");
  });

  it("localizes every new label and description in en, zh and zh-Hant", () => {
    const keys: I18nKey[] = [];
    for (const item of EXPECTED) {
      const row = SETTING_ROW_INDEX.find((r) => r.targetTestId === item.testid);
      if (row?.nameKey) keys.push(row.nameKey);
      if (row?.descKey) keys.push(row.descKey);
    }
    for (const key of keys) {
      expect(localizedTexts(key), String(key)).toHaveLength(3);
    }
  });
});
