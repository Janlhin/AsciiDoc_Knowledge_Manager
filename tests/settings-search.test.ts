/**
 * Issue #275 — declarative global settings search index.
 * Verifies coverage of fixed sections, individual setting rows, core-plugin
 * rows and dynamic `plugin:<id>` tabs, plus cross-locale / tokenized matching.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { setLocale, t } from "@core/i18n";
import {
  buildSettingsSearchIndex,
  matchedSectionIds,
  matchesSettingsEntry,
  NAV_GROUPS,
  normalizeSearchText,
  searchSettingsEntries,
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

    const dir = fileURLToPath(new URL("../src/features/settings", import.meta.url));
    const source = readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.isFile() && e.name.endsWith(".tsx")) return [readFileSync(join(dir, e.name), "utf8")];
      if (e.isDirectory() && e.name === "settingsSections") {
        const sub = join(dir, e.name);
        return readdirSync(sub).filter((f) => f.endsWith(".tsx")).map((f) => readFileSync(join(sub, f), "utf8"));
      }
      return [];
    }).join("\n");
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
