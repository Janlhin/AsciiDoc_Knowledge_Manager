// @vitest-environment jsdom
/**
 * Bundle / profile layering: single-source defaults, global templates with
 * per-vault overrides, display-only requirements, and non-operable placeholders.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { t } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { Store } from "@core/store";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { CORE_PLUGIN_ROWS, builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import {
  BUNDLE_IDS,
  DEFAULT_PROFILE,
  PLUGIN_BUNDLES,
  createSerializedProfileApplier,
  PROFILE_STORAGE_KEY,
  clearVaultProfile,
  getBundle,
  readProfileStore,
  resolveBuiltinStates,
  resolveProfile,
  setGlobalProfile,
  setVaultOverride,
  setVaultProfile,
} from "@features/settings/pluginProfiles";
import { SettingsModal } from "@features/settings/SettingsModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENABLED_KEY = "geode.plugins.enabled.v1";
const VAULT_A = "/vaults/alpha";
const VAULT_B = "/vaults/beta";
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function makeManager(): PluginManager {
  const app = {
    vault: { remove: vi.fn(async () => {}) },
    commands: { register: () => () => {} },
    events: { on: () => () => {} },
    metadata: {},
    workspace: {},
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  return new PluginManager(app);
}

function makePlugin(id: string) {
  return { id, name: id, onload: vi.fn() };
}

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

async function renderSettings(vaultRoot: string | null, manager: PluginManager) {
  clearSettingsSection();
  requestSettingsSection("plugins");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: manager,
    vault: { vaultName: "TestVault", getVaultPath: () => vaultRoot },
    commands: { revision: new Store(0), list: () => [], execute: vi.fn(async () => {}) },
    workspace: {
      closeModal: vi.fn(),
      state: new Store({ theme: "system", fontSize: 16 }),
      propertiesInDocument: new Store("visible"),
      setTheme: vi.fn(),
      setFontSize: vi.fn(),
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

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  localStorage.clear();
});

describe("bundle catalog derived from the settings rows", () => {
  it("matches CORE_PLUGIN_ROWS defaults exactly on a fresh profile", () => {
    expect(CORE_PLUGIN_ROWS).toHaveLength(35);
    expect(CORE_PLUGIN_ROWS.filter((row) => row.defaultEnabled)).toHaveLength(26);
    expect(BUNDLE_IDS).toEqual(["default", "power-user", "obsidian-compat"]);
    expect(resolveBuiltinStates(VAULT_A)).toEqual(builtinDefaultEnabledMap());
    expect(resolveProfile(VAULT_A).bundles).toEqual(DEFAULT_PROFILE.bundles);
    expect(resolveProfile(VAULT_A).overrides).toEqual({});
    expect(localStorage.getItem(PROFILE_STORAGE_KEY)).toBeNull();
  });

  it("partitions rows into 26 / 6 / 3 with no overlap or omission", () => {
    expect(PLUGIN_BUNDLES.map((b) => b.members.length)).toEqual([26, 6, 3]);
    const ids = PLUGIN_BUNDLES.flatMap((b) => b.members.map((m) => m.id));
    expect(new Set(ids).size).toBe(35);
    expect(ids.sort()).toEqual(CORE_PLUGIN_ROWS.map((r) => r.id).sort());
    expect(getBundle("power-user")?.members.map((m) => m.id)).toEqual([
      "workspaces",
      "slides",
      "unique-notes",
      "word-count",
      "page-preview",
      "review",
    ]);
    expect(getBundle("obsidian-compat")?.members.map((m) => m.id)).toEqual([
      "canvas",
      "publish",
      "audio-recorder",
    ]);
  });

  it("keeps requires as a display-only declaration with no automatic enablement", () => {
    const powerUser = getBundle("power-user");
    expect(powerUser?.requires).toContain("default");
    expect(powerUser?.requires.length).toBeGreaterThan(0);
    setGlobalProfile({ bundles: ["power-user"], overrides: {} });
    const resolved = resolveProfile(VAULT_A);
    expect(resolved.requires).toContain("default");
    // Declaring `default` in requires does not enable any default-bundle row.
    expect(resolved.defaults["note-composer"]).toBeUndefined();
    const states = resolveBuiltinStates(VAULT_A);
    expect(states["workspaces"]).toBe(false);
    expect(states["note-composer"]).toBe(false); // requires never enables default-bundle rows
    expect(states["canvas"]).toBe(false); // placeholder row stays off, never enabled by requires
  });

  it("keeps unimplemented placeholders non-operable and off by default", async () => {
    const manager = makeManager();
    await manager.applyBuiltinProfile(resolveBuiltinStates(VAULT_A));
    for (const id of ["canvas", "publish", "audio-recorder"]) {
      const row = CORE_PLUGIN_ROWS.find((r) => r.id === id);
      expect(row?.pluginId).toBeUndefined();
      expect(row?.defaultEnabled).toBe(false);
      expect(row?.noteKey).toBe("settings.corePlugin.notImplemented");
      expect(getBundle("obsidian-compat")?.members.find((m) => m.id === id)?.role).toBe("optional");
      expect(resolveBuiltinStates(VAULT_A)[id]).toBe(false);
      expect(manager.list().some((entry) => entry.plugin.id === id)).toBe(false);
    }
  });
});

describe("global template + per-vault override resolution", () => {
  it("isolates vault overrides from the global template and other vaults", () => {
    setGlobalProfile({ bundles: ["default", "power-user"], overrides: {} });
    setVaultProfile(VAULT_A, { bundles: ["default"], overrides: { graph: false } });

    const store = readProfileStore();
    expect(store.global).toEqual({ bundles: ["default", "power-user"], overrides: {} });
    expect(store.vaults[VAULT_A]).toEqual({ bundles: ["default"], overrides: { graph: false } });
    expect(store.vaults[VAULT_B]).toBeUndefined();
    // Persisted under a vault-root-grouped key, not inside the vault directory.
    expect(JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) ?? "{}").vaults[VAULT_A]).toBeDefined();
    expect(localStorage.getItem("geode.pluginProfiles.v1/.obsidian/adkm/profile.json")).toBeNull();

    expect(resolveProfile(VAULT_A).bundles).toEqual(["default"]);
    expect(resolveProfile(VAULT_A).defaults["graph"]).toBe(false);
    expect(resolveProfile(VAULT_A).defaults["workspaces"]).toBeUndefined();
    expect(resolveProfile(VAULT_B).bundles).toEqual(["default", "power-user"]);
    expect(resolveProfile(VAULT_B).defaults["workspaces"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_B)["graph"]).toBe(true);
    expect(resolveBuiltinStates(VAULT_B)["workspaces"]).toBe(false);

    clearVaultProfile(VAULT_A);
    expect(resolveProfile(VAULT_A).bundles).toEqual(["default", "power-user"]);
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(true);
  });

  it("gives individual overrides precedence over bundle defaults without legacy shadowing", () => {
    setVaultOverride(VAULT_A, "graph", false);
    setVaultOverride(VAULT_A, "workspaces", true);
    const states = resolveBuiltinStates(VAULT_A);
    expect(states["graph"]).toBe(false);
    expect(states["workspaces"]).toBe(true);
    expect(resolveBuiltinStates(VAULT_B)["graph"]).toBe(true); // other vault intact
    expect(readProfileStore().global.overrides).toEqual({});

    setGlobalProfile({ bundles: ["default"], overrides: { tags: false } });
    expect(resolveBuiltinStates(VAULT_B)["tags"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_A)["tags"]).toBe(false);
  });

  it("migrates builtin preferences once, keeps external flags, and lets templates take effect", () => {
    localStorage.setItem(
      ENABLED_KEY,
      JSON.stringify({ graph: false, "my-external": true, "obsidian:foo": false }),
    );
    const store = readProfileStore();
    expect(store.migrated).toBe(true);
    expect(store.global.overrides).toEqual({ graph: false });
    // External / Obsidian entries stay in the legacy key untouched.
    expect(JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}")).toEqual({
      graph: false,
      "my-external": true,
      "obsidian:foo": false,
    });
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_A)["workspaces"]).toBe(false);

    // Switching templates after migration is not shadowed by the legacy key.
    setVaultOverride(VAULT_A, "workspaces", true);
    expect(resolveBuiltinStates(VAULT_A)["workspaces"]).toBe(true);
    setVaultProfile(VAULT_A, { bundles: ["power-user"], overrides: { workspaces: true } });
    const switched = resolveBuiltinStates(VAULT_A);
    expect(switched["workspaces"]).toBe(true);
    expect(switched["graph"]).toBe(false);
    setVaultProfile(VAULT_A, { bundles: [], overrides: {} });
    expect(resolveBuiltinStates(VAULT_A)["workspaces"]).toBe(false);

    // Repeated reads do not re-import legacy flags.
    clearVaultProfile(VAULT_A);
    setGlobalProfile({ bundles: ["default"], overrides: {} });
    expect(readProfileStore().global.overrides).toEqual({});
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(true);
  });

  it("turns every builtin off when the last bundle is unchecked", () => {
    setGlobalProfile({ bundles: [], overrides: {} });
    const states = resolveBuiltinStates(VAULT_A);
    expect(Object.values(states).every((enabled) => enabled === false)).toBe(true);
    expect(states["note-composer"]).toBe(false);
    expect(states["graph"]).toBe(false);
    expect(Object.keys(states).length).toBeGreaterThanOrEqual(32);
  });
});

describe("PluginManager profile integration", () => {
  it("applies profile states without writing global enabled flags", async () => {
    const manager = makeManager();
    manager.setBuiltinDefaults(resolveBuiltinStates(VAULT_A));
    await manager.register(makePlugin("graph"), "builtin", {
      enabled: resolveBuiltinStates(VAULT_A)["graph"],
      persist: false,
    });
    expect(manager.isEnabled("graph")).toBe(true);
    expect(localStorage.getItem(ENABLED_KEY)).toBeNull();

    setVaultOverride(VAULT_A, "graph", false);
    await manager.applyBuiltinProfile(resolveBuiltinStates(VAULT_A));
    expect(manager.isEnabled("graph")).toBe(false);
    expect(localStorage.getItem(ENABLED_KEY)).toBeNull();

    // An explicit user toggle still persists normally for non-profile-managed records.
    await manager.enable("graph");
    expect(JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}").graph).toBe(true);
  });

  it("never writes profile-managed builtins to the legacy enabled key", async () => {
    localStorage.clear();
    const manager = makeManager();
    manager.setBuiltinDefaults(resolveBuiltinStates(VAULT_A));
    await manager.register(makePlugin("graph"), "builtin", {
      enabled: true,
      persist: false,
      profileManaged: true,
    });
    await manager.register(makePlugin("my-external"), "external", { enabled: true });
    manager.disable("graph");
    expect(manager.isEnabled("graph")).toBe(false);
    expect(JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}")).toEqual({
      "my-external": true,
    });
    expect(await manager.resetToDefaults()).toBe(1);
    expect(manager.isEnabled("graph")).toBe(true);
    expect(JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}")).toEqual({
      "my-external": true,
    });
  });

  it("restores resolved profile defaults via resetToDefaults", async () => {
    const manager = makeManager();
    manager.setBuiltinDefaults(builtinDefaultEnabledMap());
    await manager.register(makePlugin("graph"), "builtin", { enabled: true, persist: false });
    manager.disable("graph");
    expect(manager.isEnabled("graph")).toBe(false);

    setGlobalProfile({ bundles: ["default"], overrides: { graph: true } });
    manager.setBuiltinDefaults(resolveBuiltinStates(VAULT_A));
    expect(await manager.resetToDefaults()).toBe(1);
    expect(manager.isEnabled("graph")).toBe(true);
  });
});

describe("settings bundle UI", () => {
  it("renders grouped bundles with requires and isolates vault template edits", async () => {
    const manager = makeManager();
    await renderSettings(VAULT_A, manager);
    expect(query("settings-bundle-panel")).toBeTruthy();
    expect(query("settings-bundle-group-default")).toBeTruthy();
    expect(query("settings-bundle-group-power-user")).toBeTruthy();
    expect(query("settings-bundle-group-obsidian-compat")).toBeTruthy();
    expect(query("settings-bundle-requires-power-user").textContent).toContain(
      t("settings.bundleRequires", { list: "kernel, default" }),
    );
    expect((query("settings-global-bundle-default") as HTMLInputElement).checked).toBe(true);

    const checkbox = query("settings-vault-bundle-power-user") as HTMLInputElement;
    await act(async () => {
      checkbox.click();
    });
    expect(readProfileStore().vaults[VAULT_A]?.bundles).toEqual(["default", "power-user"]);
    expect(readProfileStore().global).toEqual(DEFAULT_PROFILE);
    expect(query("settings-vault-clear-profile")).toBeTruthy();
  });

  it("keeps inherited bundles on first vault edit and allows explicit empty selection", async () => {
    const manager = makeManager();
    await renderSettings(VAULT_A, manager);
    // Unchecking the only inherited bundle stores an explicit empty selection,
    // not an inheritance fallback to the global template.
    await act(async () => {
      (query("settings-vault-bundle-default") as HTMLInputElement).click();
    });
    expect(readProfileStore().vaults[VAULT_A]?.bundles).toEqual([]);
    expect(resolveProfile(VAULT_A).bundles).toEqual([]);
    expect((query("settings-vault-bundle-default") as HTMLInputElement).checked).toBe(false);
    expect((query("settings-global-bundle-default") as HTMLInputElement).checked).toBe(true);
    expect(resolveProfile(VAULT_B).bundles).toEqual(["default"]);

    await act(async () => {
      (query("settings-vault-bundle-power-user") as HTMLInputElement).click();
    });
    expect(readProfileStore().vaults[VAULT_A]?.bundles).toEqual(["power-user"]);
  });

  it("writes individual core toggles to profile overrides with vault isolation", async () => {
    const manager = makeManager();
    await manager.register(makePlugin("graph"), "builtin", {
      enabled: true,
      persist: false,
      profileManaged: true,
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await renderSettings(VAULT_A, manager);

    await act(async () => {
      (query("core-plugin-toggle-graph") as HTMLButtonElement).click();
    });
    expect(readProfileStore().global.overrides).toEqual({ graph: false });
    expect(readProfileStore().migrated).toBe(true);
    expect(manager.isEnabled("graph")).toBe(false);
    expect(localStorage.getItem(ENABLED_KEY)).toBeNull();
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_B)["graph"]).toBe(false);

    // Vault-scoped override isolates from other vaults and global template.
    setVaultProfile(VAULT_A, { bundles: ["default"], overrides: { graph: true } });
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(true);
    expect(resolveBuiltinStates(VAULT_B)["graph"]).toBe(false);
    confirm.mockRestore();
  });

  it("combines sequential core toggles and bundle switches without shadowing", async () => {
    const manager = makeManager();
    localStorage.setItem(ENABLED_KEY, JSON.stringify({ graph: false, tags: true }));
    await manager.register(makePlugin("graph"), "builtin", {
      enabled: resolveBuiltinStates(VAULT_A)["graph"],
      profileManaged: true,
    });
    await manager.register(makePlugin("workspaces"), "builtin", {
      enabled: false,
      profileManaged: true,
    });
    await renderSettings(VAULT_A, manager);

    // Legacy preference migrated once: graph stays off.
    expect(readProfileStore().global.overrides).toEqual({ graph: false });
    expect(manager.isEnabled("graph")).toBe(false);

    await act(async () => {
      (query("settings-vault-bundle-power-user") as HTMLInputElement).click();
      (query("core-plugin-toggle-graph") as HTMLButtonElement).click();
    });
    const profile = readProfileStore().vaults[VAULT_A];
    expect(profile?.bundles).toEqual(["default", "power-user"]);
    expect(profile?.overrides).toEqual({ graph: true });
    expect(manager.isEnabled("graph")).toBe(true);

    await act(async () => {
      (query("settings-vault-bundle-default") as HTMLInputElement).click();
    });
    expect(readProfileStore().vaults[VAULT_A]?.bundles).toEqual(["power-user"]);
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(true); // vault override beats global
    expect(resolveBuiltinStates(VAULT_A)["workspaces"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_B)["graph"]).toBe(false);
  });

  it("keeps migrated global overrides when an individual core toggle changes", async () => {
    const manager = makeManager();
    localStorage.setItem(
      ENABLED_KEY,
      JSON.stringify({
        graph: false,
        tags: false,
        workspaces: true,
        "my-external": true,
        "obsidian:foo": false,
      }),
    );
    await manager.register(makePlugin("graph"), "builtin", {
      enabled: resolveBuiltinStates(VAULT_A)["graph"],
      persist: false,
      profileManaged: true,
    });
    await renderSettings(VAULT_A, manager);
    expect(readProfileStore().global.overrides).toEqual({
      graph: false,
      tags: false,
      workspaces: true,
    });

    await act(async () => {
      (query("core-plugin-toggle-graph") as HTMLButtonElement).click();
    });
    expect(readProfileStore().global.overrides).toEqual({
      graph: true,
      tags: false,
      workspaces: true,
    });
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(true);
    expect(resolveBuiltinStates(VAULT_A)["tags"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_A)["workspaces"]).toBe(true);
    expect(JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}")["my-external"]).toBe(true);
    expect(JSON.parse(localStorage.getItem(ENABLED_KEY) ?? "{}")["obsidian:foo"]).toBe(false);
  });

  it("keeps inherited default when the first global bundle click happens with null bundles", async () => {
    setGlobalProfile({ bundles: null, overrides: {} });
    expect(readProfileStore().global.bundles).toBeNull();
    const manager = makeManager();
    await renderSettings(VAULT_A, manager);

    await act(async () => {
      (query("settings-global-bundle-power-user") as HTMLInputElement).click();
    });
    expect(readProfileStore().global.bundles).toEqual(["default", "power-user"]);
    expect(resolveProfile(VAULT_A).bundles).toEqual(["default", "power-user"]);

    await act(async () => {
      (query("settings-global-bundle-default") as HTMLInputElement).click();
    });
    expect(readProfileStore().global.bundles).toEqual(["power-user"]);
  });

  it("keeps existing vault overrides when toggling another core plugin", async () => {
    setVaultProfile(VAULT_A, { bundles: ["default"], overrides: { tags: false, graph: false } });
    const manager = makeManager();
    await manager.register(makePlugin("graph"), "builtin", {
      enabled: false,
      persist: false,
      profileManaged: true,
    });
    await renderSettings(VAULT_A, manager);

    await act(async () => {
      (query("core-plugin-toggle-graph") as HTMLButtonElement).click();
    });
    expect(readProfileStore().vaults[VAULT_A]?.overrides).toEqual({ tags: false, graph: true });
    expect(readProfileStore().global.overrides).toEqual({});
    expect(resolveBuiltinStates(VAULT_A)["tags"]).toBe(false);
    expect(resolveBuiltinStates(VAULT_A)["graph"]).toBe(true);
    expect(resolveBuiltinStates(VAULT_B)["tags"]).toBe(true);
  });
});

describe("explicit empty selection vs inheritance", () => {
  it("distinguishes null inheritance from [] at both global and vault levels", () => {
    // Global explicit empty selection: stored as [] and honoured, not reset to default.
    setGlobalProfile({ bundles: [], overrides: {} });
    expect(readProfileStore().global.bundles).toEqual([]);
    expect(resolveProfile(VAULT_A).bundles).toEqual([]);
    expect(resolveProfile(VAULT_A).defaults).toEqual({});

    // Vault null inherits the global explicit empty selection.
    setVaultProfile(VAULT_A, { bundles: null, overrides: {} });
    expect(resolveProfile(VAULT_A).bundles).toEqual([]);

    // Vault explicit [] is preserved across serialization and distinct from inheritance.
    setGlobalProfile({ bundles: ["default"], overrides: {} });
    setVaultProfile(VAULT_A, { bundles: [], overrides: {} });
    expect(readProfileStore().vaults[VAULT_A]?.bundles).toEqual([]);
    expect(resolveProfile(VAULT_A).bundles).toEqual([]);
    expect(resolveProfile(VAULT_B).bundles).toEqual(["default"]);

    setVaultProfile(VAULT_A, { bundles: null, overrides: { graph: false } });
    expect(resolveProfile(VAULT_A).bundles).toEqual(["default"]);
    expect(resolveProfile(VAULT_A).overrides).toEqual({ graph: false });
  });
});

describe("serialized vault profile application", () => {
  it("applies only the last requested state across rapid vault switches", async () => {
    // Requests queued before the tail are skipped entirely, so no stale
    // snapshot can overwrite the latest vault's state.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const applied: string[] = [];
    const applier = createSerializedProfileApplier(async (states) => {
      const tag = Object.keys(states)[0] ?? "";
      applied.push(tag);
      if (tag === "A") await firstGate;
    });
    const first = applier({ A: true });
    const second = applier({ B: true });
    const third = applier({ C: true });
    releaseFirst();
    await Promise.all([first, second, third]);
    expect(applied).toEqual(["C"]);
  });
});

describe("prototype-key safety", () => {
  it("ignores prototype keys in persisted vault maps and resolves own properties", () => {
    localStorage.setItem(
      PROFILE_STORAGE_KEY,
      JSON.stringify({
        global: DEFAULT_PROFILE,
        vaults: { "__proto__": { bundles: [], overrides: {} } },
      }),
    );
    const store = readProfileStore();
    expect(Object.hasOwn(store.vaults, "__proto__")).toBe(false);
    expect(resolveProfile("__proto__").bundles).toEqual(["default"]);

    setVaultProfile("__proto__", { bundles: ["power-user"], overrides: {} });
    expect(readProfileStore().vaults["__proto__"]?.bundles).toEqual(["power-user"]);
    expect(resolveProfile("__proto__").bundles).toEqual(["power-user"]);
  });
});
