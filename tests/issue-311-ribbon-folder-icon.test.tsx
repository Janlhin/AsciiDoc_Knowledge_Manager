// @vitest-environment jsdom
/**
 * Issue #311: the top-left ribbon "file explorer" entry inside the real App
 * must render the standard folder icon (not the stacked-files glyph), and keep
 * its active highlight + open/close toggle semantics.
 *
 * The existing ribbon-toggle test mounts the standalone Ribbon component, which
 * is not what App renders — this regression slipped through because of that gap,
 * so this test mounts App itself.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { setLocale } from "@core/i18n";
import { Store } from "@core/store";
import type { FileNode, FolderNode } from "@core/types";
import { defaultState } from "@core/workspace/layout";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
vi.mock("@core/indexer", () => ({ startSearchIndex: () => {} }));
vi.mock("@features/backlinks/BacklinksPanel", () => ({ BacklinksPanel: () => null }));
import { App } from "../src/app/App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FOLDER_PATH = "M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z";
const STACKED_FILES_PATH = "M15 2H9a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z";

function file(path: string): FileNode {
  const dot = path.lastIndexOf(".");
  return {
    kind: "file",
    path,
    name: path,
    basename: dot >= 0 ? path.slice(0, dot) : path,
    extension: dot >= 0 ? path.slice(dot + 1) : "",
  };
}

function makeApp() {
  const files = [file("note.md")];
  const tree: FolderNode = { kind: "folder", path: "", name: "Vault", children: files };
  const vaultTree = new Store<FolderNode | null>(tree);
  const commands = new CommandRegistry();
  const state = new Store(defaultState());
  const workspace = {
    state,
    setLeftPanel: (panel: string) => state.update((s) => ({ ...s, leftPanel: panel, leftSidebarOpen: true })),
    toggleLeftSidebar: () => state.update((s) => ({ ...s, leftSidebarOpen: !s.leftSidebarOpen })),
    revealInExplorer: new Store<string | null>(null),
    explorerFileAction: new Store<null>(null),
    getActiveFile: () => null,
    openFile: vi.fn(),
    flushAll: vi.fn(async () => {}),
    splitActivePane: vi.fn(),
    closeTab: vi.fn(),
  };
  return {
    state,
    app: {
      events: { on: () => () => {}, emit: () => {} },
      documents: { getConflict: () => null },
      vault: {
        tree: vaultTree,
        getVaultPath: () => null,
        vaultName: "Vault",
        adapter: { getVaultPath: () => null },
        getIndexableFiles: () => files,
        uniquePath: vi.fn(),
        create: vi.fn(),
        createBinary: vi.fn(),
        readBinary: vi.fn(),
        trash: vi.fn(async () => {}),
      },
      workspace,
      metadata: {
        revision: new Store(0),
        getParseError: () => undefined,
        getAttachmentMap: () => new Map<string, Set<string>>(),
        getOrphanedAttachments: () => [],
      },
      commands,
      plugins: {
        statusBarItems: new Store([]),
        statusBarElements: new Store([]),
        ribbonItems: new Store([]),
        sidebarPanels: new Store([]),
        revision: new Store(0),
        collectFileMenu: () => [],
        collectFilesMenu: () => [],
        isEnabled: () => true,
      },
    },
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  setLocale("zh");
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
});

async function mountApp(app: unknown): Promise<void> {
  mock.app = app;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<App />);
  });
}

function explorerButton(): HTMLButtonElement {
  const nav = host!.querySelector("nav.ribbon");
  expect(nav).not.toBeNull();
  const btn = nav!.querySelector("button.ribbon-btn") as HTMLButtonElement | null;
  expect(btn).not.toBeNull();
  return btn!;
}

describe("issue #311 — ribbon explorer entry icon in App", () => {
  it("renders the standard folder icon, not the stacked-files glyph", async () => {
    const { app } = makeApp();
    await mountApp(app);
    const btn = explorerButton();
    expect(btn.title).toBe("文件列表");
    const paths = Array.from(btn.querySelectorAll("path")).map((p) => p.getAttribute("d"));
    expect(paths).toContain(FOLDER_PATH);
    expect(paths).not.toContain(STACKED_FILES_PATH);
  });

  it("keeps active highlight and open/close toggle semantics", async () => {
    const { app, state } = makeApp();
    await mountApp(app);
    const btn = explorerButton();
    expect(state.get().leftSidebarOpen).toBe(true);
    expect(btn.classList.contains("is-active")).toBe(true);

    await act(async () => {
      btn.click();
    });
    expect(state.get().leftSidebarOpen).toBe(false);
    expect(btn.classList.contains("is-active")).toBe(false);

    await act(async () => {
      btn.click();
    });
    expect(state.get().leftSidebarOpen).toBe(true);
    expect(state.get().leftPanel).toBe("explorer");
    expect(btn.classList.contains("is-active")).toBe(true);
  });
});
