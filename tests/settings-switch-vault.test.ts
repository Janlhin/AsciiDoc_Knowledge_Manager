// @vitest-environment jsdom
/**
 * Settings → About carries a vault row: it shows the active vault and its
 * button runs `app:switch-vault` (the same command as the status-bar vault
 * button), so the vault switcher is reachable from Settings too.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { SettingsModal } from "@features/settings/SettingsModal";

// React 19 expects this flag when driving createRoot through act() outside a bundler.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  requestSettingsSection("about");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  requestSettingsSection("");
  localStorage.clear();
});

describe("Settings → About vault row", () => {
  it("shows the active vault and runs app:switch-vault when clicked", async () => {
    const execute = vi.fn(async () => true);
    const app = {
      vault: { vaultName: "TestVault" },
      commands: { execute },
      workspace: { closeModal: vi.fn() },
      plugins: {
        revision: new Store(0),
        settingsSections: new Store([]),
        list: () => [],
        getIssues: () => [],
      },
      obsidianLoadReport: new Store([]),
      obsidianCss: { state: new Store({}) },
    } as never;
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
    });

    const row = host!.querySelector('[data-testid="settings-vault-row"]');
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("TestVault");

    const btn = host!.querySelector('[data-testid="settings-switch-vault"]');
    expect(btn).not.toBeNull();
    await act(async () => {
      (btn as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(execute).toHaveBeenCalledWith("app:switch-vault");
  });
});