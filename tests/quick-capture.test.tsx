// @vitest-environment jsdom
/**
 * Issue #397 — global Quick Capture to `00 Inbox/YYYYMMDD-HHmmss.adoc`.
 *
 * Covers the setting (`geode.quickCaptureFolder`, validated via newNote.ts),
 * timestamped AsciiDoc creation with collision-safe uniquePath, independence
 * from daily/unique notes, append-only clipboard/selection capture, the
 * one-line input modal + hotkey, settings search index and i18n parity.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { CommandRegistry } from "@core/commands";
import { EventBus } from "@core/events";
import { setLocale, t } from "@core/i18n";
import { zhHant } from "@core/i18n/dict.zhHant";
import { setNewNoteFormat } from "@core/newNote";
import { PluginManager } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault, type Workspace } from "@core/vault";
import { dailyNotePath } from "@core/dailyNote";
import { uniqueNotePathPreview } from "@core/uniqueNote";
import {
  appendCaptureText,
  createQuickCapture,
  quickCaptureDraft,
  quickCaptureFolder,
  quickCapturePathPreview,
  quickCaptureStamp,
  resolveQuickCaptureFolder,
  setQuickCaptureFolder,
} from "@core/quickCapture";
import { registerQuickCaptureCommands } from "@features/palette/quickCaptureCommands";
import { QuickCaptureModal } from "@features/palette/QuickCapture";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SETTING_ROW_INDEX } from "@features/settings/settingsSearch";
import { SettingsModal } from "@features/settings/SettingsModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DATE = new Date(2026, 11, 31, 9, 5, 3);
const STAMP = "20261231-090503";
const DEFAULT_PATH = `00 Inbox/${STAMP}.adoc`;

async function freshVault(files: Record<string, string> = {}): Promise<Vault> {
  const vault = new Vault(new MemoryVaultAdapter(files), new EventBus());
  await vault.load();
  return vault;
}

function fakeWorkspace(modal: string | null = null): {
  workspace: Workspace;
  opened: string[];
  modals: Array<string>;
  state: Store<{ modal: string | null }>;
} {
  const opened: string[] = [];
  const modals: Array<string> = [];
  const state = new Store<{ modal: string | null }>({ modal });
  const workspace = {
    state,
    openFile: (path: string) => opened.push(path),
    openModal: (kind: string) => {
      modals.push(kind);
      state.set({ modal: kind });
    },
    closeModal: () => state.set({ modal: null }),
  } as unknown as Workspace;
  return { workspace, opened, modals, state };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function newHost(): HTMLDivElement {
  host = document.createElement("div");
  document.body.append(host);
  return host;
}

/** React 19 tracks the DOM value property; use the native setter so an `input`
 *  event is not deduped by React's value tracker. */
function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  localStorage.clear();
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
  quickCaptureDraft.set("");
  setQuickCaptureFolder("00 Inbox");
  localStorage.removeItem("geode.quickCaptureFolder");
  setNewNoteFormat(".adoc");
  setLocale("en");
});

describe("quick capture setting + naming (issue #397)", () => {
  it("defaults geode.quickCaptureFolder to '00 Inbox' and persists custom paths", () => {
    expect(quickCaptureFolder.get()).toBe("00 Inbox");
    expect(resolveQuickCaptureFolder()).toBe("00 Inbox");
    expect(localStorage.getItem("geode.quickCaptureFolder")).toBeNull();

    setQuickCaptureFolder("  /Inbox/Clips/  ");
    expect(resolveQuickCaptureFolder()).toBe("Inbox/Clips");
    expect(localStorage.getItem("geode.quickCaptureFolder")).toBe("  /Inbox/Clips/  ");
  });

  it("rejects unsafe/empty folder paths via newNote.ts validation", () => {
    for (const bad of ["", "/", "   ", "..", "../escape", "Inbox/../Out", ".hidden", "Inbox/.secret", "Inbox//Sub"]) {
      setQuickCaptureFolder(bad);
      expect(resolveQuickCaptureFolder(), `folder: ${bad}`).toBe("00 Inbox");
    }
  });

  it("formats YYYYMMDD-HHmmss .adoc paths distinct from daily and unique notes", () => {
    expect(quickCaptureStamp(DATE)).toBe(STAMP);
    expect(quickCapturePathPreview(DATE)).toBe(DEFAULT_PATH);

    setNewNoteFormat(".md");
    expect(quickCapturePathPreview(DATE)).toBe(DEFAULT_PATH);
    expect(dailyNotePath(DATE)).not.toBe(DEFAULT_PATH);
    expect(uniqueNotePathPreview(DATE)).not.toBe(DEFAULT_PATH);
  });
});

describe("createQuickCapture (issue #397)", () => {
  it("creates the folder + timestamped .adoc with text and opens it", async () => {
    const vault = await freshVault();
    const { workspace, opened } = fakeWorkspace();

    const path = await createQuickCapture(vault, workspace, DATE, "a sudden idea");
    expect(path).toBe(DEFAULT_PATH);
    expect(vault.fileExists(DEFAULT_PATH)).toBe(true);
    expect(await vault.read(DEFAULT_PATH)).toBe("a sudden idea\n");
    expect(opened).toEqual([DEFAULT_PATH]);
  });

  it("creates an empty note ready for editing when no text is supplied", async () => {
    const vault = await freshVault();
    const { workspace, opened } = fakeWorkspace();

    const path = await createQuickCapture(vault, workspace, DATE);
    expect(path).toBe(DEFAULT_PATH);
    expect(await vault.read(DEFAULT_PATH)).toBe("");
    expect(opened).toEqual([DEFAULT_PATH]);
  });

  it("honors a configured folder and never overwrites an existing note", async () => {
    setQuickCaptureFolder("Collected/Inbox");
    const vault = await freshVault({ "Collected/Inbox/20261231-090503.adoc": "EXISTING" });
    const { workspace, opened } = fakeWorkspace();

    const path = await createQuickCapture(vault, workspace, DATE, "NEW");
    expect(path).toBe("Collected/Inbox/20261231-090503 1.adoc");
    expect(await vault.read("Collected/Inbox/20261231-090503.adoc")).toBe("EXISTING");
    expect(await vault.read(path!)).toBe("NEW\n");
    expect(opened).toEqual([path]);
  });
});

