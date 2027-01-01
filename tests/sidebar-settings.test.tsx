// @vitest-environment jsdom
/**
 * Dedicated sidebar settings section: persisted master toggle synced with
 * toggleRightSidebar(), default-panel picker from the shell registry with
 * disabled plugins filtered out, and a consolidated panel list that shares
 * its switches (and handler) with the plugin management page.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { KNOWN_BUILTIN_PANELS, rightPanelPluginIds, selectableRightPanels } from "@app/rightPanelRegistry";
import { EventBus } from "@core/events";
import { setLocale, t } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { WorkspaceBase } from "@core/workspace/WorkspaceBase";
import { LEGACY_WORKSPACE_KEY } from "@core/workspaceKeys";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "@features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { SettingsModal } from "@features/settings/SettingsModal";
import { SIDEBAR_SETTING_TESTIDS } from "@features/settings/settingsIa";
import {
  buildSettingsSearchIndex,
  searchSettingsEntries,
} from "@features/settings/settingsSearch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let workspace: WorkspaceBase;

async function makePluginManager(ws: WorkspaceBase): Promise<PluginManager> {
  const commands = { register: () => () => {}, list: () => [] };
  const app = {
    vault: { remove: vi.fn(async () => {}) },
    commands,
    events: { on: () => () => {} },
    metadata: { revision: new Store(0) },
    workspace: ws,
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  for (const plugin of BUILTIN_PLUGINS) {
    await manager.register(plugin, "builtin");
  }
  return manager;
}

async function renderSettings(section: string | null = "sidebar") {
  clearSettingsSection();
  if (section !== null) requestSettingsSection(section);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: await makePluginManager(workspace),
    vault: { vaultName: "TestVault", getVaultPath: () => null },
    commands: { revision: new Store(0), list: () => [], execute: vi.fn(async () => {}) },
    workspace: {
      closeModal: vi.fn(),
      state: workspace.state,
      propertiesInDocument: new Store("visible"),
      setTheme: vi.fn(),
      setFontSize: vi.fn(),
      setPropertiesInDocument: vi.fn(),
      toggleRightSidebar: () => workspace.toggleRightSidebar(),
      setRightPanel: (id: string) => workspace.setRightPanel(id as never),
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
  setLocale("en");
  vi.stubGlobal("confirm", vi.fn(() => true));
  workspace = new WorkspaceBase(new EventBus());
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

describe("sidebar settings section", () => {
  it("belongs to the appearance & display group and exposes its controls and deep link", async () => {
    expect(t("settings.section.sidebar")).toBe("Sidebar");
    expect(SIDEBAR_SETTING_TESTIDS.length).toBeGreaterThan(0);
    await renderSettings(null);
    expect(query("settings-nav-sidebar")).toBeTruthy();
    await click("settings-nav-sidebar");
    expect(query("settings-section-sidebar")).toBeTruthy();
    for (const testid of SIDEBAR_SETTING_TESTIDS) {
      expect(query(testid)).toBeTruthy();
    }
    await act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    await renderSettings("sidebar");
    expect(query("settings-section-sidebar")).toBeTruthy();
  });

  it("master toggle stays in sync with toggleRightSidebar() and persists across restart", async () => {
    await renderSettings();
    const toggle = query("settings-right-sidebar-toggle");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(workspace.state.get().rightSidebarOpen).toBe(true);

    await click("settings-right-sidebar-toggle");
    expect(workspace.state.get().rightSidebarOpen).toBe(false);
    expect(query("settings-right-sidebar-toggle").getAttribute("aria-checked")).toBe("false");

    const persisted = localStorage.getItem(LEGACY_WORKSPACE_KEY);
    expect(persisted).toContain('"rightSidebarOpen":false');

    // Simulate restart: a fresh workspace restores the persisted layout.
    const restarted = new WorkspaceBase(new EventBus());
    expect(restarted.state.get().rightSidebarOpen).toBe(false);
    restarted.toggleRightSidebar();
    expect(restarted.state.get().rightSidebarOpen).toBe(true);
    expect(localStorage.getItem(LEGACY_WORKSPACE_KEY)).toContain('"rightSidebarOpen":true');
  });

  it("default-panel picker lists every known builtin panel with enabled plugins only", async () => {
    const enabled = (id: string) => id !== "tags";
    const options = selectableRightPanels(enabled);
    expect(options).toEqual(
      expect.arrayContaining([...KNOWN_BUILTIN_PANELS].filter((id) => id !== "tags")),
    );
    expect(options).not.toContain("tags");
    expect(options).toContain("tasks");
    expect(options.at(-1)).toBe("tasks");
    expect(options.length).toBe(KNOWN_BUILTIN_PANELS.size - 1);

    await renderSettings();
    const select = query("settings-default-right-panel") as HTMLSelectElement;
    expect(select.options.length).toBe(KNOWN_BUILTIN_PANELS.size);
    expect([...select.options].map((o) => o.value)).toContain("tasks");
    await act(async () => {
      workspace.setRightPanel("outline");
    });
    expect(select.value).toBe("outline");
  });

  it("consolidated panel list derives from the registry and shares switches with plugin management", async () => {
    await renderSettings();
    const pluginIds = rightPanelPluginIds();
    expect(pluginIds.length).toBe(new Set(pluginIds).size);
    for (const pluginId of pluginIds) {
      expect(CORE_PLUGIN_ROWS.some((r) => r.pluginId === pluginId)).toBe(true);
      expect(query(`sidebar-panel-row-${pluginId}`)).toBeTruthy();
      expect(query(`sidebar-panel-toggle-${pluginId}`)).toBeTruthy();
    }

    // Toggle "outline" off in the sidebar section, then inspect the plugin
    // management page: the exact same PluginManager entry must be off.
    await click("sidebar-panel-toggle-outline");
    await click("settings-nav-plugins");
    expect(query("settings-section-plugins")).toBeTruthy();
    const pluginToggle = query("core-plugin-toggle-outline");
    expect(pluginToggle.getAttribute("aria-checked")).toBe("false");

    // Toggle back on in plugin management and confirm the sidebar reflects it.
    await click("core-plugin-toggle-outline");
    await click("settings-nav-sidebar");
    expect(query("sidebar-panel-toggle-outline").getAttribute("aria-checked")).toBe("true");
  });

  it("global search hits sidebar in both languages and jumps to the new section", async () => {
    const entries = buildSettingsSearchIndex();
    for (const queryText of ["sidebar", "侧边栏", "右侧栏", "Sidebar"]) {
      expect(searchSettingsEntries(entries, queryText).some((e) => e.sectionId === "sidebar")).toBe(true);
    }
    await renderSettings(null);
    const input = query("settings-search") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "侧边栏");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(query("settings-nav-sidebar")).toBeTruthy();
    const buttons = [...(host?.querySelectorAll<HTMLElement>('[data-testid^="settings-search-result-"]') ?? [])];
    expect(buttons.length).toBeGreaterThan(0);
    await act(async () => {
      buttons[0].click();
    });
    expect(query("settings-section-sidebar")).toBeTruthy();
  });
});
