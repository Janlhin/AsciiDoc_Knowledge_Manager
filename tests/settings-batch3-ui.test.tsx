// @vitest-environment jsdom
/**
 * Issue #482 — every new setting renders in the section named by the issue's
 * table, and its control writes through to the persisted `adkm.*` key.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { EventBus } from "@core/events";
import { setLocale } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { WorkspaceBase } from "@core/workspace/WorkspaceBase";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";
import * as batch3 from "@core/settingsBatch3";
import { BUILTIN_PLUGINS } from "../src/plugins";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let workspace: WorkspaceBase;

async function makePluginManager(ws: WorkspaceBase): Promise<PluginManager> {
  const commands = { register: () => () => {}, list: () => [] };
  const app = {
    vault: { remove: vi.fn(async () => {}) },
    commands,
    events: { on: () => () => {} },
    metadata: { revision: new Store(0) },
    workspace: ws,
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  for (const plugin of BUILTIN_PLUGINS) {
    await manager.register(plugin, "builtin");
  }
  return manager;
}

async function renderSettings(section: string) {
  clearSettingsSection();
  requestSettingsSection(section);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: await makePluginManager(workspace),
    vault: { vaultName: "TestVault", getVaultPath: () => null, fileExists: () => true },
    commands: { revision: new Store(0), list: () => [], execute: vi.fn(async () => {}) },
    workspace: {
      closeModal: vi.fn(),
      state: workspace.state,
      propertiesInDocument: new Store("visible"),
      setTheme: vi.fn(),
      setFontSize: vi.fn(),
      setPropertiesInDocument: vi.fn(),
      toggleRightSidebar: () => workspace.toggleRightSidebar(),
      setRightPanel: (id: string) => workspace.setRightPanel(id as never),
    },
    metadata: { revision: new Store(0) },
    obsidianLoadReport: new Store([]),
    obsidianCss: {
      state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }),
    },
  } as never;
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
  });
}

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

async function click(testid: string) {
  await act(async () => {
    query(testid).click();
    await Promise.resolve();
  });
}

async function typeInto(testid: string, value: string) {
  const input = query(testid) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function blur(testid: string) {
  const input = query(testid);
  await act(async () => {
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

/** Reset the module-level stores to their documented defaults. */
function resetStores() {
  batch3.setReviewDueField("review_due");
  batch3.setReviewMaxPerDay(20);
  batch3.setSnippetFolder("snippets");
  batch3.setSearchConfirmBatchSize(10);
  batch3.setAttachmentDedupeByHash(true);
  batch3.setFocusAutoHideSidebars(true);
  batch3.setWorkspaceStartupTemplate("");
  batch3.setAsciidoctorRespectHeaderAttributes(false);
  batch3.setAiApplyRequireDiff(true);
  batch3.setCompatGapLogLimit(200);
  localStorage.clear();
}

beforeEach(() => {
  localStorage.clear();
  resetStores();
  setLocale("en");
  vi.stubGlobal("confirm", vi.fn(() => true));
  workspace = new WorkspaceBase(new EventBus());
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  localStorage.clear();
  resetStores();
  vi.unstubAllGlobals();
});

async function closeModal() {
  await act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
}

