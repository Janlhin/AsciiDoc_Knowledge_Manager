// @vitest-environment jsdom
/**
 * Issue #405 — settings batch 2 UI wiring.
 *
 * Renders each affected settings section through the real SettingsModal and
 * checks that all 12 new controls appear in the issue's section, start at the
 * documented default and persist user changes under the exact geode.* keys.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { setLocale } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makePluginManager(): PluginManager {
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
  clearSettingsSection();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  localStorage.clear();
});

async function renderSection(section: string) {
  act(() => root?.unmount());
  host?.remove();
  clearSettingsSection();
  requestSettingsSection(section);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: makePluginManager(),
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

function el(testid: string): HTMLElement {
  const found = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return found;
}

async function click(testid: string) {
  await act(async () => {
    el(testid).click();
  });
}

async function setInput(testid: string, value: string, event = "input") {
  const input = el(testid);
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event(event, { bubbles: true }));
  });
}

describe("settings batch 2 — UI wiring (#405)", () => {
  it("editor: HTML paste and remembered cursor", async () => {
    await renderSection("editor");
    expect(el("settings-paste-html-as-syntax-toggle").getAttribute("aria-checked")).toBe("false");
    expect(el("settings-remember-cursor-per-file-toggle").getAttribute("aria-checked")).toBe("true");

    await click("settings-paste-html-as-syntax-toggle");
    expect(localStorage.getItem("geode.pasteHtmlAsSyntax")).toBe("true");
    await click("settings-remember-cursor-per-file-toggle");
    expect(localStorage.getItem("geode.rememberCursorPerFile")).toBe("false");
  });

  it("appearance: body line height slider", async () => {
    await renderSection("appearance");
    expect((el("settings-editor-line-height") as HTMLInputElement).value).toBe("1.65");
    expect(el("settings-editor-line-height-value").textContent).toBe("1.65");
    await setInput("settings-editor-line-height", "1.9");
    expect(localStorage.getItem("geode.editorLineHeight")).toBe("1.9");
    expect(el("settings-editor-line-height-value").textContent).toBe("1.90");
  });

  it("daily notes: file extension select", async () => {
    await renderSection("daily-notes");
    expect((el("settings-daily-extension") as HTMLSelectElement).value).toBe(".md");
    await setInput("settings-daily-extension", ".adoc", "change");
    expect(localStorage.getItem("geode.dailyNoteExtension")).toBe(".adoc");
  });

  it("files & links: preserve internal links in exports + quick capture folder", async () => {
    await renderSection("files-and-links");
    expect(el("settings-export-preserve-internal-links-toggle").getAttribute("aria-checked")).toBe("false");
    await click("settings-export-preserve-internal-links-toggle");
    expect(localStorage.getItem("geode.exportPreserveInternalLinks")).toBe("true");

    /* Quick Capture folder row lives in files-and-links, unified with PR #592. */
    expect((el("settings-quick-capture-folder") as HTMLInputElement).value).toBe("00 Inbox");
    await setInput("settings-quick-capture-folder", "Quick Notes");
    expect(localStorage.getItem("geode.quickCaptureFolder")).toBe("Quick Notes");
  });

  it("plugins: capability denial log cap", async () => {
    await renderSection("plugins");
    expect((el("settings-plugin-denial-log-max") as HTMLInputElement).value).toBe("200");
    await setInput("settings-plugin-denial-log-max", "300");
    expect(localStorage.getItem("geode.pluginDenialLogMax")).toBe("300");
  });

  it("keychain: idle auto-lock minutes", async () => {
    await renderSection("keychain");
    expect((el("settings-secret-idle-timeout") as HTMLInputElement).value).toBe("15");
    await setInput("settings-secret-idle-timeout", "30");
    expect(localStorage.getItem("geode.secretIdleTimeoutMinutes")).toBe("30");
  });

  it("backup: incremental chain and ZIP verification toggles", async () => {
    await renderSection("backup");
    expect(el("settings-backup-incremental-toggle").getAttribute("aria-checked")).toBe("false");
    expect(el("settings-backup-verify-zip-toggle").getAttribute("aria-checked")).toBe("false");
    await click("settings-backup-incremental-toggle");
    expect(localStorage.getItem("geode.backupIncremental")).toBe("true");
    await click("settings-backup-verify-zip-toggle");
    expect(localStorage.getItem("geode.backupVerifyZip")).toBe("true");
  });

  it("startup: large-note warning threshold and index progress toggle", async () => {
    await renderSection("startup");
    expect((el("settings-large-note-editor-warn-kb") as HTMLInputElement).value).toBe("1024");
    expect(el("settings-index-progress-status-bar-toggle").getAttribute("aria-checked")).toBe("true");
    await setInput("settings-large-note-editor-warn-kb", "2048");
    expect(localStorage.getItem("geode.largeNoteEditorWarnKb")).toBe("2048");
    await click("settings-index-progress-status-bar-toggle");
    expect(localStorage.getItem("geode.indexProgressInStatusBar")).toBe("false");
  });
});
