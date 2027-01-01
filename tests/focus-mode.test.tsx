// @vitest-environment jsdom
/**
 * Issue #475 — focus writing mode (专注写作模式).
 *
 * `app:toggle-focus-mode` is an IN-MEMORY overlay: it
 * hides the ribbon, both sidebars, the tab title bars and the status bar, and
 * enforces the readable column width. Toggling again or pressing Esc restores
 * the exact prior layout. The overlay must NEVER write the persisted
 * appearance settings (`showRibbon` / `showStatusBar` / `showTabTitleBar` /
 * sidebars) or the persisted workspace snapshot — so nothing about focus mode
 * survives a crash/restart, which naturally lands back in normal mode.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exitFocusMode,
  focusAutoHideSidebars,
  focusMode,
  FOCUS_AUTO_HIDE_SIDEBARS_KEY,
  readableLineLength,
  readableLineWidth,
  setFocusAutoHideSidebars,
  setFocusMode,
  setReadableLineLength,
  setReadableLineWidth,
  setShowRibbon,
  setShowStatusBar,
  setShowTabTitleBar,
  showRibbon,
  showStatusBar,
  showTabTitleBar,
  toggleFocusMode,
} from "@core/appearance";
import { CommandRegistry, getCommandName } from "@core/commands";
import { EventBus } from "@core/events";
import { setLocale } from "@core/i18n";
import { Store } from "@core/store";
import type { FolderNode } from "@core/types";
import { Workspace } from "@core/workspace";
import { SETTING_ROW_INDEX } from "@features/settings/settingsSearch";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
vi.mock("@core/indexer", () => ({ startSearchIndex: () => {} }));
vi.mock("@features/backlinks/BacklinksPanel", () => ({ BacklinksPanel: () => null }));
vi.mock("@features/explorer/Explorer", () => ({ Explorer: () => null }));
vi.mock("@features/search/SearchPanel", () => ({ SearchPanel: () => null }));
import { App } from "../src/app/App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Chrome {
  ribbon: boolean;
  leftSidebar: boolean;
  rightSidebar: boolean;
  tabBar: boolean;
  statusBar: boolean;
}

const ALL_ON: Chrome = {
  ribbon: true,
  leftSidebar: true,
  rightSidebar: true,
  tabBar: true,
  statusBar: true,
};

const ALL_OFF: Chrome = {
  ribbon: false,
  leftSidebar: false,
  rightSidebar: false,
  tabBar: false,
  statusBar: false,
};

function makeApp() {
  const events = new EventBus();
  const workspace = new Workspace(events);
  const commands = new CommandRegistry();
  const tree: FolderNode = { kind: "folder", path: "", name: "Vault", children: [] };
  const app = {
    events,
    documents: { getConflict: () => null },
    vault: {
      tree: new Store<FolderNode | null>(tree),
      vaultName: "Vault",
      getVaultPath: () => null,
      isOpen: true,
      getIndexableFiles: () => [] as string[],
      uniquePath: vi.fn(() => "Untitled.md"),
      create: vi.fn(async () => {}),
    },
    workspace,
    metadata: {
      revision: new Store(0),
      getParseError: () => undefined,
      getAttachmentMap: () => new Map(),
      getOrphanedAttachments: () => [],
    },
    commands,
    plugins: {
      statusBarItems: new Store(new Map<string, string>()),
      statusBarElements: new Store([]),
      ribbonItems: new Store([]),
      sidebarPanels: new Store([]),
      revision: new Store(0),
      isEnabled: () => true,
      list: () => [],
      collectFileMenu: () => [],
      collectFilesMenu: () => [],
    },
  };
  return { app, workspace, commands };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mountApp(app: unknown): Promise<void> {
  mock.app = app;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<App />);
  });
}

function visibleChrome(): Chrome {
  return {
    ribbon: host!.querySelector(".ribbon") !== null,
    leftSidebar: host!.querySelector('[data-testid="left-sidebar"]') !== null,
    rightSidebar: host!.querySelector('[data-testid="right-sidebar"]') !== null,
    tabBar: host!.querySelector(".tab-bar") !== null,
    statusBar: host!.querySelector('[data-testid="status-bar"]') !== null,
  };
}

function readableVar(): string {
  return document.documentElement.style.getPropertyValue("--readable-line-width");
}

function storageSnapshot(): Record<string, string | null> {
  return Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]));
}

async function runCommand(commands: CommandRegistry, id: string): Promise<void> {
  await act(async () => {
    commands.execute(id);
  });
}

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
  // Known baseline: every chrome preference is ON and the readable column is default.
  setShowRibbon(true);
  setShowStatusBar(true);
  setShowTabTitleBar(true);
  setReadableLineLength(true);
  setReadableLineWidth(70);
  setFocusAutoHideSidebars(true);
  exitFocusMode();
  localStorage.clear();
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  if (typeof CSS === "undefined") (globalThis as { CSS?: unknown }).CSS = {};
  if (!("escape" in CSS)) Object.assign(CSS, { escape: (s: string) => s });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
  document.documentElement.style.cssText = "";
});

describe("issue #475 — focus writing mode overlay", () => {
  it("registers app:toggle-focus-mode without a default hotkey (Mod+Shift+F belongs to app:show-search)", async () => {
    const { app, commands } = makeApp();
    await mountApp(app);
    const cmd = commands.list().find((c) => c.id === "app:toggle-focus-mode");
    expect(cmd).toBeDefined();
    expect(cmd?.hotkey).toBeUndefined();
    expect(getCommandName(cmd!)).toBe("Toggle focus mode");
  });

  it("hides ribbon / both sidebars / tab bar / status bar and restores them on the second trigger", async () => {
    setReadableLineLength(false); // the user's own reading-column toggle is OFF
    const { app, workspace, commands } = makeApp();
    await mountApp(app);
    expect(visibleChrome()).toEqual(ALL_ON);
    expect(readableVar()).toBe("none");

    const stateBefore = workspace.state.get();
    const layoutBefore = JSON.stringify(workspace.captureLayout());
    const storageBefore = storageSnapshot();

    await runCommand(commands, "app:toggle-focus-mode");

    expect(focusMode.get()).toBe(true);
    expect(visibleChrome()).toEqual(ALL_OFF);
    // The overlay never rewrites the persisted appearance preferences…
    expect(showRibbon.get()).toBe(true);
    expect(showStatusBar.get()).toBe(true);
    expect(showTabTitleBar.get()).toBe(true);
    expect(readableLineLength.get()).toBe(false);
    // …never touches the workspace state / snapshot (sidebars stay "open" underneath)…
    expect(workspace.state.get()).toBe(stateBefore);
    expect(workspace.state.get().leftSidebarOpen).toBe(true);
    expect(workspace.state.get().rightSidebarOpen).toBe(true);
    expect(JSON.stringify(workspace.captureLayout())).toBe(layoutBefore);
    // …and writes nothing to storage (no persistence key appears or changes).
    expect(storageSnapshot()).toEqual(storageBefore);
    // Focus mode enforces the readable column width even with the toggle OFF.
    expect(readableVar()).toBe(`${readableLineWidth.get()}em`);

    await runCommand(commands, "app:toggle-focus-mode");

    expect(focusMode.get()).toBe(false);
    expect(visibleChrome()).toEqual(ALL_ON);
    expect(workspace.state.get()).toBe(stateBefore);
    expect(storageSnapshot()).toEqual(storageBefore);
    // Exiting restores the user's own reading-column preference (OFF → none).
    expect(readableVar()).toBe("none");
  });

  it("exits on Esc and restores the exact prior layout", async () => {
    const { app, commands } = makeApp();
    await mountApp(app);
    await runCommand(commands, "app:toggle-focus-mode");
    expect(visibleChrome()).toEqual(ALL_OFF);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(focusMode.get()).toBe(false);
    expect(visibleChrome()).toEqual(ALL_ON);
  });

  it("keeps both sidebars visible in focus mode when adkm.focus.autoHideSidebars is off", async () => {
    setFocusAutoHideSidebars(false);
    expect(focusAutoHideSidebars.get()).toBe(false);
    expect(localStorage.getItem(FOCUS_AUTO_HIDE_SIDEBARS_KEY)).toBe("false");
    const { app, commands } = makeApp();
    await mountApp(app);

    await runCommand(commands, "app:toggle-focus-mode");

    expect(visibleChrome()).toEqual({
      ribbon: false,
      leftSidebar: true,
      rightSidebar: true,
      tabBar: false,
      statusBar: false,
    });

    await act(async () => {
      toggleFocusMode();
    });
    expect(visibleChrome()).toEqual(ALL_ON);
  });

  it("defaults adkm.focus.autoHideSidebars to true and persists an explicit opt-out", async () => {
    expect(FOCUS_AUTO_HIDE_SIDEBARS_KEY).toBe("adkm.focus.autoHideSidebars");
    vi.resetModules();
    const fresh = await import("@core/appearance");
    expect(fresh.focusAutoHideSidebars.get()).toBe(true);

    fresh.setFocusAutoHideSidebars(false);
    expect(localStorage.getItem("adkm.focus.autoHideSidebars")).toBe("false");

    vi.resetModules();
    const reread = await import("@core/appearance");
    expect(reread.focusAutoHideSidebars.get()).toBe(false);
  });

  it("keeps the focus flag in memory only: no storage write, a fresh module graph starts out of focus", async () => {
    expect(focusMode.get()).toBe(false);
    setFocusMode(true);
    expect(focusMode.get()).toBe(true);
    expect(Object.keys(localStorage)).toEqual([]);
    expect(localStorage.getItem("adkm.focusMode")).toBeNull();

    vi.resetModules();
    const fresh = await import("@core/appearance");
    expect(fresh.focusMode.get()).toBe(false);
  });

  it("enforces the readable column in focus mode and restores the user's toggle on exit", () => {
    expect(readableVar()).toBe("70em");

    // User had the readable toggle OFF.
    setReadableLineLength(false);
    expect(readableVar()).toBe("none");
    setFocusMode(true);
    expect(readableVar()).toBe("70em");
    // Changing the width while in focus mode still applies to the enforced column.
    setReadableLineWidth(52);
    expect(readableVar()).toBe("52em");
    setFocusMode(false);
    expect(readableVar()).toBe("none");

    // User has the readable toggle ON → exiting focus keeps their column.
    setReadableLineLength(true);
    expect(readableVar()).toBe("52em");
    setFocusMode(true);
    setFocusMode(false);
    expect(readableVar()).toBe("52em");
  });

  it("exposes the auto-hide-sidebars preference as an Appearance setting", () => {
    const row = SETTING_ROW_INDEX.find((r) => r.targetTestId === "settings-focus-auto-hide-sidebars");
    expect(row).toBeDefined();
    expect(row?.sectionId).toBe("appearance");
    expect(row?.nameKey).toBe("settings.focusAutoHideSidebars");
  });
});
