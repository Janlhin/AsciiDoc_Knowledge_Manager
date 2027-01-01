// @vitest-environment jsdom
/**
 * Issue #474 — workspace templates (preset layouts + startup template).
 *
 * Acceptance:
 *  - three presets (writing / compare / review) are opaque layouts isomorphic to
 *    the entries stored in `.obsidian/workspaces.json` (same shape as
 *    `captureLayout()`, survives `sanitizeState` / `applyLayout`);
 *  - the Workspaces modal can create a named workspace from each preset;
 *  - `adkm.workspace.startupTemplate` (default "" = restore last layout) plus the
 *    "first open only / explicit every-launch" gate: applying a startup template
 *    must never overwrite the user's saved last layout.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext, type GeodeApp } from "@app/AppContext";
import { EventBus } from "@core/events";
import { setLocale, t } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { setStartupMode } from "@core/startup";
import { Store } from "@core/store";
import type { WorkspaceState } from "@core/types";
import type { Vault } from "@core/vault";
import { Workspace, flattenLeaves } from "@core/workspace";
import { sanitizeState } from "@core/workspace/persistence";
import {
  WORKSPACE_PRESETS,
  WORKSPACE_PRESET_IDS,
  buildWorkspacePreset,
  isWorkspacePresetId,
  type WorkspacePresetLayout,
} from "@core/workspacePresets";
import {
  STARTUP_TEMPLATE_MODE_STORAGE_KEY,
  STARTUP_TEMPLATE_STORAGE_KEY,
  normalizeStartupTemplate,
  normalizeStartupTemplateMode,
  setStartupTemplate,
  setStartupTemplateMode,
  startupTemplate,
  startupTemplateMode,
} from "@core/workspaceStartup";
import { workspaceStateKey } from "@core/workspaceKeys";
import {
  WORKSPACES_CONFIG,
  listWorkspaceNames,
  uniqueWorkspaceName,
  workspacesStore,
} from "@core/workspaces";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SETTING_ROW_INDEX, buildSettingsSearchIndex, searchSettingsEntries } from "@features/settings/settingsSearch";
import { SettingsModal } from "@features/settings/SettingsModal";
import { WorkspacesModal } from "@features/workspaces/WorkspacesModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function resetSettings(): void {
  setStartupTemplate("");
  setStartupTemplateMode("first");
  setStartupMode("restore");
  setLocale("en");
}

beforeEach(() => {
  localStorage.clear();
  resetSettings();
  workspacesStore.set({});
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  workspacesStore.set({});
  resetSettings();
  localStorage.clear();
});

/* ------------------------------------------------------------------ presets */

