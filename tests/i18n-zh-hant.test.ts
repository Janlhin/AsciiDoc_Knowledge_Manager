// @vitest-environment jsdom
/**
 * Issue #269 — Traditional Chinese (`zh-Hant`) UI locale.
 * Covers system-language resolution, stored preference whitelist, three-way
 * dictionary key parity, representative Traditional Chinese strings and
 * Settings language switching / persistence.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { locale, localePref, resolveLocale, setLocale, t, type I18nKey } from "@core/i18n";
import * as dictAllProperties from "@core/i18n/dict.allproperties";
import * as dictApp from "@core/i18n/dict.app";
import * as dictBlockRef from "@core/i18n/dict.blockref";
import * as dictBookmarks from "@core/i18n/dict.bookmarks";
import * as dictPanels from "@core/i18n/dict.panels";
import * as dictQuery from "@core/i18n/dict.query";
import * as dictReaderTts from "@core/i18n/dict.readerTts";
import * as dictReview from "@core/i18n/dict.review";
import * as dictRstDjot from "@core/i18n/dict.rstDjot";
import * as dictSlides from "@core/i18n/dict.slides";
import * as dictSyntaxGuide from "@core/i18n/dict.syntaxGuide";
import * as dictViews from "@core/i18n/dict.views";
import { zhHant } from "@core/i18n/dict.zhHant";
import { requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { SettingsModal } from "@features/settings/SettingsModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FRAGMENTS = [
  dictApp,
  dictPanels,
  dictViews,
  dictBookmarks,
  dictAllProperties,
  dictSlides,
  dictQuery,
  dictReaderTts,
  dictBlockRef,
  dictSyntaxGuide,
  dictRstDjot,
  dictReview,
] as const;

function setBrowserLanguage(lang: string): void {
  Object.defineProperty(window.navigator, "language", {
    value: lang,
    configurable: true,
  });
}

function placeholders(text: string): string[] {
  return (text.match(/\{\w+\}/g) ?? []).sort();
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  setBrowserLanguage("en-US");
  setLocale("system");
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  requestSettingsSection("");
  localStorage.clear();
});

describe("resolveLocale (#269)", () => {
  it.each(["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-TW", "ZH-tw", "zh-HK-u-co-standard"])(
    "resolves %s to zh-Hant",
    (lang) => {
      setBrowserLanguage(lang);
      expect(resolveLocale("system")).toBe("zh-Hant");
    },
  );

  it.each(["zh-CN", "zh-SG", "zh", "zh-Hans", "en-US", "en", "ja-JP"])(
    "resolves %s without Traditional Chinese prefixes",
    (lang) => {
      setBrowserLanguage(lang);
      expect(resolveLocale("system")).toBe(lang.startsWith("zh") ? "zh" : "en");
    },
  );

  it("honours explicit preferences over system language", () => {
    setBrowserLanguage("zh-TW");
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("zh")).toBe("zh");
    expect(resolveLocale("zh-Hant")).toBe("zh-Hant");
  });
});

describe("detectInitialPref (#269)", () => {
  it("accepts stored zh-Hant and resolves the active locale", async () => {
    localStorage.setItem("geode.locale", "zh-Hant");
    setBrowserLanguage("en-US");
    vi.resetModules();
    const mod = await import("@core/i18n");
    expect(mod.localePref.get()).toBe("zh-Hant");
    expect(mod.locale.get()).toBe("zh-Hant");
    expect(mod.t("settings.language")).toBe("語言");
  });

  it("keeps historic zh as Simplified Chinese and falls back to system for unknown values", async () => {
    localStorage.setItem("geode.locale", "zh");
    vi.resetModules();
    let mod = await import("@core/i18n");
    expect(mod.localePref.get()).toBe("zh");
    expect(mod.locale.get()).toBe("zh");

    localStorage.setItem("geode.locale", "fr");
    vi.resetModules();
    mod = await import("@core/i18n");
    expect(mod.localePref.get()).toBe("system");
  });
});

describe("three-way i18n dictionary parity (#269)", () => {
  it("has identical key sets across en, zh and zh-Hant", () => {
    const en: Record<string, string> = {};
    const zh: Record<string, string> = {};
    for (const fragment of FRAGMENTS) {
      Object.assign(en, fragment.en);
      Object.assign(zh, fragment.zh);
    }
    const keysEn = Object.keys(en).sort();
    const keysZh = Object.keys(zh).sort();
    const keysHant = Object.keys(zhHant).sort();
    expect(keysEn.length).toBeGreaterThan(1200);
    expect(keysZh).toEqual(keysEn);
    expect(keysHant).toEqual(keysEn);
    for (const key of keysEn) {
      const value = zhHant[key];
      expect(typeof value).toBe("string");
      expect(value.length).toBeGreaterThan(0);
    }
  });

  it("preserves interpolation placeholders in every zh-Hant string", () => {
    for (const fragment of FRAGMENTS) {
      for (const [key, value] of Object.entries(fragment.en)) {
        expect(placeholders(zhHant[key] ?? "")).toEqual(placeholders(value));
      }
    }
  });

  it("converts representative keys to distinct Traditional Chinese", () => {
    const samples: ReadonlyArray<readonly [I18nKey, string]> = [
      ["settings.language", "語言"],
      ["settings.languageDesc", "預設跟隨系統語言，也可手動指定。"],
      ["settings.languageSystem", "跟隨系統"],
      ["settings.section.about", "關於"],
      ["app.ribbonExplorer", "檔案列表"],
      ["app.ribbonSearch", "搜尋"],
      ["app.ribbonSettings", "設定 (Ctrl+,)"],
      ["app.tabFileProperties", "檔案屬性"],
      ["app.rightPanelDisabled", "該面板已停用。可在設定 → 核心外掛中重新啟用對應外掛。"],
      ["app.newNote", "新增筆記"],
      ["app.gpuReasonProgramLink", "著色器程式連結失敗。"],
      ["cmd.newNote", "新增筆記"],
      ["cmd.showSearch", "搜尋：在所有檔案中搜尋"],
      ["cmd.openSettings", "開啟設定"],
      ["cmd.revealActiveFile", "在檔案列表中顯示當前檔案"],
      ["cmd.toggleFold", "摺疊/展開當前行"],
      ["settings.rebuildCacheDesc", "重新讀取所有筆記並重建元數據快取（標籤、連結、標題）。當搜尋或連結看起來過期時有用。"],
      ["editorMenu.cut", "剪下"],
      ["editorMenu.copy", "複製"],
      ["editorMenu.paste", "貼上"],
      ["explorer.copyPath", "複製庫內路徑"],
      ["debugInfo.copied", "調試資訊已複製到剪貼簿"],
      ["explorer.newFolder", "新增資料夾"],
      ["tags.empty", "庫中沒有標籤"],
      ["bookmarks.empty", "暫無書籤"],
      ["backup.remote.tokenSave", "儲存令牌"],
      ["backup.remote.tokenHint", "只存系統憑證庫；不寫入庫目錄、不寫入設定、不寫入日誌。"],
      ["settings.corePlugin.docAuditDesc", "按文件規範掃描整個倉庫並報告問題。"],
      ["settings.corePlugin.backlinksDesc", "顯示指向當前筆記的連結。"],
      ["settings.keychainEmpty", "尚未新增金鑰。金鑰用於儲存外掛使用的 API 金鑰和密碼等資訊。"],
      ["workspaces.save", "儲存"],
      ["workspaces.saveAs", "將當前佈局儲存為…"],
      ["allproperties.filterPlaceholder", "篩選屬性…"],
      ["allproperties.usageCountAria", "被 {count} 個檔案使用"],
      ["app.tabCloseRight", "關閉右側標籤頁"],
      ["app.openVaultButton", "開啟資料夾作為庫"],
      ["settings.excludedFilesDesc", "路徑比對任一模式（每行一條）的檔案會從搜尋和圖譜中隱藏、並在檔案樹中變暗。用「*」作通配符，或以「{regex}」前綴啟用正則。檔案仍可正常開啟。"],
    ];
    expect(samples.length).toBeGreaterThanOrEqual(30);
    for (const [key, expected] of samples) {
      const simplified = (dictApp.zh as Record<string, string>)[key] ??
        (dictPanels.zh as Record<string, string>)[key] ??
        (dictViews.zh as Record<string, string>)[key] ??
        (dictBookmarks.zh as Record<string, string>)[key] ??
        (dictAllProperties.zh as Record<string, string>)[key] ??
        (dictSlides.zh as Record<string, string>)[key] ??
        (dictQuery.zh as Record<string, string>)[key] ??
        (dictReaderTts.zh as Record<string, string>)[key] ??
        (dictBlockRef.zh as Record<string, string>)[key] ??
        "";
      expect(zhHant[key], key).toBe(expected);
      expect(zhHant[key], key).not.toBe(simplified);
    }
  });
});

describe("locale switching, t() and persistence (#269)", () => {
  it("switches to zh-Hant, persists preference and keeps en fallback / never throws", () => {
    setLocale("zh-Hant");
    expect(localePref.get()).toBe("zh-Hant");
    expect(locale.get()).toBe("zh-Hant");
    expect(localStorage.getItem("geode.locale")).toBe("zh-Hant");
    expect(t("settings.language")).toBe("語言");
    expect(t("allproperties.usageCountAria", { count: 3 })).toBe("被 3 個檔案使用");
    expect((t as (key: string) => string)("missing.key.for.test")).toBe("missing.key.for.test");

    setLocale("zh");
    expect(t("settings.language")).toBe("语言");
    expect(localStorage.getItem("geode.locale")).toBe("zh");

    setLocale("en");
    expect(t("settings.language")).toBe("Language");
  });

  it("offers 繁體中文 in Settings and persists selection on change", async () => {
    setLocale("zh");
    requestSettingsSection("about");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const app = {
      vault: { vaultName: "TestVault" },
      commands: { execute: vi.fn(async () => true) },
      workspace: { closeModal: vi.fn() },
      plugins: {
        revision: new Store(0),
        settingsSections: new Store([]),
        list: () => [],
        getIssues: () => [],
      },
      obsidianLoadReport: new Store([]),
      obsidianCss: { state: new Store({}) },
    } as never;
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
    });

    const select = host!.querySelector('[data-testid="settings-language"]') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    const options = Array.from(select!.options).map((o) => [o.value, o.textContent]);
    expect(options).toEqual([
      ["system", "跟随系统"],
      ["en", "English"],
      ["zh", "简体中文"],
      ["zh-Hant", "繁體中文"],
    ]);

    await act(async () => {
      select!.value = "zh-Hant";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(localePref.get()).toBe("zh-Hant");
    expect(locale.get()).toBe("zh-Hant");
    expect(localStorage.getItem("geode.locale")).toBe("zh-Hant");
  });
});
