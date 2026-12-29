// @vitest-environment jsdom
/**
 * Empty `permissions` declarations on external plugins stay loadable with an
 * empty effective capability set, and surface an explicit localized warning
 * on the settings page (en / zh / zh-Hant).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { localePref, setLocale, t } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const initialLocalePref = localePref.get();

function makeManager(): PluginManager {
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

async function registerSamplePlugins(manager: PluginManager): Promise<void> {
  await manager.register(
    { id: "ext-legacy", name: "Legacy Script", onload: () => {} },
    "external",
    { enabled: true },
  );
  await manager.register(
    { id: "ext-empty", name: "Empty Decl", permissions: [], onload: () => {} },
    "external",
    { enabled: true },
  );
  await manager.register(
    { id: "ext-declared", name: "Declared Script", permissions: ["network"], onload: () => {} },
    "external",
    { enabled: true },
  );
  await manager.register(
    { id: "built-legacy", name: "Built-in", onload: () => {} },
    "builtin",
    { enabled: true },
  );
}

async function renderPluginsSection(manager: PluginManager) {
  clearSettingsSection();
  requestSettingsSection("plugins");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: manager,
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

function warningText(id: string): string | null {
  const el = host?.querySelector(`[data-testid="plugin-undeclared-permissions-${id}"]`);
  return el instanceof HTMLElement ? (el.textContent ?? "") : null;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  localStorage.clear();
  setLocale(initialLocalePref);
  vi.restoreAllMocks();
});

describe("settings notice for undeclared external permissions", () => {
  it("renders a localized warning only for external plugins with an empty declaration", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manager = makeManager();
    await registerSamplePlugins(manager);

    expect(manager.getUndeclaredPermissionIds().sort()).toEqual(["ext-empty", "ext-legacy"]);
    expect(warn.mock.calls.map((args) => String(args[0]))).toEqual(
      expect.arrayContaining([
        "[plugins] ext-legacy does not declare permissions; restricted capabilities will be denied",
        "[plugins] ext-empty does not declare permissions; restricted capabilities will be denied",
      ]),
    );

    await renderPluginsSection(manager);

    expect(warningText("ext-legacy")).toBe(
      t("settings.pluginUndeclaredPermissions", { name: "Legacy Script" }),
    );
    expect(warningText("ext-empty")).toBe(
      t("settings.pluginUndeclaredPermissions", { name: "Empty Decl" }),
    );
    expect(warningText("ext-declared")).toBeNull();
    expect(warningText("built-legacy")).toBeNull();
  });

  it.each([
    ["en", "does not declare permissions", "restricted capabilities will be denied"],
    ["zh", "未声明 permissions", "受限能力将被拒绝"],
    ["zh-Hant", "未聲明 permissions", "受限能力將被拒絕"],
  ] as const)("localizes the warning in %s", async (locale, needPhrase, denyPhrase) => {
    setLocale(locale);
    const manager = makeManager();
    await registerSamplePlugins(manager);
    await renderPluginsSection(manager);

    const text = warningText("ext-legacy");
    expect(text).not.toBeNull();
    expect(text).toContain("Legacy Script");
    expect(text).toContain(needPhrase);
    expect(text).toContain(denyPhrase);
  });
});
