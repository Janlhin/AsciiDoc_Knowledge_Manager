// @vitest-environment jsdom
/**
 * Issue #375 — Settings → About → Updates must show classified, localized
 * messages instead of raw reqwest exceptions and the updater endpoint URL.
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
import { checkForUpdate, isReleaseBuild } from "@core/update";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";

vi.mock(import("@core/update"), async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/update")>();
  return {
    ...actual,
    checkForUpdate: vi.fn(),
    downloadAndInstallUpdate: vi.fn(),
    updateSupported: () => true,
    isReleaseBuild: vi.fn(() => false),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENDPOINT =
  "https://github.com/Janlhin/AsciiDoc_Knowledge_Manager/releases/latest/download/latest.json";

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
  setLocale("zh");
  requestSettingsSection("about");
  vi.mocked(isReleaseBuild).mockReturnValue(false);
  vi.mocked(checkForUpdate).mockReset();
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

async function renderSettings() {
  const manager = makePluginManager();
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

async function click(testid: string) {
  await act(async () => {
    queryEl(testid).click();
  });
}

function errorText(): string {
  return queryEl("settings-update-error").textContent ?? "";
}

describe("update error presentation (issue #375)", () => {
  it("hides the reqwest exception and URL on unsigned local builds, and marks release-only updates", async () => {
    vi.mocked(checkForUpdate).mockRejectedValue(
      new Error(`error sending request for url (${ENDPOINT})`),
    );
    await renderSettings();

    expect(queryEl("settings-update-release-only").textContent).toBe("仅正式发布版支持自动更新");
    await click("settings-check-updates");

    expect(errorText()).toBe("当前为本地构建，暂无可用更新通道（发布后会在此提示）");
    expect(errorText()).not.toContain("error sending request");
    expect(errorText()).not.toContain("https://");
    expect(has("settings-update-retry")).toBe(false);
  });

  it("classifies 404 / no release as a local build message without a retry button", async () => {
    vi.mocked(isReleaseBuild).mockReturnValue(true);
    vi.mocked(checkForUpdate).mockRejectedValue(
      new Error(`HTTP status client error (404 Not Found) for url (${ENDPOINT})`),
    );
    await renderSettings();
    await click("settings-check-updates");

    expect(errorText()).toBe("当前为本地构建，暂无可用更新通道（发布后会在此提示）");
    expect(errorText()).not.toContain("404");
    expect(errorText()).not.toContain("github.com");
    expect(has("settings-update-retry")).toBe(false);
  });

  it("classifies network / TLS errors as retryable and retries the check", async () => {
    vi.mocked(isReleaseBuild).mockReturnValue(true);
    vi.mocked(checkForUpdate)
      .mockRejectedValueOnce(new Error(`error sending request for url (${ENDPOINT}): TLS handshake failed`))
      .mockResolvedValueOnce(null);
    await renderSettings();
    await click("settings-check-updates");

    expect(errorText()).toBe("网络异常，无法连接更新服务器，请稍后重试");
    expect(errorText()).not.toContain("https://");
    expect(queryEl("settings-update-retry").textContent).toBe("重试");

    await click("settings-update-retry");
    expect(has("settings-update-error")).toBe(false);
    expect(queryEl("settings-update-status").textContent).toBe("已是最新版本。");
    expect(checkForUpdate).toHaveBeenCalledTimes(2);
  });

  it("warns about signature / manifest verification failures and never offers install or retry", async () => {
    vi.mocked(isReleaseBuild).mockReturnValue(true);
    vi.mocked(checkForUpdate).mockRejectedValue(new Error("invalid signature: minisign verification failed"));
    await renderSettings();
    await click("settings-check-updates");

    expect(errorText()).toContain("安全风险");
    expect(errorText()).toContain("校验失败");
    expect(errorText()).not.toContain("minisign");
    expect(has("settings-update-retry")).toBe(false);
    expect(has("settings-install-update")).toBe(false);
  });

  it("falls back to a localized generic message for unknown failures", async () => {
    vi.mocked(isReleaseBuild).mockReturnValue(true);
    vi.mocked(checkForUpdate).mockRejectedValue(new Error(`weird internal failure at ${ENDPOINT}`));
    await renderSettings();
    await click("settings-check-updates");

    expect(errorText()).not.toContain("weird internal failure");
    expect(errorText()).not.toContain("https://");
    expect(has("settings-update-retry")).toBe(true);
  });

  it("uses localized English copy rather than the raw English exception", async () => {
    setLocale("en");
    vi.mocked(checkForUpdate).mockRejectedValue(new Error(`error sending request for url (${ENDPOINT})`));
    await renderSettings();
    await click("settings-check-updates");

    expect(queryEl("settings-update-release-only").textContent).toBe(
      "Automatic updates are available in official release builds only",
    );
    expect(errorText()).not.toContain("error sending request");
    expect(errorText()).not.toContain("https://");
    expect(errorText()).toContain("no update channel");
  });
});
