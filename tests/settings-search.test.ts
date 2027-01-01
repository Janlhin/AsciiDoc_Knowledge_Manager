/**
 * Issue #275 — declarative global settings search index.
 * Verifies coverage of fixed sections, individual setting rows, core-plugin
 * rows and dynamic `plugin:<id>` tabs, plus cross-locale / tokenized matching.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale, t } from "@core/i18n";
import {
  buildSettingsSearchIndex,
  matchedSectionIds,
  matchesSettingsEntry,
  NAV_GROUPS,
  normalizeSearchText,
  searchSettingsEntries,
  searchSettingsOnce,
  SETTING_ROW_INDEX,
  type PluginTabSearchInput,
} from "@features/settings/settingsSearch";

const read = (p: string) => {
  const file = fileURLToPath(new URL(p, import.meta.url));
  if (!p.endsWith("SettingsModal.tsx")) return readFileSync(file, "utf8");
  const partsDir = join(dirname(file), "settingsSections");
  const parts = existsSync(partsDir)
    ? readdirSync(partsDir)
        .filter((name) => /\.(ts|tsx)$/.test(name))
        .sort()
        .map((name) => readFileSync(join(partsDir, name), "utf8"))
    : [];
  return [readFileSync(file, "utf8"), ...parts].join("\n");
};

const settingsUiSource = () => {
  const dir = fileURLToPath(new URL("../src/features/settings", import.meta.url));
  const parts = readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isFile() && e.name.endsWith(".tsx")) return [readFileSync(join(dir, e.name), "utf8")];
    if (e.isDirectory() && e.name === "settingsSections") {
      const sub = join(dir, e.name);
      return readdirSync(sub).filter((f) => f.endsWith(".tsx")).map((f) => readFileSync(join(sub, f), "utf8"));
    }
    return [];
  });
  // #388: the `graphPrefs` row's control lives in the graph settings panel.
  parts.push(readFileSync(fileURLToPath(new URL("../src/features/graph/GraphView.tsx", import.meta.url)), "utf8"));
  return parts.join("\n");
};

const pluginTabs: PluginTabSearchInput[] = [
  {
    id: "demo-plugin:settings:1",
    pluginId: "demo-plugin",
    name: "Demo Note Tools",
    description: "Configure demo note formatting",
  },
];

beforeEach(() => {
  setLocale("en");
});

describe("settings search index coverage (#275)", () => {
  it("declares an entry for every fixed nav section and group", () => {
    const entries = buildSettingsSearchIndex(pluginTabs);
    for (const group of NAV_GROUPS) {
      expect(entries.some((e) => e.id === `section/${group.items[0].id}` && e.group === t(group.titleKey))).toBe(true);
      for (const item of group.items) {
        const entry = entries.find((e) => e.id === `section/${item.id}`);
        expect(entry).toBeDefined();
        expect(entry?.sectionId).toBe(item.id);
        expect(entry?.label).toBe(t(item.labelKey));
        expect(entry?.group).toBe(t(group.titleKey));
      }
    }
  });

  it("indexes individual setting rows with existing data-testid targets", () => {
    expect(SETTING_ROW_INDEX.length).toBeGreaterThan(70);

    const source = settingsUiSource();
    const entries = buildSettingsSearchIndex(pluginTabs);
    for (const row of SETTING_ROW_INDEX) {
      expect(row.targetTestId).toBeDefined();
      const literal = source.includes(`data-testid="${row.targetTestId}"`);
      const template =
        (row.targetTestId.startsWith("settings-startup-") &&
          source.includes('data-testid={`settings-startup-${opt.value}`}')) ||
        (row.targetTestId.startsWith("settings-heavy-load-") &&
          source.includes('data-testid={`settings-heavy-load-${opt.value}`}'));
      expect(literal || template, `unknown targetTestId ${row.targetTestId}`).toBe(true);
      expect(entries.some((e) => e.targetTestId === row.targetTestId && e.sectionId === row.sectionId)).toBe(true);
    }
  });

  it("indexes every rendered setting control testid (#444)", () => {
    const source = settingsUiSource();
    const rendered = new Set([...source.matchAll(/data-testid=["']([^"']+)["']/g)].map((m) => m[1]));
    const indexed = new Set(SETTING_ROW_INDEX.map((row) => row.targetTestId));
    // Modal/search chrome, subheaders, value/hint/banner/empty/status readouts
    // and one-off action buttons are not addressable setting rows.
    const nonRowChrome = new Set([
      "settings-ai-add", "settings-ai-remove", "settings-ai-save", "settings-ai-test",
      "settings-backup-recovery-code", "settings-check-updates", "settings-core-plugin-list",
      "settings-install-update", "settings-obsidian-errors", "settings-switch-vault",
      "settings-untrusted-plugins", "settings-update-release-only", "settings-update-retry",
      "settings-vault-inherits-global",
    ]);
    const isChrome = (id: string) =>
      /^settings-(?:search|nav|modal|overlay|close|subheader-)/.test(id) ||
      /(?:-value|-hint|-empty|-status|-progress|-error|-notice|-banner|-count|-detail|-reset|-search)$/.test(id) ||
      nonRowChrome.has(id);
    const missing = [...rendered].filter(
      (id) => id.startsWith("settings-") && !isChrome(id) && !indexed.has(id),
    );
    expect(missing, `rendered setting controls missing from SETTING_ROW_INDEX`).toEqual([]);

    const entries = buildSettingsSearchIndex();
    for (const [query, testid] of [
      ["最近修改窗口", "settings-recent-files-window-days"],
      ["recent files window", "settings-recent-files-window-days"],
      ["新笔记默认格式", "settings-newnote-format"],
      ["Default format for new notes", "settings-newnote-format"],
      ["xref 打开", "settings-adoc-xref-open-mode"],
      ["AsciiDoc file link open mode", "settings-adoc-xref-open-mode"],
      ["自动计划备份", "settings-backup-schedule-toggle"],
      ["scheduled backup", "settings-backup-schedule-toggle"],
      ["bundle 模板", "settings-bundle-panel"],
      ["Bundle templates", "settings-bundle-panel"],
    ] as const) {
      expect(
        searchSettingsEntries(entries, query).some(
          (e) => e.kind === "setting" && e.targetTestId === testid,
        ),
        `${query} should jump to ${testid}`,
      ).toBe(true);
    }
  });

  it("includes core-plugin rows and dynamic plugin:<id> settings tabs", () => {
    const entries = buildSettingsSearchIndex(pluginTabs);
    expect(entries.some((e) => e.kind === "core-plugin" && e.targetTestId === "core-plugin-page-preview")).toBe(true);
    const tab = entries.find((e) => e.kind === "plugin-tab");
    expect(tab?.sectionId).toBe("plugin:demo-plugin:settings:1");
    expect(tab?.label).toBe("Demo Note Tools");
    expect(tab?.plugin).toBe("Demo Note Tools");
    expect(tab?.searchText).toContain("demo-plugin");
    expect(searchSettingsEntries(entries, "demo note")[0]?.sectionId).toBe(tab?.sectionId);
    expect(searchSettingsEntries(entries, "note formatting")[0]?.sectionId).toBe(tab?.sectionId);
  });
});

describe("settings search matching (#275)", () => {
  it("is case-insensitive and matches name, description, group and plugin name", () => {
    const entries = buildSettingsSearchIndex(pluginTabs);
    const byName = searchSettingsEntries(entries, "LINE NUMBERS");
    expect(byName.some((e) => e.targetTestId === "settings-line-numbers-toggle")).toBe(true);
    const byDesc = searchSettingsEntries(entries, "os credential store");
    expect(byDesc.some((e) => e.sectionId === "keychain")).toBe(true);
    const byGroup = searchSettingsEntries(entries, "core plugins");
    expect(byGroup.some((e) => e.sectionId === "core-plugins")).toBe(true);
    const byPlugin = searchSettingsEntries(entries, "demo plugin");
    expect(byPlugin.some((e) => e.kind === "plugin-tab")).toBe(true);
  });

  it("supports tokenized queries in any order", () => {
    const entries = buildSettingsSearchIndex();
    const hits = searchSettingsEntries(entries, "numbers line");
    expect(hits.some((e) => e.targetTestId === "settings-line-numbers-toggle")).toBe(true);
    expect(matchesSettingsEntry(entries.find((e) => e.targetTestId === "settings-line-numbers-toggle")!, "line numbers")).toBe(true);
    expect(matchesSettingsEntry(entries.find((e) => e.targetTestId === "settings-line-numbers-toggle")!, "vim keybindings")).toBe(false);
  });

  it("matches both en and zh dictionaries regardless of UI locale", () => {
    const entries = buildSettingsSearchIndex();
    const lineEntry = entries.find((e) => e.targetTestId === "settings-line-numbers-toggle")!;
    expect(lineEntry.searchText).toContain("行号");
    expect(searchSettingsEntries(entries, "行号").some((e) => e.targetTestId === "settings-line-numbers-toggle")).toBe(true);

    setLocale("zh");
    expect(t("settings.searchAria")).toBe("搜索设置");
    expect(searchSettingsEntries(entries, "line numbers").some((e) => e.targetTestId === "settings-line-numbers-toggle")).toBe(true);
    expect(searchSettingsEntries(entries, "行号").some((e) => e.targetTestId === "settings-line-numbers-toggle")).toBe(true);
  });

  it("ranks label matches above description/group matches", () => {
    const entries = buildSettingsSearchIndex();
    const hits = searchSettingsEntries(entries, "editor");
    expect(hits[0]?.label.toLowerCase()).toContain("editor");
  });

  it("returns no matches for empty or unknown queries and keeps matched sections in sync", () => {
    const entries = buildSettingsSearchIndex(pluginTabs);
    expect(searchSettingsEntries(entries, "")).toEqual([]);
    expect(searchSettingsEntries(entries, "   ")).toEqual([]);
    expect(searchSettingsEntries(entries, "zzzz-no-such-setting")).toEqual([]);
    const sections = matchedSectionIds(entries, "show line numbers");
    // #261 IA: display settings (incl. line numbers) live under appearance.
    expect(sections.has("appearance")).toBe(true);
    expect(sections.size).toBeLessThan(NAV_GROUPS.flatMap((g) => g.items).length);
  });

  it("normalizes full-width characters for NFKC-tolerant matching", () => {
    expect(normalizeSearchText("ＬＩＮＥ　ＮＵＭＢＥＲＳ")).toContain("line");
    expect(matchesSettingsEntry(
      buildSettingsSearchIndex().find((e) => e.targetTestId === "settings-line-numbers-toggle")!,
      "ＬＩＮＥ ＮＵＭＢＥＲＳ",
    )).toBe(true);
  });
});

describe("settings search memoization (#650)", () => {
  const originalLocale = setLocale("en");

  afterEach(() => {
    setLocale(originalLocale);
  });

  it("reuses the built index for identical locale and plugin tabs", () => {
    const first = buildSettingsSearchIndex(pluginTabs);
    const second = buildSettingsSearchIndex(pluginTabs);
    expect(second).toBe(first);
    expect(buildSettingsSearchIndex()).not.toBe(first);
  });

  it("rebuilds when the active locale changes", () => {
    setLocale("en");
    const en = buildSettingsSearchIndex();
    setLocale("zh");
    const zh = buildSettingsSearchIndex();
    expect(zh).not.toBe(en);
  });

  it("single-pass search matches the two-pass results and section ids", () => {
    const entries = buildSettingsSearchIndex(pluginTabs);
    for (const query of ["show line numbers", "editor", "备份", "zzzz-no-such-setting", ""]) {
      const once = searchSettingsOnce(entries, query);
      expect(once.results).toEqual(searchSettingsEntries(entries, query));
      expect(once.sectionIds).toEqual(matchedSectionIds(entries, query));
    }
  });
});
