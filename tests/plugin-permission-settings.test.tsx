// @vitest-environment jsdom
/**
 * Issue #403 — Settings → Plugins permission panel + capability denial log UI.
 *
 * Covers the acceptance criteria:
 *  - every external plugin has an expandable "Permissions" panel that can
 *    revoke `network` / `clipboard` / `vault.write` individually;
 *  - revoking keeps the plugin enabled, makes its gated calls fail, shows an
 *    explicit warning and offers a single-plugin reset;
 *  - the denial log below lists timestamped entries with counts and supports
 *    clearing / restoring the `geode.pluginDenialLogMax` default (200);
 *  - undeclared capabilities cannot be toggled on (overrides only narrow).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { localePref, setLocale, t } from "@core/i18n";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import { CONSENT_STORE_KEY } from "@core/pluginConsent";
import {
  clearPluginDenialLog,
  pluginDenialLog,
  pluginDenialLogMax,
  recordPluginDenial,
  resetPluginDenialLogMax,
} from "@core/pluginDenialLog";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";

const mocks = vi.hoisted(() => ({ httpRequest: vi.fn() }));
vi.mock("@core/net", () => ({ httpRequest: mocks.httpRequest }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let handleRef: AppHandle | undefined;
const initialLocalePref = localePref.get();
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function makeManager(): PluginManager {
  const app = {
    vault: {
      remove: vi.fn(async () => {}),
      adapter: { getVaultPath: () => "C:/ui-vault" },
    },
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
  // CR-003: only trusted external plugins have a permission override layer.
  manager.recordConsent("C:/ui-vault", "plugin:ext-full");
  manager.recordConsent("C:/ui-vault", "plugin:ext-net");
  await manager.register(
    {
      id: "ext-full",
      name: "Full Access",
      permissions: ["vault.write", "network", "clipboard"],
      onload: (handle) => {
        handleRef = handle;
      },
    },
    "external",
    { enabled: true },
  );
  await manager.register(
    { id: "ext-net", name: "Net Only", permissions: ["network"], onload: () => {} },
    "external",
    { enabled: true },
  );
  await manager.register(
    { id: "built-in", name: "Built-in", onload: () => {} },
    "builtin",
    { enabled: true },
  );
}

async function renderPluginsSection(manager: PluginManager): Promise<void> {
  clearSettingsSection();
  requestSettingsSection("plugins");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: manager,
    vault: { vaultName: "TestVault", getVaultPath: () => "C:/ui-vault" },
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

function q(testId: string): HTMLElement | null {
  return host?.querySelector(`[data-testid="${testId}"]`) ?? null;
}

async function click(testId: string): Promise<void> {
  const el = q(testId);
  expect(el, `missing element ${testId}`).not.toBeNull();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function setNumberInput(testId: string, value: string): Promise<void> {
  const el = q(testId) as HTMLInputElement | null;
  expect(el, `missing input ${testId}`).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function text(testId: string): string {
  return q(testId)?.textContent ?? "";
}

beforeEach(() => {
  localStorage.clear();
  clearPluginDenialLog();
  resetPluginDenialLogMax();
  localStorage.clear();
  handleRef = undefined;
  mocks.httpRequest.mockReset();
  mocks.httpRequest.mockResolvedValue({ status: 200, headers: {}, bodyBase64: "" });
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn(async () => {}) },
    configurable: true,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  clearPluginDenialLog();
  resetPluginDenialLogMax();
  localStorage.clear();
  setLocale(initialLocalePref);
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    delete (navigator as { clipboard?: unknown }).clipboard;
  }
  vi.restoreAllMocks();
});

describe("Settings → Plugins: per-plugin permission panel", () => {
  it("expands only for external plugins and lists the revocable capabilities", async () => {
    const manager = makeManager();
    await registerSamplePlugins(manager);
    await renderPluginsSection(manager);

    expect(q("plugin-permissions-toggle-ext-full")).not.toBeNull();
    expect(q("plugin-permissions-toggle-ext-net")).not.toBeNull();
    expect(q("plugin-permissions-toggle-built-in")).toBeNull();

    // collapsed by default
    expect(q("plugin-permissions-panel-ext-full")).toBeNull();

    await click("plugin-permissions-toggle-ext-full");
    expect(q("plugin-permissions-panel-ext-full")).not.toBeNull();
    expect(text("plugin-permissions-declared-ext-full")).toContain("vault.write");
    expect(text("plugin-permissions-declared-ext-full")).toContain("network");
    expect(text("plugin-permissions-declared-ext-full")).toContain("clipboard");

    for (const permission of ["network", "clipboard", "vault.write"]) {
      const toggle = q(`plugin-permission-toggle-ext-full-${permission}`);
      expect(toggle).not.toBeNull();
      expect(toggle?.getAttribute("aria-checked")).toBe("true");
      expect((toggle as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("cannot grant capabilities that were not declared", async () => {
    const manager = makeManager();
    await registerSamplePlugins(manager);
    await renderPluginsSection(manager);

    await click("plugin-permissions-toggle-ext-net");
    const declared = q("plugin-permission-toggle-ext-net-network");
    expect(declared?.getAttribute("aria-checked")).toBe("true");
    expect((declared as HTMLButtonElement).disabled).toBe(false);

    for (const permission of ["clipboard", "vault.write"]) {
      const toggle = q(`plugin-permission-toggle-ext-net-${permission}`);
      expect(toggle?.getAttribute("aria-checked")).toBe("false");
      expect((toggle as HTMLButtonElement).disabled).toBe(true);
      expect(q(`plugin-permission-revoked-ext-net-${permission}`)).toBeNull();
    }
    await click("plugin-permission-toggle-ext-net-vault.write");
    expect(manager.getRevokedPermissions("ext-net")).toEqual([]);
    expect(q("plugin-permission-warning-ext-net")).toBeNull();
  });

  it("revoking a permission downgrades the plugin at runtime, warns, and resets per plugin", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const manager = makeManager();
    await registerSamplePlugins(manager);
    await renderPluginsSection(manager);

    await click("plugin-permissions-toggle-ext-full");
    await click("plugin-permission-toggle-ext-full-network");

    // stored on the plugin's runtime override layer, plugin stays enabled
    expect(manager.getRevokedPermissions("ext-full")).toEqual(["network"]);
    expect(manager.isEnabled("ext-full")).toBe(true);
    expect(manager.getPermissionState("ext-full").effective).toEqual(["vault.write", "clipboard"]);
    expect(q("plugin-permission-toggle-ext-full-network")?.getAttribute("aria-checked")).toBe("false");
    expect(q("plugin-permission-revoked-ext-full-network")).not.toBeNull();
    expect(q("plugin-toggle-ext-full")?.getAttribute("aria-checked")).toBe("true");

    // explicit warning + single-plugin reset
    const warning = text("plugin-permission-warning-ext-full");
    expect(warning).toBe(t("settings.pluginPermissionsRevokedWarning", { name: "Full Access" }));
    expect(warning).toContain("Full Access");
    expect((q("plugin-permissions-reset-ext-full") as HTMLButtonElement).disabled).toBe(false);
    expect(text("plugin-permissions-badge-ext-full")).toContain("1");

    // the revoked call now fails at the seam
    await act(async () => {
      await expect(handleRef!.requestUrl!({ url: "https://example.com" })).rejects.toThrow(
        CapabilityDeniedError,
      );
    });
    expect(mocks.httpRequest).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();

    // denial is visible in the per-plugin count and the audit log
    expect(text("plugin-denial-count-ext-full")).toContain("1");
    expect(text("plugin-denial-log-count")).toContain("1");
    const entryText = text("plugin-denial-entry-0");
    expect(entryText).toContain("Full Access");
    expect(entryText).toContain("ext-full");
    expect(entryText).toContain("network");
    expect(entryText).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    expect(entryText).toContain(t("settings.pluginDenialReasonRevoked"));

    // still untouched: declared clipboard keeps working
    await expect(handleRef!.clipboard!.writeText("ok")).resolves.toBeUndefined();

    // single-plugin reset restores every revoked capability
    await click("plugin-permissions-reset-ext-full");
    expect(manager.getRevokedPermissions("ext-full")).toEqual([]);
    expect(q("plugin-permission-warning-ext-full")).toBeNull();
    expect(q("plugin-permission-toggle-ext-full-network")?.getAttribute("aria-checked")).toBe("true");
    expect((q("plugin-permissions-reset-ext-full") as HTMLButtonElement).disabled).toBe(true);
    expect(manager.isEnabled("ext-full")).toBe(true);
    await expect(handleRef!.requestUrl!({ url: "https://example.com" })).resolves.toBeDefined();
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1);
  });

  it("CR-003: hides the permission panel until trust is recorded for an external plugin", async () => {
    const manager = makeManager();
    await manager.register(
      { id: "ext-untrusted", name: "Untrusted", permissions: ["network"], onload: () => {} },
      "external",
      { enabled: true },
    );
    await renderPluginsSection(manager);

    expect(q("plugin-item-ext-untrusted")).not.toBeNull();
    expect(q("plugin-permissions-toggle-ext-untrusted")).toBeNull();
    expect(q("plugin-permissions-panel-ext-untrusted")).toBeNull();
    expect(localStorage.getItem(CONSENT_STORE_KEY)).toBeNull();

    await act(async () => {
      manager.recordConsent("C:/ui-vault", "plugin:ext-untrusted");
      manager.revision.update((n) => n + 1);
    });
    expect(q("plugin-permissions-toggle-ext-untrusted")).not.toBeNull();
    await click("plugin-permissions-toggle-ext-untrusted");
    expect(q("plugin-permissions-panel-ext-untrusted")).not.toBeNull();
  });

  it("localizes the warning in zh", async () => {
    setLocale("zh");
    const manager = makeManager();
    await registerSamplePlugins(manager);
    await renderPluginsSection(manager);

    expect(q("plugin-permissions-toggle-ext-full")?.textContent).toContain("权限");
    await click("plugin-permissions-toggle-ext-full");
    await click("plugin-permission-toggle-ext-full-vault.write");
    const warning = text("plugin-permission-warning-ext-full");
    expect(warning).toContain("Full Access");
    expect(warning).toContain("报错");
    expect(text("plugin-permissions-declared-ext-full")).toContain("已声明");
  });
});

describe("Settings → Plugins: capability denial log panel", () => {
  it("shows the empty state until a denial is recorded", async () => {
    const manager = makeManager();
    await registerSamplePlugins(manager);
    await renderPluginsSection(manager);

    expect(q("plugin-denial-log")).not.toBeNull();
    expect(text("plugin-denial-log-count")).toContain("0");
    expect(q("plugin-denial-log-empty")).not.toBeNull();
    expect(q("plugin-denial-log-list")).toBeNull();
    expect((q("settings-plugin-denial-log-clear") as HTMLButtonElement).disabled).toBe(true);
  });

  it("lists timestamped entries newest-first with counts and localized reasons", async () => {
    const manager = makeManager();
    await registerSamplePlugins(manager);
    recordPluginDenial({
      pluginId: "ext-full",
      pluginName: "Full Access",
      source: "external",
      permission: "network",
      reason: "revoked",
      at: new Date(2026, 0, 2, 3, 4, 5).getTime(),
    });
    recordPluginDenial({
      pluginId: "ext-net",
      pluginName: "Net Only",
      source: "external",
      permission: "vault.write",
      reason: "undeclared",
      at: new Date(2026, 0, 2, 3, 4, 6).getTime(),
    });
    await renderPluginsSection(manager);

    expect(text("plugin-denial-log-count")).toContain("2");
    const newest = text("plugin-denial-entry-0");
    expect(newest).toContain("2026-01-02 03:04:06");
    expect(newest).toContain("Net Only");
    expect(newest).toContain("vault.write");
    expect(newest).toContain(t("settings.pluginDenialReasonUndeclared"));
    const oldest = text("plugin-denial-entry-1");
    expect(oldest).toContain("2026-01-02 03:04:05");
    expect(oldest).toContain("Full Access");
    expect(oldest).toContain("network");
    expect(oldest).toContain(t("settings.pluginDenialReasonRevoked"));
  });

  it("settles the max entry count setting and persists it under geode.pluginDenialLogMax", async () => {
    const manager = makeManager();
    await registerSamplePlugins(manager);
    await renderPluginsSection(manager);

    const input = q("settings-plugin-denial-log-max") as HTMLInputElement;
    expect(input.value).toBe("200");

    await setNumberInput("settings-plugin-denial-log-max", "3");
    expect(pluginDenialLogMax.get()).toBe(3);
    expect(localStorage.getItem("geode.pluginDenialLogMax")).toBe("3");
    expect((q("settings-plugin-denial-log-max") as HTMLInputElement).value).toBe("3");

    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        recordPluginDenial({
          pluginId: "ext-net",
          pluginName: "Net Only",
          source: "external",
          permission: "network",
          reason: "revoked",
          at: 1_700_000_000_000 + i,
        });
      });
    }
    expect(pluginDenialLog.get()).toHaveLength(3);
    expect(text("plugin-denial-log-count")).toContain("3");
    expect(q("plugin-denial-entry-2")).not.toBeNull();
    expect(q("plugin-denial-entry-3")).toBeNull();

    // invalid input never crashes the panel and leaves the limit unchanged
    await setNumberInput("settings-plugin-denial-log-max", "abc");
    expect(pluginDenialLogMax.get()).toBe(3);

    await click("settings-plugin-denial-log-reset");
    expect(pluginDenialLogMax.get()).toBe(200);
    expect(localStorage.getItem("geode.pluginDenialLogMax")).toBe("200");
    expect((q("settings-plugin-denial-log-max") as HTMLInputElement).value).toBe("200");
  });

  it("clears the log with one click", async () => {
    const manager = makeManager();
    await registerSamplePlugins(manager);
    recordPluginDenial({
      pluginId: "ext-full",
      pluginName: "Full Access",
      source: "external",
      permission: "clipboard",
      reason: "revoked",
    });
    await renderPluginsSection(manager);
    expect(text("plugin-denial-log-count")).toContain("1");

    await click("settings-plugin-denial-log-clear");
    expect(pluginDenialLog.get()).toEqual([]);
    expect(text("plugin-denial-log-count")).toContain("0");
    expect(q("plugin-denial-log-empty")).not.toBeNull();
    expect((q("settings-plugin-denial-log-clear") as HTMLButtonElement).disabled).toBe(true);
  });
});
