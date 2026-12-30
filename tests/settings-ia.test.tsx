// @vitest-environment jsdom
/**
 * Issue #261 — Settings IA rebuilt by user task (scheme B).
 *
 * Pins seven single-purpose nav groups, unique ownership of every legacy
 * section id, consolidation of the five display controls, `core-plugins`
 * deep-link aliasing, and zero duplicate `settings-nav-<id>` testids.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { t } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";
import {
  CORE_PLUGIN_LIST_TESTID,
  DISPLAY_SETTING_TESTIDS,
  NAV_GROUPS,
  SECTION_ALIASES,
  SECTION_GROUP,
  SECTION_IDS,
  resolveSettingsSection,
} from "@features/settings/settingsIa";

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
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function makePluginManager(): PluginManager {
  const app = {
    vault: { remove: vi.fn(async () => {}) },
    commands: { register: () => () => {} },
    events: { on: () => () => {} },
    metadata: {},
    workspace: {},
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  return manager;
}

async function renderSettings(section: string | null = null) {
  clearSettingsSection();
  if (section !== null) requestSettingsSection(section);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: makePluginManager(),
    vault: { vaultName: "TestVault", getVaultPath: () => null },
    commands: { revision: new Store(0), list: () => [], execute: vi.fn(async () => {}) },
    workspace: {
      closeModal: vi.fn(),
      state: new Store({ theme: "system", fontSize: 16 }),
      propertiesInDocument: new Store("visible"),
      setTheme: vi.fn(),
      setFontSize: vi.fn(),
      setPropertiesInDocument: vi.fn(),
    },
    obsidianLoadReport: new Store([]),
    obsidianCss: {
      state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }),
    },
  } as never;
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
  });
}

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

async function click(testid: string) {
  await act(async () => {
    query(testid).click();
    await Promise.resolve();
  });
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("confirm", vi.fn(() => true));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("settings IA — seven single-purpose groups (issue #261)", () => {
  it("defines seven top-level groups whose titles are localized in both languages", () => {
    expect(NAV_GROUPS).toHaveLength(7);
    expect(new Set(NAV_GROUPS.map((g) => g.testid)).size).toBe(7);
    for (const group of NAV_GROUPS) {
      expect(t(group.titleKey)).not.toBe(group.titleKey);
      expect(group.items.length).toBeGreaterThan(0);
    }
  });

  it("gives every legacy section id exactly one group (no cross-layer duplicates)", () => {
    const ids = NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id));
    expect(ids).toHaveLength(SECTION_IDS.length);
    expect(new Set(ids).size).toBe(SECTION_IDS.length);
    expect(new Set(ids)).toEqual(new Set(SECTION_IDS));
    for (const id of SECTION_IDS) {
      expect(SECTION_GROUP[id]).toBeTruthy();
      expect(NAV_GROUPS.filter((g) => g.items.some((i) => i.id === id))).toHaveLength(1);
    }
  });

  it("keeps the outdated three-group comment out of SettingsModal", () => {
    const source = read("../src/features/settings/SettingsModal.tsx");
    expect(source).not.toContain("three-group left-nav IA");
  });

  it("renders all 19 legacy settings-nav-<id> testids uniquely", async () => {
    await renderSettings();
    const navIds = [...(host?.querySelectorAll('[data-testid^="settings-nav-"]') ?? [])]
      .map((el) => el.getAttribute("data-testid"))
      .filter((v): v is string => v !== null);
    const expected = SECTION_IDS.map((id) => `settings-nav-${id}`);
    expect(new Set(navIds).size).toBe(navIds.length);
    expect([...navIds].sort()).toEqual([...expected].sort());
  });
});

describe("settings IA — display settings consolidation", () => {
  it("resolves all five display controls in the Appearance & display section", async () => {
    await renderSettings("appearance");
    expect(query("settings-section-appearance")).toBeTruthy();
    expect(query("settings-subheader-display")).toBeTruthy();
    for (const testid of DISPLAY_SETTING_TESTIDS) {
      const control = query(testid);
      expect(control.closest('[data-testid="settings-section-appearance"]')).not.toBeNull();
    }
  });

  it("does not leave display controls in Editor or Files & links", async () => {
    for (const section of ["editor", "files-and-links"]) {
      await act(() => root?.unmount());
      root = null;
      host?.remove();
      host = null;
      await renderSettings(section);
      expect(query(`settings-section-${section}`)).toBeTruthy();
      for (const testid of DISPLAY_SETTING_TESTIDS) {
        expect(host?.querySelector(`[data-testid="${testid}"]`)).toBeNull();
      }
    }
  });
});

describe("settings IA — deep-link aliases and core plugin dedup", () => {
  it("maps legacy core-plugins deep link to the single plugin management page", async () => {
    expect(resolveSettingsSection("core-plugins")).toBe("plugins");
    expect(SECTION_ALIASES["core-plugins"]).toBe("plugins");
    await renderSettings("core-plugins");
    expect(query("settings-section-plugins")).toBeTruthy();
    expect(query(CORE_PLUGIN_LIST_TESTID)).toBeTruthy();
    expect(host?.querySelectorAll(`[data-testid="${CORE_PLUGIN_LIST_TESTID}"]`)).toHaveLength(1);
    expect(query("core-plugin-toggle-page-preview")).toBeTruthy();
  });

  it("keeps every legacy section id reachable through requestSettingsSection", async () => {
    const expectedContent = new Map<string, string>([
      ["core-plugins", "settings-core-plugin-list"],
      ["appearance", "settings-inline-title-toggle"],
    ]);
    for (const id of SECTION_IDS) {
      await act(() => root?.unmount());
      root = null;
      host?.remove();
      host = null;
      await renderSettings(id);
      const canonical = resolveSettingsSection(id);
      expect(query(`settings-section-${canonical}`)).toBeTruthy();
      const extra = expectedContent.get(id);
      if (extra !== undefined) expect(query(extra)).toBeTruthy();
    }
  });

  it("has a single hidden compatibility alias button and no CorePluginsSection", async () => {
    const source = read("../src/features/settings/SettingsModal.tsx");
    expect(source).not.toContain("function CorePluginsSection");
    expect(source.match(/data-testid="settings-core-plugin-list"/g)).toHaveLength(1);
    await renderSettings();
    expect(query("settings-nav-core-plugins").hasAttribute("hidden")).toBe(true);
    await click("settings-nav-core-plugins");
    expect(query("settings-section-plugins")).toBeTruthy();
    expect(query(CORE_PLUGIN_LIST_TESTID)).toBeTruthy();
  });
});
