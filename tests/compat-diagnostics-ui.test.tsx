// @vitest-environment jsdom
/**
 * Issue #480 — Settings → Plugin management → Compatibility diagnostics:
 * this run's plugin load report, API gaps grouped by scope, Markdown copy for
 * issue filing and the `adkm.compat.gapLogLimit` setting control.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import type { GapEntry, ObsidianPluginReport } from "@app/AppContext";
import {
  COMPAT_GAP_LOG_LIMIT_KEY,
  DEFAULT_COMPAT_GAP_LOG_LIMIT,
  compatGapLogLimit,
  setCompatGapLogLimit,
} from "@core/compatGapLogLimit";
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

const REPORT: ObsidianPluginReport[] = [
  { id: "dataview", status: "enabled" },
  { id: "calendar", status: "disabled" },
  {
    id: "templater",
    status: "failed",
    detail: "boom",
    minAppWarning: "requires app 1.5.0 (ADKM reports 1.4.0)",
    permissionWarning: "unknown plugin permission: shell",
  },
  { id: "skipped-one", status: "skipped", detail: "not consented to load" },
];

const GAPS: GapEntry[] = [
  { scope: "Vault", api: "Vault.createFolder", detail: "not implemented" },
  { scope: "dataview", api: "Plugin.registerView" },
  { scope: "Vault", api: "Vault.trash", detail: "stubbed" },
];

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

async function renderPluginsSection(
  report: ObsidianPluginReport[],
  gaps: GapEntry[],
) {
  const manager = makeManager();
  const reportStore = new Store<ReadonlyArray<ObsidianPluginReport>>(report);
  const gapStore = new Store<ReadonlyArray<GapEntry>>(gaps);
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
    obsidianLoadReport: reportStore,
    obsidianGapLog: gapStore,
    obsidianCss: {
      state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }),
    },
  } as never;
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
  });
  return { reportStore, gapStore };
}

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

function text(testid: string): string {
  return query(testid).textContent ?? "";
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  localStorage.clear();
  setCompatGapLogLimit(DEFAULT_COMPAT_GAP_LOG_LIMIT);
  localStorage.clear();
  setLocale("en");
  vi.restoreAllMocks();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  localStorage.clear();
  setCompatGapLogLimit(DEFAULT_COMPAT_GAP_LOG_LIMIT);
  localStorage.clear();
  setLocale(initialLocalePref);
  vi.restoreAllMocks();
});

describe("compatibility diagnostics panel (#480)", () => {
  it("renders this run's plugin status report and scope-grouped API gaps", async () => {
    await renderPluginsSection(REPORT, GAPS);
    expect(query("compat-diagnostics")).toBeTruthy();
    expect(text("compat-diagnostics-heading")).toBe(t("settings.compatDiagnostics"));
    expect(text("compat-diagnostics-heading")).toBe("Compatibility diagnostics");
    expect(text("compat-diagnostics-summary")).toBe(
      t("settings.compatDiagnosticsSummary", { plugins: 4, enabled: 1, failed: 2, gaps: 3 }),
    );

    // plugin status rows: id + status + detail + manifest warnings
    expect(query("compat-plugin-row-dataview")).toBeTruthy();
    expect(text("compat-plugin-status-dataview")).toBe(t("settings.compatStatusEnabled"));
    expect(text("compat-plugin-status-calendar")).toBe(t("settings.compatStatusDisabled"));
    expect(text("compat-plugin-status-templater")).toBe(t("settings.compatStatusFailed"));
    expect(text("compat-plugin-status-skipped-one")).toBe(t("settings.compatStatusSkipped"));
    expect(text("compat-plugin-detail-templater")).toBe("boom");
    expect(text("compat-plugin-minapp-templater")).toContain("requires app 1.5.0");
    expect(text("compat-plugin-perm-templater")).toContain("unknown plugin permission: shell");

    // gap table grouped by scope, first-seen order preserved
    const groups = [...(host?.querySelectorAll('[data-testid^="compat-gap-group-"]') ?? [])].map(
      (el) => el.getAttribute("data-testid"),
    );
    expect(groups).toEqual(["compat-gap-group-Vault", "compat-gap-group-dataview"]);
    const vault = text("compat-gap-group-Vault");
    expect(vault).toContain("Vault.createFolder");
    expect(vault).toContain("not implemented");
    expect(vault).toContain("Vault.trash");
    expect(text("compat-gap-group-dataview")).toContain("Plugin.registerView");
    expect(query("compat-gap-row-Vault-Vault.trash")).toBeTruthy();
  });

  it("updates live when the non-consuming gap log changes", async () => {
    const { gapStore } = await renderPluginsSection([], []);
    expect(query("compat-diagnostics-plugins-empty")).toBeTruthy();
    expect(query("compat-diagnostics-gaps-empty")).toBeTruthy();
    await act(async () => {
      gapStore.set([{ scope: "Workspace", api: "Workspace.getLeaf", detail: "null leaf" }]);
    });
    expect(host?.querySelector('[data-testid="compat-diagnostics-gaps-empty"]')).toBeNull();
    expect(text("compat-gap-group-Workspace")).toContain("Workspace.getLeaf");
    expect(text("compat-diagnostics-summary")).toBe(
      t("settings.compatDiagnosticsSummary", { plugins: 0, enabled: 0, failed: 0, gaps: 1 }),
    );
  });

  it("copies the diagnostics as Markdown for pasting into an issue", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await renderPluginsSection(REPORT, GAPS);
    expect(text("compat-diagnostics-copy")).toBe(t("settings.compatCopyMarkdown"));
    await act(async () => {
      query("compat-diagnostics-copy").click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const markdown = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(markdown).toContain("### ADKM compatibility diagnostics");
    expect(markdown).toContain("| templater | failed | boom |");
    expect(markdown).toContain("##### Vault (2)");
    expect(markdown).toContain("| Vault.createFolder | not implemented |");
    expect(markdown).toContain("##### dataview (1)");
    expect(text("compat-diagnostics-copy")).toBe(t("settings.compatCopied"));
  });

  it("shows and persists adkm.compat.gapLogLimit (default 200)", async () => {
    await renderPluginsSection(REPORT, GAPS);
    const input = query("settings-compat-gap-log-limit") as HTMLInputElement;
    expect(input.value).toBe("200");
    expect(compatGapLogLimit.get()).toBe(200);

    await setInputValue(input, "5");
    await act(async () => {
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(compatGapLogLimit.get()).toBe(5);
    expect(localStorage.getItem(COMPAT_GAP_LOG_LIMIT_KEY)).toBe("5");
    expect(input.value).toBe("5");
  });

  it("normalizes an invalid limit back to the default on commit", async () => {
    await renderPluginsSection(REPORT, GAPS);
    const input = query("settings-compat-gap-log-limit") as HTMLInputElement;
    await setInputValue(input, "");
    await act(async () => {
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(compatGapLogLimit.get()).toBe(DEFAULT_COMPAT_GAP_LOG_LIMIT);
    expect(input.value).toBe("200");
    expect(localStorage.getItem(COMPAT_GAP_LOG_LIMIT_KEY)).toBe("200");
  });
});
