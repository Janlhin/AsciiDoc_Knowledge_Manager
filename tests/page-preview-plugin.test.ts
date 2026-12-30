// @vitest-environment jsdom
/**
 * Issue #70 — page-preview is a real built-in plugin.
 * The Core-plugins toggle and the Page-preview settings-section toggle must
 * share ONE enabled flag (the plugin registry); hover preview must follow it.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import {
  HOVER_SHOW_DELAY,
  hoverStore,
  pagePreviewEnabled,
  setPagePreviewEnabled,
  setPagePreviewRequireModifier,
} from "@core/hover";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";
import { createHoverController } from "@features/hover/hoverController";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { pagePreviewPlugin } from "../src/plugins/page-preview";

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

// React 19 expects this flag when driving createRoot through act() outside a bundler.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makePluginManager() {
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

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  setPagePreviewEnabled(true);
  setPagePreviewRequireModifier(false);
  hoverStore.set(null);
  vi.stubGlobal("confirm", vi.fn(() => true));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  requestSettingsSection("");
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

async function renderSettings(manager: PluginManager, section: string) {
  requestSettingsSection(section);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: manager,
    workspace: { closeModal: vi.fn() },
    obsidianLoadReport: new Store([]),
    obsidianCss: { state: new Store({}) },
  } as never;
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
  });
}

async function click(testid: string) {
  await act(async () => {
    query(testid).click();
    await Promise.resolve();
  });
}

describe("page-preview plugin wiring (issue #70)", () => {
  it("is registered with the shared settings row and locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === "page-preview")?.pluginId).toBe("page-preview");
    expect(BUILTIN_PLUGINS.some((p) => p.id === "page-preview")).toBe(true);
    expect(getPluginName(pagePreviewPlugin)).not.toBe("settings.pagePreviewHeading");
    expect(getPluginDescription(pagePreviewPlugin)).not.toBe("settings.pagePreviewDesc");
  });

  it("keeps the Core-plugins toggle and Page-preview section toggle in sync", async () => {
    const manager = makePluginManager();
    await manager.register(pagePreviewPlugin, "builtin", { enabled: true });
    await renderSettings(manager, "core-plugins");

    const coreToggle = query("core-plugin-toggle-page-preview");
    expect((coreToggle as HTMLButtonElement).disabled).toBe(false);
    expect(coreToggle.getAttribute("aria-checked")).toBe("true");

    // Core-plugins OFF → section toggle reads OFF
    await click("core-plugin-toggle-page-preview");
    expect(manager.isEnabled("page-preview")).toBe(false);
    expect(pagePreviewEnabled.get()).toBe(false);
    await click("core-plugin-settings-page-preview");
    expect(query("settings-page-preview").getAttribute("aria-checked")).toBe("false");

    // Section ON → Core-plugins toggle reads ON
    await click("settings-page-preview");
    expect(manager.isEnabled("page-preview")).toBe(true);
    expect(pagePreviewEnabled.get()).toBe(true);
    await click("settings-nav-core-plugins");
    expect(query("core-plugin-toggle-page-preview").getAttribute("aria-checked")).toBe("true");
  });

  it("does not raise a hover preview while the plugin is disabled", async () => {
    vi.useFakeTimers();
    const manager = makePluginManager();
    await manager.register(pagePreviewPlugin, "builtin", { enabled: true });
    manager.disable("page-preview");
    expect(pagePreviewEnabled.get()).toBe(false);

    const anchor = document.createElement("a");
    anchor.className = "internal-link";
    anchor.setAttribute("data-target", "Target");
    document.body.appendChild(anchor);
    const app = {
      workspace: { getActiveFile: () => "source.md" },
      metadata: { resolveLink: () => "target.md" },
    } as never;
    const dispose = createHoverController(app);

    anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
    await act(async () => {
      vi.advanceTimersByTime(HOVER_SHOW_DELAY + 50);
    });
    expect(hoverStore.get()).toBeNull();

    manager.enable("page-preview");
    expect(pagePreviewEnabled.get()).toBe(true);
    anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
    await act(async () => {
      vi.advanceTimersByTime(HOVER_SHOW_DELAY + 50);
    });
    expect(hoverStore.get()?.path).toBe("target.md");

    dispose();
    anchor.remove();
  });

  it("resetToDefaults() restores page-preview to defaultEnabled=false (#262)", async () => {
    // simulate a user who explicitly opted in via the settings toggle
    setPagePreviewEnabled(true);
    const manager = makePluginManager();
    await manager.register(pagePreviewPlugin, "builtin", { enabled: true });
    expect(pagePreviewEnabled.get()).toBe(true);
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === "page-preview")?.defaultEnabled).toBe(false);

    const restored = await manager.resetToDefaults();
    expect(restored).toBeGreaterThan(0);
    expect(manager.isEnabled("page-preview")).toBe(false);
    expect(pagePreviewEnabled.get()).toBe(false);

    await manager.enable("page-preview");
    expect(manager.isEnabled("page-preview")).toBe(true);
    await manager.resetToDefaults();
    expect(manager.isEnabled("page-preview")).toBe(false);
  });

  it("no longer writes the hover store directly from the settings section", () => {
    const source = read("../src/features/settings/SettingsModal.tsx");
    expect(source).not.toContain("setPagePreviewEnabled(");
    const section = source.slice(source.indexOf("function PagePreviewSection"));
    expect(section).toContain('app.plugins.disable("page-preview")');
    expect(section).toContain('app.plugins.enable("page-preview", { userAction: true })');
  });
});