describe("workspace presets (#474)", () => {
  it("declares the three presets (writing / compare / review) with localized labels", () => {
    expect(WORKSPACE_PRESETS.map((p) => p.id)).toEqual(["writing", "compare", "review"]);
    expect(WORKSPACE_PRESET_IDS).toEqual(["writing", "compare", "review"]);
    for (const preset of WORKSPACE_PRESETS) {
      expect(t(preset.nameKey)).not.toBe(preset.nameKey);
      expect(t(preset.descKey)).not.toBe(preset.descKey);
    }
    expect(t("workspaces.preset.writing")).toBe("Writing");
    expect(t("workspaces.preset.compare")).toBe("Compare");
    expect(t("workspaces.preset.review")).toBe("Review");
  });

  it("validates preset ids tolerantly", () => {
    expect(isWorkspacePresetId("writing")).toBe(true);
    expect(isWorkspacePresetId("compare")).toBe(true);
    expect(isWorkspacePresetId("review")).toBe(true);
    for (const raw of ["", "Writing", "unknown", null, undefined, 42, {}, []]) {
      expect(isWorkspacePresetId(raw), JSON.stringify(raw)).toBe(false);
    }
  });

  it("builds opaque layouts isomorphic to captured workspaces.json entries", () => {
    const captured = new Workspace(new EventBus()).captureLayout() as Record<string, unknown>;
    const capturedKeys = Object.keys(captured).sort();
    expect(capturedKeys).not.toContain("theme");
    expect(capturedKeys).not.toContain("fontSize");

    for (const id of WORKSPACE_PRESET_IDS) {
      const layout = buildWorkspacePreset(id);
      const record = layout as unknown as Record<string, unknown>;
      // same top-level keys as captureLayout() — including modal:null, no appearance
      expect(Object.keys(record).sort()).toEqual(capturedKeys);
      expect(record.modal).toBeNull();
      // plain JSON: survives a serialize/parse round trip unchanged
      expect(JSON.parse(JSON.stringify(layout))).toEqual(record);
      // survives the same sanitizer applyLayout()/restore() run on vault layouts
      const sanitized = sanitizeState(layout);
      expect(flattenLeaves(sanitized.root)).toHaveLength(flattenLeaves(layout.root).length);
    }
  });

  it("returns a fresh copy on every build", () => {
    const a = buildWorkspacePreset("review");
    const b = buildWorkspacePreset("review");
    expect(a).not.toBe(b);
    expect(a).toEqual(b);
    (a as unknown as Record<string, unknown>).leftPanel = "mutated";
    expect(buildWorkspacePreset("review").leftPanel).not.toBe("mutated");
  });

  it("writing preset: outline on the left, right sidebar closed", () => {
    const layout = buildWorkspacePreset("writing");
    expect(layout.rightSidebarOpen).toBe(false);
    expect(layout.leftSidebarOpen).toBe(false);
    expect(layout.root.kind).toBe("split");
    if (layout.root.kind !== "split") return;
    expect(layout.root.direction).toBe("row");
    expect(layout.root.children).toHaveLength(2);
    const [left, right] = layout.root.children;
    expect(left.kind).toBe("leaf");
    expect(right.kind).toBe("leaf");
    if (left.kind !== "leaf" || right.kind !== "leaf") return;
    expect(left.tabs.map((tab) => tab.viewType)).toEqual(["outline"]);
    expect(left.tabs[0].filePath).toBeNull();
    expect(right.tabs.map((tab) => tab.viewType)).toEqual(["markdown"]);
    expect(layout.activePaneId).toBe(right.id);
  });

  it("compare preset: two side-by-side editor panes", () => {
    const layout = buildWorkspacePreset("compare");
    expect(layout.root.kind).toBe("split");
    if (layout.root.kind !== "split") return;
    expect(layout.root.direction).toBe("row");
    expect(layout.root.sizes).toEqual([0.5, 0.5]);
    expect(layout.root.children).toHaveLength(2);
    for (const child of layout.root.children) {
      expect(child.kind).toBe("leaf");
      if (child.kind !== "leaf") return;
      expect(child.tabs).toHaveLength(1);
      expect(child.tabs[0].viewType).toBe("markdown");
      expect(child.tabs[0].filePath).toBeNull();
    }
  });

  it("review preset: single pane with the right backlinks sidebar", () => {
    const layout = buildWorkspacePreset("review");
    expect(layout.root.kind).toBe("leaf");
    expect(layout.leftSidebarOpen).toBe(false);
    expect(layout.rightSidebarOpen).toBe(true);
    expect(layout.rightPanel).toBe("backlinks");
  });

  it("applies through Workspace.applyLayout without losing the intended layout", () => {
    const ws = new Workspace(new EventBus());
    ws.applyLayout(buildWorkspacePreset("writing"), () => false);
    let state = ws.state.get();
    expect(state.rightSidebarOpen).toBe(false);
    expect(state.leftSidebarOpen).toBe(false);
    let leaves = flattenLeaves(state.root);
    expect(leaves).toHaveLength(2);
    expect(leaves[0].tabs.map((tab) => tab.viewType)).toEqual(["outline"]);
    expect(state.activePaneId).toBe(leaves[1].id);

    const ws2 = new Workspace(new EventBus());
    ws2.applyLayout(buildWorkspacePreset("compare"), () => false);
    state = ws2.state.get();
    leaves = flattenLeaves(state.root);
    expect(leaves).toHaveLength(2);
    expect(state.root.kind).toBe("split");

    const ws3 = new Workspace(new EventBus());
    ws3.applyLayout(buildWorkspacePreset("review"), () => false);
    state = ws3.state.get();
    leaves = flattenLeaves(state.root);
    expect(leaves).toHaveLength(1);
    expect(state.leftSidebarOpen).toBe(false);
    expect(state.rightSidebarOpen).toBe(true);
    expect(state.rightPanel).toBe("backlinks");
  });

  it("keeps appearance global when applying a preset layout", () => {
    const ws = new Workspace(new EventBus());
    ws.state.update((s) => ({ ...s, theme: "dark", fontSize: 19 }));
    ws.applyLayout(buildWorkspacePreset("review"), () => false);
    expect(ws.state.get().theme).toBe("dark");
    expect(ws.state.get().fontSize).toBe(19);
  });
});