describe("selection / clipboard append-only capture (issue #397)", () => {
  it("appendCaptureText appends without overwriting", () => {
    expect(appendCaptureText("", "first")).toBe("first");
    expect(appendCaptureText("first\n", "second")).toBe("first\nsecond");
    expect(appendCaptureText("first", "")).toBe("first");
  });

  it("registers non-conflicting commands, appends clipboard text and writes on Enter", async () => {
    const vault = await freshVault();
    const { workspace, opened, modals, state } = fakeWorkspace();
    const commands = new CommandRegistry();
    const app = { vault, workspace, commands } as unknown as Parameters<typeof registerQuickCaptureCommands>[0];
    registerQuickCaptureCommands(app);

    const cmd = commands.list().find((c) => c.id === "app:quick-capture");
    expect(cmd).toBeDefined();
    expect(cmd?.hotkey).toBe("Mod+Shift+C");
    expect(commands.findHotkeyConflicts("Mod+Shift+C", "app:quick-capture")).toEqual([]);

    commands.execute("app:quick-capture");
    expect(modals).toEqual(["quick-capture"]);
    expect(quickCaptureDraft.get()).toBe("");

    const readText = vi.fn(async () => "clip A");
    Object.defineProperty(navigator, "clipboard", { value: { readText }, configurable: true });
    await act(async () => {
      commands.execute("app:quick-capture-selection");
    });
    expect(readText).toHaveBeenCalledTimes(1);
    expect(quickCaptureDraft.get()).toBe("clip A");

    readText.mockResolvedValueOnce("clip B");
    await act(async () => {
      commands.execute("app:quick-capture-selection");
    });
    expect(quickCaptureDraft.get()).toBe("clip A\nclip B"); // append-only, never replaces

    root = createRoot(newHost());
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(QuickCaptureModal)));
    });
    const input = host!.querySelector('[data-testid="quick-capture-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("clip A\nclip B");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(state.get().modal).toBeNull();
    await vi.waitFor(() => expect(opened.length).toBe(1));
    const created = opened[0];
    expect(created).toMatch(/^00 Inbox\/\d{8}-\d{6}\.adoc$/);
    expect(vault.fileExists(created)).toBe(true);
    expect(await vault.read(created)).toBe("clip A\nclip B\n");
  });

  it("Escape closes the input without creating a file", async () => {
    quickCaptureDraft.set("discard me");
    const vault = await freshVault();
    const { workspace, state } = fakeWorkspace("quick-capture");
    const app = { vault, workspace, commands: new CommandRegistry() } as never;
    root = createRoot(newHost());
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(QuickCaptureModal)));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(state.get().modal).toBeNull();
    expect(vault.fileExists(DEFAULT_PATH)).toBe(false);
  });
});

describe("settings + i18n registration (issue #397)", () => {
  it("registers the folder control in the settings search index and renders it", async () => {
    const row = SETTING_ROW_INDEX.find((r) => r.targetTestId === "settings-quick-capture-folder");
    expect(row).toBeDefined();
    expect(row?.sectionId).toBe("files-and-links");

    clearSettingsSection();
    requestSettingsSection("files-and-links");
    const plugins = new PluginManager({
      vault: { remove: vi.fn(async () => {}) },
      commands: { register: () => () => {} },
      events: { on: () => () => {} },
      metadata: {},
      workspace: {},
      documents: {},
    } as never);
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
      obsidianCss: { state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }) },
    } as never;
    root = createRoot(newHost());
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
    });
    const input = host!.querySelector('[data-testid="settings-quick-capture-folder"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("00 Inbox");
    await act(async () => {
      setInputValue(input, "Capture");
    });
    expect(localStorage.getItem("geode.quickCaptureFolder")).toBe("Capture");
  });

  it("has en / zh / zh-Hant strings for the capture commands, modal and setting", () => {
    const keys = [
      "cmd.quickCapture",
      "cmd.quickCaptureSelection",
      "settings.quickCaptureFolder",
      "settings.quickCaptureDesc",
      "quickCapture.placeholder",
      "quickCapture.aria",
    ] as const;
    for (const key of keys) {
      expect(t(key), `en ${key}`).not.toBe(key);
      expect(zhHant[key], `zh-Hant ${key}`).toBeTruthy();
      expect(zhHant[key], `zh-Hant ${key}`).not.toBe(key);
    }
    setLocale("en");
  });
});

describe("restart persistence (isolated module load)", () => {
  it("restores a persisted folder on a fresh module load", async () => {
    localStorage.setItem("geode.quickCaptureFolder", "Inbox/Clips");
    vi.resetModules();
    const fresh = await import("@core/quickCapture");
    expect(fresh.quickCaptureFolder.get()).toBe("Inbox/Clips");
    expect(fresh.resolveQuickCaptureFolder()).toBe("Inbox/Clips");
    localStorage.clear();
    vi.resetModules();
  });
});
