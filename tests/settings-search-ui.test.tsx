// @vitest-environment jsdom
/**
 * Issue #275 — global settings search UI: entry, shortcuts, live sidebar
 * filtering, keyboard result selection, jump + highlight, empty state and i18n.
 */
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { setLocale } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";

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
  setLocale("en");
  requestSettingsSection("");
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  requestSettingsSection("");
  localStorage.clear();
  vi.unstubAllGlobals();
});

function queryEl(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

function has(testid: string): boolean {
  return !!host?.querySelector(`[data-testid="${testid}"]`);
}

async function renderSettings(manager: PluginManager) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: manager,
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
      state: new Store({ enabled: true, themes: [], activeTheme: "", snippets: [] }),
    },
    vault: { vaultName: "test-vault" },
    commands: { revision: new Store(0), list: () => [] },
  } as never;
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
  });
}

async function type(query: string) {
  const input = queryEl("settings-search") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(target: HTMLElement, key: string, opts: KeyboardEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
  });
}

async function click(testid: string) {
  await act(async () => {
    queryEl(testid).click();
  });
}

function resultLabels(): string[] {
  return [...(host?.querySelectorAll('[data-testid^="settings-search-result-"]') ?? [])].map(
    (el) => el.querySelector(".settings-search-result-label")?.textContent ?? "",
  );
}

async function clickResultContaining(text: string) {
  const buttons = [...(host?.querySelectorAll('[data-testid^="settings-search-result-"]') ?? [])];
  const button = buttons.find((el) => el.textContent?.includes(text));
  if (!(button instanceof HTMLElement)) throw new Error(`missing result containing ${text}`);
  await act(async () => {
    button.click();
  });
}

describe("global settings search UI (issue #275)", () => {
  it("exposes an accessible search box with localized label and placeholder", async () => {
    await renderSettings(makePluginManager());
    const input = queryEl("settings-search");
    expect(input.getAttribute("aria-label")).toBe("Search settings");
    expect((input as HTMLInputElement).placeholder).toContain("/");
    expect((input as HTMLInputElement).placeholder).toContain("Ctrl/Cmd+F");

    setLocale("zh");
    await act(async () => {});
    expect(queryEl("settings-search").getAttribute("aria-label")).toBe("搜索设置");
    expect((queryEl("settings-search") as HTMLInputElement).placeholder).toContain("搜索设置");
  });

  it("filters the sidebar live, shows an empty state, and restores on clear", async () => {
    await renderSettings(makePluginManager());
    await type("line numbers");
    // #261 IA: display settings (incl. line numbers) belong to appearance.
    expect(has("settings-nav-appearance")).toBe(true);
    expect(has("settings-nav-editor")).toBe(false);
    expect(has("settings-search-results")).toBe(true);
    expect(resultLabels().some((label) => label.includes("Show line numbers"))).toBe(true);

    await type("zzzz-no-such-setting");
    expect(has("settings-search-empty")).toBe(true);
    expect(has("settings-nav-appearance")).toBe(false);

    await click("settings-search-clear");
    expect(has("settings-nav-appearance")).toBe(true);
    expect(has("settings-nav-editor")).toBe(true);
    expect(has("settings-search-results")).toBe(false);
    expect((queryEl("settings-search") as HTMLInputElement).value).toBe("");
  });

  it("jumps to the matching section and highlights the target control", async () => {
    await renderSettings(makePluginManager());
    await type("show line numbers");
    await clickResultContaining("Show line numbers");
    expect(has("settings-section-appearance")).toBe(true);
    expect(queryEl("settings-line-numbers-toggle").classList.contains("settings-search-highlight")).toBe(true);
    expect((queryEl("settings-search") as HTMLInputElement).value).toBe("");
  });

  it("searches core-plugin rows and jumps to the core-plugins section", async () => {
    await renderSettings(makePluginManager());
    await type("read aloud");
    await clickResultContaining("Read aloud");
    expect(has("settings-section-plugins")).toBe(true);
    expect(queryEl("core-plugin-reader-tts").classList.contains("settings-search-highlight")).toBe(true);
  });

  it("supports `/` and Ctrl/Cmd+F focus shortcuts without hijacking input fields", async () => {
    await renderSettings(makePluginManager());
    const input = queryEl("settings-search") as HTMLInputElement;
    await press(queryEl("settings-modal"), "/");
    expect(document.activeElement).toBe(input);

    (queryEl("settings-modal") as HTMLElement).focus();
    await press(queryEl("settings-modal"), "f", { ctrlKey: true });
    expect(document.activeElement).toBe(input);

    await type("line numbers");
    await press(input, "/");
    expect((queryEl("settings-search") as HTMLInputElement).value).toBe("line numbers");
    await press(input, "Escape");
    expect((queryEl("settings-search") as HTMLInputElement).value).toBe("");
    expect(has("settings-nav-appearance")).toBe(true);
  });

  it("supports ArrowDown / ArrowUp / Enter keyboard navigation", async () => {
    await renderSettings(makePluginManager());
    const input = queryEl("settings-search") as HTMLInputElement;
    await type("line");
    await press(input, "ArrowDown");
    const selected = host?.querySelector('[role="option"][aria-selected="true"]');
    expect(selected).not.toBeNull();
    expect(selected?.getAttribute("data-testid")).not.toBe("settings-search-result-0");

    await press(input, "ArrowUp");
    await press(input, "ArrowUp");
    expect(host?.querySelector('[role="option"][aria-selected="true"]')?.getAttribute("data-testid")).toBe(
      "settings-search-result-0",
    );
    await press(input, "Enter");
    expect(queryEl("settings-inline-title-toggle").classList.contains("settings-search-highlight")).toBe(true);
    expect((queryEl("settings-search") as HTMLInputElement).value).toBe("");
  });

  it("jumps to and highlights existing controls missed by the index (#444)", async () => {
    await renderSettings(makePluginManager());
    await type("新笔记默认格式");
    await clickResultContaining("Default format for new notes");
    expect(has("settings-section-files-and-links")).toBe(true);
    expect(queryEl("settings-newnote-format").classList.contains("settings-search-highlight")).toBe(true);

    await type("Bundle templates");
    await clickResultContaining("Bundle templates");
    expect(has("settings-section-plugins")).toBe(true);
    expect(queryEl("settings-bundle-panel").classList.contains("settings-search-highlight")).toBe(true);
  });

  it("indexes dynamic plugin:<id> settings tabs and jumps to them", async () => {
    const manager = makePluginManager();
    await manager.register(
      {
        id: "demo-plugin",
        name: "Demo Note Tools",
        description: "Demo note formatting settings",
        onload: () => {},
        onunload: () => {},
      },
      "builtin",
      { enabled: true },
    );
    manager.addSettingsSection({
      id: "demo-plugin:settings:1",
      pluginId: "demo-plugin",
      name: "Demo Note Tools",
      mount: () => {},
      unmount: () => {},
    });
    await renderSettings(manager);

    await type("demo note");
    expect(has("settings-nav-plugin-demo-plugin:settings:1")).toBe(true);
    expect(has("settings-nav-appearance")).toBe(false);
    await clickResultContaining("Demo Note Tools");
    expect(has("settings-section-plugin:demo-plugin:settings:1")).toBe(true);
  });
});