describe("issue #482 settings UI — controls live in the sections from the issue table", () => {
  it("editor: review due field + daily cap", async () => {
    await renderSettings("editor");
    expect((query("settings-review-due-field") as HTMLInputElement).value).toBe("review_due");
    expect((query("settings-review-max-per-day") as HTMLInputElement).value).toBe("20");

    await typeInto("settings-review-due-field", "SR-Due");
    await blur("settings-review-due-field");
    expect(localStorage.getItem("adkm.review.dueField")).toBe("SR-Due");
    expect(batch3.reviewDueField.get()).toBe("SR-Due");

    await typeInto("settings-review-max-per-day", "5");
    await blur("settings-review-max-per-day");
    expect(localStorage.getItem("adkm.review.maxPerDay")).toBe("5");
    expect(batch3.reviewMaxPerDay.get()).toBe(5);

    // Invalid due field falls back to the default instead of persisting junk.
    await typeInto("settings-review-due-field", "bad value");
    await blur("settings-review-due-field");
    expect(localStorage.getItem("adkm.review.dueField")).toBe("review_due");

    await closeModal();
  });

  it("templates: snippet folder", async () => {
    await renderSettings("templates");
    expect((query("settings-snippet-folder") as HTMLInputElement).value).toBe("snippets");
    await typeInto("settings-snippet-folder", "library/snips");
    expect(localStorage.getItem("adkm.snippets.folder")).toBe("library/snips");
    expect(batch3.snippetFolder.get()).toBe("library/snips");
    await closeModal();
  });

  it("files-and-links: batch confirm threshold + attachment dedupe", async () => {
    await renderSettings("files-and-links");
    expect((query("settings-search-confirm-batch-size") as HTMLInputElement).value).toBe("10");
    const dedupe = query("settings-attachment-dedupe-toggle");
    expect(dedupe.getAttribute("aria-checked")).toBe("true");

    await typeInto("settings-search-confirm-batch-size", "25");
    await blur("settings-search-confirm-batch-size");
    expect(localStorage.getItem("adkm.search.confirmBatchSize")).toBe("25");

    await click("settings-attachment-dedupe-toggle");
    expect(query("settings-attachment-dedupe-toggle").getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem("adkm.attachments.dedupeByHash")).toBe("false");
    expect(batch3.attachmentDedupeByHash.get()).toBe(false);
    await closeModal();
  });

  it("appearance: focus mode auto-hide sidebars", async () => {
    await renderSettings("appearance");
    expect(query("settings-focus-auto-hide-sidebars").getAttribute("aria-checked")).toBe("true");
    await click("settings-focus-auto-hide-sidebars");
    expect(query("settings-focus-auto-hide-sidebars").getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem("adkm.focus.autoHideSidebars")).toBe("false");
    expect(batch3.focusAutoHideSidebars.get()).toBe(false);
    await closeModal();
  });

  it("startup: workspace startup template", async () => {
    await renderSettings("startup");
    expect((query("settings-startup-template") as HTMLInputElement).value).toBe("");
    await typeInto("settings-startup-template", "writing");
    expect(localStorage.getItem("adkm.workspace.startupTemplate")).toBe("writing");
    expect(batch3.workspaceStartupTemplate.get()).toBe("writing");
    await closeModal();
  });

  it("page-preview: respect document header attributes", async () => {
    await renderSettings("page-preview");
    expect(query("settings-asciidoctor-respect-header-toggle").getAttribute("aria-checked")).toBe("false");
    await click("settings-asciidoctor-respect-header-toggle");
    expect(query("settings-asciidoctor-respect-header-toggle").getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem("adkm.asciidoctor.respectHeaderAttributes")).toBe("true");
    expect(batch3.asciidoctorRespectHeaderAttributes.get()).toBe(true);
    await closeModal();
  });

  it("ai: require line diff before applying suggestions", async () => {
    await renderSettings("ai");
    expect(query("settings-ai-apply-require-diff-toggle").getAttribute("aria-checked")).toBe("true");
    await click("settings-ai-apply-require-diff-toggle");
    expect(query("settings-ai-apply-require-diff-toggle").getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem("adkm.ai.applyRequireDiff")).toBe("false");
    expect(batch3.aiApplyRequireDiff.get()).toBe(false);
    await closeModal();
  });

  it("plugins: compat gap log capacity", async () => {
    await renderSettings("plugins");
    expect((query("settings-compat-gap-log-limit") as HTMLInputElement).value).toBe("200");
    await typeInto("settings-compat-gap-log-limit", "500");
    await blur("settings-compat-gap-log-limit");
    expect(localStorage.getItem("adkm.compat.gapLogLimit")).toBe("500");
    expect(batch3.compatGapLogLimit.get()).toBe(500);
    await closeModal();
  });
});