/* ------------------------------------------------------------ unique names */

describe("uniqueWorkspaceName (#474)", () => {
  it("keeps the base name when free and suffixes collisions", () => {
    expect(uniqueWorkspaceName("写作", [])).toBe("写作");
    expect(uniqueWorkspaceName("写作", ["other"])).toBe("写作");
    expect(uniqueWorkspaceName("写作", ["写作"])).toBe("写作 2");
    expect(uniqueWorkspaceName("写作", ["写作", "写作 2"])).toBe("写作 3");
    expect(uniqueWorkspaceName("写作", ["写作 2"])).toBe("写作");
  });
});

/* ------------------------------------------------------ modal: new from preset */

function makeFakeVault(): Vault & { config: Map<string, string> } {
  const config = new Map<string, string>();
  const adapter = {
    readConfig: async (k: string) => config.get(k) ?? null,
    writeConfig: async (k: string, v: string) => {
      config.set(k, v);
    },
  };
  return { isOpen: true, adapter, config } as unknown as Vault & { config: Map<string, string> };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("WorkspacesModal — new from preset (#474)", () => {
  it("offers the three presets and saves each as a named workspaces.json entry", async () => {
    const vault = makeFakeVault();
    const app = {
      vault,
      workspace: {
        captureLayout: () => ({}),
        closeModal: vi.fn(),
        applyLayout: vi.fn(),
      },
    } as unknown as GeodeApp;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(WorkspacesModal)));
    });

    const buttons = [...host.querySelectorAll<HTMLButtonElement>('[data-testid^="workspaces-preset-"]')];
    expect(buttons.map((b) => b.dataset.testid)).toEqual([
      "workspaces-preset-writing",
      "workspaces-preset-compare",
      "workspaces-preset-review",
    ]);
    expect(buttons.map((b) => b.textContent)).toEqual([
      t("workspaces.preset.writing"),
      t("workspaces.preset.compare"),
      t("workspaces.preset.review"),
    ]);

    const writingBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspaces-preset-writing"]');
    expect(writingBtn).not.toBeNull();
    await act(async () => {
      writingBtn!.click();
      await flush();
    });

    const writingName = t("workspaces.preset.writing");
    expect(listWorkspaceNames()).toEqual([writingName]);
    const onDisk = JSON.parse(vault.config.get(WORKSPACES_CONFIG) ?? "{}") as {
      workspaces?: Record<string, unknown>;
    };
    // opaque layout stored verbatim, isomorphic to a captured layout
    expect(onDisk.workspaces?.[writingName]).toEqual(buildWorkspacePreset("writing"));
    expect(host.querySelectorAll('[data-testid="workspaces-item"]')).toHaveLength(1);

    // clicking the same preset again creates a uniquely named copy instead of clobbering
    await act(async () => {
      writingBtn!.click();
      await flush();
    });
    expect(listWorkspaceNames()).toEqual([writingName, `${writingName} 2`]);
    const afterSecond = JSON.parse(vault.config.get(WORKSPACES_CONFIG) ?? "{}") as {
      workspaces?: Record<string, unknown>;
    };
    expect(afterSecond.workspaces?.[`${writingName} 2`]).toEqual(buildWorkspacePreset("writing"));
    expect(app.workspace.applyLayout).not.toHaveBeenCalled();
  });

  it("uses the localized preset name for the created workspace", async () => {
    setLocale("zh");
    workspacesStore.set({});
    const vault = makeFakeVault();
    const app = {
      vault,
      workspace: { captureLayout: () => ({}), closeModal: vi.fn(), applyLayout: vi.fn() },
    } as unknown as GeodeApp;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(WorkspacesModal)));
    });
    const reviewBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspaces-preset-review"]');
    await act(async () => {
      reviewBtn!.click();
      await flush();
    });
    expect(listWorkspaceNames()).toEqual(["复习"]);
    const onDisk = JSON.parse(vault.config.get(WORKSPACES_CONFIG) ?? "{}") as {
      workspaces?: Record<string, unknown>;
    };
    expect(onDisk.workspaces?.["复习"]).toEqual(buildWorkspacePreset("review"));
  });
});

