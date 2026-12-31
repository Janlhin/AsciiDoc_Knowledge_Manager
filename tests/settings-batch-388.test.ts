// @vitest-environment jsdom
/**
 * Issue #388 — settings skeleton batch: persistence defaults / clamping,
 * three-locale i18n, SETTING_ROW_INDEX registration and section UI coverage.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@core/i18n";
import { zhHant } from "@core/i18n/dict.zhHant";
import { DEFAULT_PREFS, parseGraphPrefs } from "@features/graph/graphPrefs";
import {
  buildSettingsSearchIndex,
  searchSettingsEntries,
  SETTING_ROW_INDEX,
} from "@features/settings/settingsSearch";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

interface RowSpec {
  storageKey: string;
  sectionId: string;
  targetTestId: string;
  nameKey: string;
  descKey: string;
  source: string;
}

const ROWS: readonly RowSpec[] = [
  {
    storageKey: "geode.adocCompletionEnabled",
    sectionId: "editor",
    targetTestId: "settings-adoc-completion-enabled",
    nameKey: "settings.adocCompletionEnabled",
    descKey: "settings.adocCompletionEnabledDesc",
    source: "src/features/settings/settingsSections/EditorAndFilesSections.tsx",
  },
  {
    storageKey: "geode.adocCompletionMaxItems",
    sectionId: "editor",
    targetTestId: "settings-adoc-completion-max-items",
    nameKey: "settings.adocCompletionMaxItems",
    descKey: "settings.adocCompletionMaxItemsDesc",
    source: "src/features/settings/settingsSections/EditorAndFilesSections.tsx",
  },
  {
    storageKey: "geode.adocCompletionRankByRecent",
    sectionId: "editor",
    targetTestId: "settings-adoc-completion-rank-recent",
    nameKey: "settings.adocCompletionRankByRecent",
    descKey: "settings.adocCompletionRankByRecentDesc",
    source: "src/features/settings/settingsSections/EditorAndFilesSections.tsx",
  },
  {
    storageKey: "geode.adocInsertLinkSyntax",
    sectionId: "files-and-links",
    targetTestId: "settings-adoc-insert-link-syntax",
    nameKey: "settings.adocInsertLinkSyntax",
    descKey: "settings.adocInsertLinkSyntaxDesc",
    source: "src/features/settings/settingsSections/EditorAndFilesSections.tsx",
  },
  {
    storageKey: "geode.adocAttributeHeaderAsProperties",
    sectionId: "files-and-links",
    targetTestId: "settings-adoc-attribute-header-as-properties",
    nameKey: "settings.adocAttributeHeaderAsProperties",
    descKey: "settings.adocAttributeHeaderAsPropertiesDesc",
    source: "src/features/settings/settingsSections/EditorAndFilesSections.tsx",
  },
  {
    storageKey: "geode.auditRespectExcludedFiles",
    sectionId: "files-and-links",
    targetTestId: "settings-audit-respect-excluded-files",
    nameKey: "settings.auditRespectExcludedFiles",
    descKey: "settings.auditRespectExcludedFilesDesc",
    source: "src/features/settings/settingsSections/EditorAndFilesSections.tsx",
  },
  {
    storageKey: "auditRequiredAttributesForAdoc",
    sectionId: "doc-audit",
    targetTestId: "settings-audit-required-attributes-for-adoc",
    nameKey: "settings.auditRequiredAttributesForAdoc",
    descKey: "settings.auditRequiredAttributesForAdocDesc",
    source: "src/features/settings/settingsSections/AiAndAuditSections.tsx",
  },
  {
    storageKey: "geode.recentFilesWindowDays",
    sectionId: "sidebar",
    targetTestId: "settings-recent-files-window-days",
    nameKey: "settings.recentFilesWindowDays",
    descKey: "settings.recentFilesWindowDaysDesc",
    source: "src/features/settings/settingsSections/SidebarSection.tsx",
  },
  {
    storageKey: "geode.rightPanelAutoFollowActiveFile",
    sectionId: "sidebar",
    targetTestId: "settings-right-panel-auto-follow",
    nameKey: "settings.rightPanelAutoFollowActiveFile",
    descKey: "settings.rightPanelAutoFollowActiveFileDesc",
    source: "src/features/settings/settingsSections/SidebarSection.tsx",
  },
  {
    storageKey: "geode.switcherAnchorModeEnabled",
    sectionId: "quick-switcher",
    targetTestId: "settings-switcher-anchor-mode",
    nameKey: "settings.switcherAnchorModeEnabled",
    descKey: "settings.switcherAnchorModeEnabledDesc",
    source: "src/features/settings/settingsSections/NoteSections.tsx",
  },
  {
    storageKey: "geode.switcherMaxResults",
    sectionId: "quick-switcher",
    targetTestId: "settings-switcher-max-results",
    nameKey: "settings.switcherMaxResults",
    descKey: "settings.switcherMaxResultsDesc",
    source: "src/features/settings/settingsSections/NoteSections.tsx",
  },
  {
    storageKey: "geode.vaultHealthDigestOnStartup",
    sectionId: "startup",
    targetTestId: "settings-vault-health-digest-on-startup",
    nameKey: "settings.vaultHealthDigestOnStartup",
    descKey: "settings.vaultHealthDigestOnStartupDesc",
    source: "src/features/settings/settingsSections/DisplaySections.tsx",
  },
  {
    storageKey: "includeEdges",
    sectionId: "graphPrefs",
    targetTestId: "graph-include-edges",
    nameKey: "settings.graphIncludeEdges",
    descKey: "settings.graphIncludeEdgesDesc",
    source: "src/features/graph/GraphView.tsx",
  },
];

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
});

afterEach(() => {
  localStorage.clear();
});

async function loadStores() {
  vi.resetModules();
  return import("@core/issue388Settings");
}

describe("issue #388 — default values and persistence", () => {
  it("ships zero-regression defaults for every new setting", async () => {
    const s = await loadStores();
    expect(s.adocCompletionEnabled.get()).toBe(true);
    expect(s.adocCompletionMaxItems.get()).toBe(40);
    expect(s.adocCompletionRankByRecent.get()).toBe(true);
    expect(s.adocInsertLinkSyntax.get()).toBe("xref");
    expect(s.adocAttributeHeaderAsProperties.get()).toBe(true);
    expect(s.auditRespectExcludedFiles.get()).toBe(true);
    expect(s.auditRequiredAttributesForAdoc.get()).toBe(true);
    expect(s.recentFilesWindowDays.get()).toBe(14);
    expect(s.rightPanelAutoFollowActiveFile.get()).toBe(true);
    expect(s.switcherAnchorModeEnabled.get()).toBe(true);
    expect(s.switcherMaxResults.get()).toBe(100);
    expect(s.vaultHealthDigestOnStartup.get()).toBe(false);
    expect(DEFAULT_PREFS.includeEdges).toBe(false);
    expect(parseGraphPrefs(null).includeEdges).toBe(false);
  });

  it("persists every setting under its issue key across module reload", async () => {
    const s = await loadStores();
    s.setAdocCompletionEnabled(false);
    s.setAdocCompletionMaxItems(80);
    s.setAdocCompletionRankByRecent(false);
    s.setAdocInsertLinkSyntax("link-macro");
    s.setAdocAttributeHeaderAsProperties(false);
    s.setAuditRespectExcludedFiles(false);
    s.setAuditRequiredAttributesForAdoc(false);
    s.setRecentFilesWindowDays(0);
    s.setRightPanelAutoFollowActiveFile(false);
    s.setSwitcherAnchorModeEnabled(false);
    s.setSwitcherMaxResults(150);
    s.setVaultHealthDigestOnStartup(true);
    localStorage.setItem("geode.graphPrefs", JSON.stringify({ includeEdges: true }));

    expect(localStorage.getItem("geode.adocCompletionEnabled")).toBe("false");
    expect(localStorage.getItem("geode.adocCompletionMaxItems")).toBe("80");
    expect(localStorage.getItem("geode.adocCompletionRankByRecent")).toBe("false");
    expect(localStorage.getItem("geode.adocInsertLinkSyntax")).toBe("link-macro");
    expect(localStorage.getItem("geode.adocAttributeHeaderAsProperties")).toBe("false");
    expect(localStorage.getItem("geode.auditRespectExcludedFiles")).toBe("false");
    expect(localStorage.getItem("auditRequiredAttributesForAdoc")).toBe("false");
    expect(localStorage.getItem("geode.recentFilesWindowDays")).toBe("0");
    expect(localStorage.getItem("geode.rightPanelAutoFollowActiveFile")).toBe("false");
    expect(localStorage.getItem("geode.switcherAnchorModeEnabled")).toBe("false");
    expect(localStorage.getItem("geode.switcherMaxResults")).toBe("150");
    expect(localStorage.getItem("geode.vaultHealthDigestOnStartup")).toBe("true");

    const reloaded = await loadStores();
    expect(reloaded.adocCompletionEnabled.get()).toBe(false);
    expect(reloaded.adocCompletionMaxItems.get()).toBe(80);
    expect(reloaded.adocCompletionRankByRecent.get()).toBe(false);
    expect(reloaded.adocInsertLinkSyntax.get()).toBe("link-macro");
    expect(reloaded.adocAttributeHeaderAsProperties.get()).toBe(false);
    expect(reloaded.auditRespectExcludedFiles.get()).toBe(false);
    expect(reloaded.auditRequiredAttributesForAdoc.get()).toBe(false);
    expect(reloaded.recentFilesWindowDays.get()).toBe(0);
    expect(reloaded.rightPanelAutoFollowActiveFile.get()).toBe(false);
    expect(reloaded.switcherAnchorModeEnabled.get()).toBe(false);
    expect(reloaded.switcherMaxResults.get()).toBe(150);
    expect(reloaded.vaultHealthDigestOnStartup.get()).toBe(true);
    expect(parseGraphPrefs(localStorage.getItem("geode.graphPrefs")).includeEdges).toBe(true);
  });

  it("clamps numeric settings and validates enum/corrupt values", async () => {
    const s = await loadStores();
    s.setAdocCompletionMaxItems(999);
    expect(s.adocCompletionMaxItems.get()).toBe(200);
    s.setAdocCompletionMaxItems(1);
    expect(s.adocCompletionMaxItems.get()).toBe(10);

    s.setRecentFilesWindowDays(-5);
    expect(s.recentFilesWindowDays.get()).toBe(0);
    s.setRecentFilesWindowDays(9999);
    expect(s.recentFilesWindowDays.get()).toBe(365);

    s.setSwitcherMaxResults(1);
    expect(s.switcherMaxResults.get()).toBe(10);
    s.setSwitcherMaxResults(9999);
    expect(s.switcherMaxResults.get()).toBe(500);

    s.setAdocInsertLinkSyntax("bogus" as "xref");
    expect(s.adocInsertLinkSyntax.get()).toBe("xref");
    s.setAdocInsertLinkSyntax("xref-short");
    expect(s.adocInsertLinkSyntax.get()).toBe("xref-short");

    localStorage.setItem("geode.adocCompletionMaxItems", "not-a-number");
    localStorage.setItem("geode.adocInsertLinkSyntax", "invalid");
    localStorage.setItem("geode.graphPrefs", "{corrupt");
    const reloaded = await loadStores();
    expect(reloaded.adocCompletionMaxItems.get()).toBe(40);
    expect(reloaded.adocInsertLinkSyntax.get()).toBe("xref");
    expect(parseGraphPrefs(localStorage.getItem("geode.graphPrefs")).includeEdges).toBe(false);
  });
});

describe("issue #388 — i18n and settings search index", () => {
  it("registers every setting row with the right section and rendered testid", () => {
    for (const row of ROWS) {
      const def = SETTING_ROW_INDEX.find((r) => r.targetTestId === row.targetTestId);
      expect(def, `SETTING_ROW_INDEX missing ${row.targetTestId}`).toBeDefined();
      expect(def?.sectionId).toBe(row.sectionId);
      expect(def?.nameKey).toBe(row.nameKey);
      expect(def?.descKey).toBe(row.descKey);
      expect(read("../" + row.source)).toContain(`data-testid="${row.targetTestId}"`);
    }
  });

  it("provides en / zh / zh-Hant strings for every new name and description", () => {
    const keys = ROWS.flatMap((r) => [r.nameKey, r.descKey]);
    for (const locale of ["en", "zh", "zh-Hant"] as const) {
      setLocale(locale);
      for (const key of keys) {
        const text = t(key as never);
        expect(text, `${locale} ${key}`).not.toBe(key);
        expect(text.length).toBeGreaterThan(0);
      }
    }
    for (const key of keys) {
      expect(typeof (zhHant as Record<string, string>)[key]).toBe("string");
    }
  });

  it("makes every new setting discoverable via global settings search in en and zh", () => {
    const entries = buildSettingsSearchIndex();
    for (const row of ROWS) {
      const matchEn = searchSettingsEntries(entries, t(row.nameKey as never));
      expect(
        matchEn.some((e) => e.targetTestId === row.targetTestId),
        `en search for ${row.nameKey}`,
      ).toBe(true);
    }
    setLocale("zh");
    for (const row of ROWS) {
      const matchZh = searchSettingsEntries(entries, t(row.nameKey as never));
      expect(
        matchZh.some((e) => e.targetTestId === row.targetTestId),
        `zh search for ${row.nameKey}`,
      ).toBe(true);
    }
  });
});