/* --------------------------------------------------------- startup template */

describe("startup template setting (#474)", () => {
  it("uses the adkm.workspace.startupTemplate key with an empty (restore last layout) default", () => {
    expect(STARTUP_TEMPLATE_STORAGE_KEY).toBe("adkm.workspace.startupTemplate");
    expect(STARTUP_TEMPLATE_MODE_STORAGE_KEY).toBe("adkm.workspace.startupTemplateMode");
    localStorage.removeItem(STARTUP_TEMPLATE_STORAGE_KEY);
    expect(normalizeStartupTemplate(localStorage.getItem(STARTUP_TEMPLATE_STORAGE_KEY))).toBe("");
    expect(normalizeStartupTemplate(null)).toBe("");
    expect(normalizeStartupTemplate("writing")).toBe("writing");
    expect(normalizeStartupTemplate("compare")).toBe("compare");
    expect(normalizeStartupTemplate("review")).toBe("review");
    for (const raw of ["Writing", "bogus", 7, {}, []]) {
      expect(normalizeStartupTemplate(raw), JSON.stringify(raw)).toBe("");
    }
    expect(normalizeStartupTemplateMode(null)).toBe("first");
    expect(normalizeStartupTemplateMode("first")).toBe("first");
    expect(normalizeStartupTemplateMode("always")).toBe("always");
    for (const raw of ["ALWAYS", "every", 1, {}, []]) {
      expect(normalizeStartupTemplateMode(raw), JSON.stringify(raw)).toBe("first");
    }
  });

  it("persists the template and its apply mode", () => {
    expect(startupTemplate.get()).toBe("");
    expect(startupTemplateMode.get()).toBe("first");
    setStartupTemplate("compare");
    expect(localStorage.getItem(STARTUP_TEMPLATE_STORAGE_KEY)).toBe("compare");
    expect(startupTemplate.get()).toBe("compare");
    setStartupTemplateMode("always");
    expect(localStorage.getItem(STARTUP_TEMPLATE_MODE_STORAGE_KEY)).toBe("always");
    expect(startupTemplateMode.get()).toBe("always");
    setStartupTemplate("");
    expect(localStorage.getItem(STARTUP_TEMPLATE_STORAGE_KEY)).toBe("");
    expect(startupTemplate.get()).toBe("");
  });

  it("registers both startup-template rows in the settings search index", () => {
    const ids = SETTING_ROW_INDEX.map((row) => row.id);
    expect(ids).toContain("startup-workspace-template");
    expect(ids).toContain("startup-workspace-template-mode");
    const entries = buildSettingsSearchIndex();
    expect(
      entries.some((e) => e.targetTestId === "settings-startup-template" && e.sectionId === "startup"),
    ).toBe(true);
    expect(
      entries.some((e) => e.targetTestId === "settings-startup-template-mode" && e.sectionId === "startup"),
    ).toBe(true);
    expect(
      searchSettingsEntries(entries, "工作区模板").some((e) => e.targetTestId === "settings-startup-template"),
    ).toBe(true);
    expect(
      searchSettingsEntries(entries, "startup template").some((e) => e.targetTestId === "settings-startup-template"),
    ).toBe(true);
  });

  it("renders both controls in Settings → Startup and persists changes", async () => {
    const pluginApp = {
      vault: { remove: vi.fn(async () => {}) },
      commands: { register: () => () => {} },
      events: { on: () => () => {} },
      metadata: {},
      workspace: {},
      documents: {},
    } as unknown as Omit<AppHandle, "ui">;
    const plugins = new PluginManager(pluginApp);
    plugins.setBuiltinDefaults(builtinDefaultEnabledMap());
    const app = {
      plugins,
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
    requestSettingsSection("startup");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
    });

    const select = host.querySelector<HTMLSelectElement>('[data-testid="settings-startup-template"]');
    expect(select).not.toBeNull();
    expect([...select!.options].map((o) => o.value)).toEqual(["", ...WORKSPACE_PRESET_IDS]);
    expect(select!.value).toBe("");
    await act(async () => {
      select!.value = "compare";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(localStorage.getItem(STARTUP_TEMPLATE_STORAGE_KEY)).toBe("compare");
    expect(startupTemplate.get()).toBe("compare");

    const modeSelect = host.querySelector<HTMLSelectElement>('[data-testid="settings-startup-template-mode"]');
    expect(modeSelect).not.toBeNull();
    expect([...modeSelect!.options].map((o) => o.value)).toEqual(["first", "always"]);
    expect(modeSelect!.value).toBe("first");
    await act(async () => {
      modeSelect!.value = "always";
      modeSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(localStorage.getItem(STARTUP_TEMPLATE_MODE_STORAGE_KEY)).toBe("always");
    expect(startupTemplateMode.get()).toBe("always");
  });
});

/* ----------------------------------------------------- startup application */

function userLayout(): Record<string, unknown> {
  const state: Omit<WorkspaceState, "theme" | "fontSize"> & { theme: string; fontSize: number } = {
    root: {
      kind: "leaf",
      id: "user-pane",
      tabs: [
        {
          id: "user-tab",
          viewType: "markdown",
          filePath: "notes/a.md",
          mode: "source",
          title: "a",
        },
      ],
      activeTabId: "user-tab",
    },
    activePaneId: "user-pane",
    leftPanel: "search",
    rightPanel: "outline",
    leftSidebarOpen: true,
    rightSidebarOpen: true,
    leftWidth: 300,
    rightWidth: 320,
    modal: null,
    theme: "dark",
    fontSize: 18,
  };
  return JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
}

describe("startup template application (#474)", () => {
  it("restores the last layout when the startup template is empty (default)", () => {
    const key = workspaceStateKey("C:/VaultRestore");
    const raw = JSON.stringify(userLayout());
    localStorage.setItem(key, raw);
    setStartupTemplate("");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: "C:/VaultRestore" });
    const state = ws.state.get();
    expect(state.leftPanel).toBe("search");
    expect(state.rightPanel).toBe("outline");
    expect(flattenLeaves(state.root)).toHaveLength(1);
    expect(state.theme).toBe("dark");
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it("first-open mode seeds a vault that has no saved layout yet", () => {
    setStartupTemplate("review");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: "C:/VaultFresh" });
    const state = ws.state.get();
    expect(state.leftSidebarOpen).toBe(false);
    expect(state.rightSidebarOpen).toBe(true);
    expect(state.rightPanel).toBe("backlinks");
    expect(flattenLeaves(state.root)).toHaveLength(1);
    // the seed becomes the vault's initial snapshot, so later boots restore it
    const stored = JSON.parse(localStorage.getItem(workspaceStateKey("C:/VaultFresh")) ?? "null") as Record<
      string,
      unknown
    > | null;
    expect(stored?.rightPanel).toBe("backlinks");
    expect(stored?.leftSidebarOpen).toBe(false);
  });

  it("also seeds a no-path (memory) workspace on the legacy key", () => {
    setStartupTemplate("compare");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: null });
    expect(flattenLeaves(ws.state.get().root)).toHaveLength(2);
    expect(ws.state.get().root.kind).toBe("split");
  });

  it("first-open mode never overwrites an existing saved layout", () => {
    const key = workspaceStateKey("C:/VaultExisting");
    const raw = JSON.stringify(userLayout());
    localStorage.setItem(key, raw);
    setStartupTemplate("compare");
    expect(startupTemplateMode.get()).toBe("first");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: "C:/VaultExisting" });
    const state = ws.state.get();
    expect(state.leftPanel).toBe("search");
    expect(state.rightPanel).toBe("outline");
    expect(flattenLeaves(state.root)).toHaveLength(1);
    expect(state.theme).toBe("dark");
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it("always mode applies the template on every open WITHOUT overwriting the saved last layout", () => {
    const key = workspaceStateKey("C:/VaultAlways");
    const raw = JSON.stringify(userLayout());
    localStorage.setItem(key, raw);
    setStartupTemplate("compare");
    setStartupTemplateMode("always");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: "C:/VaultAlways" });
    const state = ws.state.get();
    expect(flattenLeaves(state.root)).toHaveLength(2);
    expect(state.root.kind).toBe("split");
    expect(state.leftSidebarOpen).toBe(false);
    expect(state.rightSidebarOpen).toBe(false);
    // appearance stays global (current values, never from the template)
    expect(state.theme).toBe("dark");
    expect(state.fontSize).toBe(18);
    // applyLayout's persist() was suppressed: the saved last layout is intact
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it("fresh-window startup still applies an explicitly enabled template without touching the snapshot", () => {
    const key = workspaceStateKey("C:/VaultFreshBoot");
    const raw = JSON.stringify(userLayout());
    localStorage.setItem(key, raw);
    setStartupMode("fresh");
    setStartupTemplate("review");
    setStartupTemplateMode("always");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: "C:/VaultFreshBoot" });
    const state = ws.state.get();
    expect(state.rightSidebarOpen).toBe(true);
    expect(state.rightPanel).toBe("backlinks");
    expect(state.leftSidebarOpen).toBe(false);
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it("a first-open template applies on a later vault switch when that vault has no saved layout", () => {
    setStartupTemplate("writing");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: "C:/VaultA" });
    events.emit("vault:changed", { reason: "load", path: "C:/VaultB" });
    const state = ws.state.get();
    expect(state.rightSidebarOpen).toBe(false);
    const leaves = flattenLeaves(state.root);
    expect(leaves).toHaveLength(2);
    expect(leaves[0].tabs.map((tab) => tab.viewType)).toEqual(["outline"]);
    expect(localStorage.getItem(workspaceStateKey("C:/VaultB"))).not.toBeNull();
  });

  it("applyLayout still persists by default (existing behaviour unchanged)", () => {
    const ws = new Workspace(new EventBus());
    ws.applyLayout(buildWorkspacePreset("review"), () => false);
    const persisted = JSON.parse(localStorage.getItem(workspaceStateKey(null)) ?? "null") as Record<
      string,
      unknown
    > | null;
    expect(persisted?.rightPanel).toBe("backlinks");
    expect(persisted?.leftSidebarOpen).toBe(false);
  });

  it("keeps the preset layout type assignable from captureLayout-shaped data", () => {
    const layout: WorkspacePresetLayout = buildWorkspacePreset("compare");
    expect(layout.activePaneId).toBe("preset-compare-left");
  });
});
