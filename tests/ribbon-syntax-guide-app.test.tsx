// @vitest-environment jsdom
/**
 * Issue #309: the left-ribbon "Syntax Guide" entry must toggle the right
 * sidebar (open → close → open) and switch from another panel in one click.
 *
 * Mounts the real shell (`App`) so the wiring between the ribbon, workspace
 * state and the right sidebar highlight is exercised end-to-end.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@core/i18n";
import { Store } from "@core/store";
import type { FolderNode, WorkspaceState } from "@core/types";
import { defaultState } from "@core/workspace/layout";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
vi.mock("@core/indexer", () => ({ startSearchIndex: () => {} }));
vi.mock("@features/backlinks/BacklinksPanel", () => ({ BacklinksPanel: () => null }));
vi.mock("@features/outline/OutlinePanel", () => ({ OutlinePanel: () => null }));
vi.mock("@features/syntaxGuide/SyntaxGuidePanel", () => ({ SyntaxGuidePanel: () => null }));
import { App } from "../src/app/App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(overrides: Partial<WorkspaceState> = {}) {
  const state = new Store<WorkspaceState>({ ...defaultState(), ...overrides });
  const tree: FolderNode = { kind: "folder", path: "", name: "Vault", children: [] };
  const vaultTree = new Store<FolderNode | null>(tree);
  const workspace = {
    state,
    revealInExplorer: new Store<string | null>(null),
    explorerFileAction: new Store<null>(null),
    getActiveFile: () => null,
    openFile: vi.fn(),
    flushAll: vi.fn(async () => {}),
    splitActivePane: vi.fn(),
    closeTab: vi.fn(),
    setLeftPanel: vi.fn((panel: string) => state.update((s) => ({ ...s, leftPanel: panel as never, leftSidebarOpen: true }))),
    toggleLeftSidebar: vi.fn(() => state.update((s) => ({ ...s, leftSidebarOpen: !s.leftSidebarOpen }))),
    setRightPanel: vi.fn((panel: string) => state.update((s) => ({ ...s, rightPanel: panel as never, rightSidebarOpen: true }))),
    toggleRightSidebar: vi.fn(() => state.update((s) => ({ ...s, rightSidebarOpen: !s.rightSidebarOpen }))),
    openModal: vi.fn(),
    toggleTheme: vi.fn(),
    openGraph: vi.fn(),
    openGpuGraph: vi.fn(),
  };
  return {
    app: {
      events: { on: () => () => {}, emit: () => {} },
      documents: { getConflict: () => null },
      vault: {
        tree: vaultTree,
        getVaultPath: () => null,
        vaultName: "Vault",
        adapter: { getVaultPath: () => null },
        getIndexableFiles: () => [],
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
        getAttachmentMap: () => new Map(),
        getOrphanedAttachments: () => [],
      },
      commands: { register: () => () => {}, handleKeydown: () => {} },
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
    state,
    workspace,
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(app: unknown): Promise<void> {
  mock.app = app;
  if (root) {
    await act(async () => root?.unmount());
    root = null;
    host?.remove();
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<App />);
  });
}

function button(testid: string): HTMLButtonElement {
  const el = host!.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement | null;
  if (!el) throw new Error(`missing ${testid}`);
  return el;
}

async function click(testid: string): Promise<void> {
  const el = button(testid);
  await act(async () => {
    el.click();
  });
}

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
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
});

describe("issue #309 — syntax guide ribbon toggle", () => {
  it("opens on the first click, closes on the second, and reopens on the third", async () => {
    const { app, state } = makeApp({ rightPanel: "backlinks", rightSidebarOpen: true });
    await mount(app);
    const btn = button("ribbon-syntax-guide");
    expect(btn.classList.contains("is-active")).toBe(false);

    await click("ribbon-syntax-guide");
    expect(state.get().rightSidebarOpen).toBe(true);
    expect(state.get().rightPanel).toBe("syntax-guide");
    expect(button("ribbon-syntax-guide").classList.contains("is-active")).toBe(true);

    await click("ribbon-syntax-guide");
    expect(state.get().rightSidebarOpen).toBe(false);
    expect(button("ribbon-syntax-guide").classList.contains("is-active")).toBe(false);

    await click("ribbon-syntax-guide");
    expect(state.get().rightSidebarOpen).toBe(true);
    expect(state.get().rightPanel).toBe("syntax-guide");
    expect(button("ribbon-syntax-guide").classList.contains("is-active")).toBe(true);
  });

  it("switches from another right panel to the syntax guide without closing first", async () => {
    const { app, state, workspace } = makeApp({ rightPanel: "outline", rightSidebarOpen: true });
    await mount(app);
    workspace.setRightPanel.mockClear();
    workspace.toggleRightSidebar.mockClear();

    await click("ribbon-syntax-guide");

    expect(workspace.setRightPanel).toHaveBeenCalledTimes(1);
    expect(workspace.setRightPanel).toHaveBeenCalledWith("syntax-guide");
    expect(workspace.toggleRightSidebar).not.toHaveBeenCalled();
    expect(state.get().rightSidebarOpen).toBe(true);
    expect(state.get().rightPanel).toBe("syntax-guide");
    expect(button("ribbon-syntax-guide").classList.contains("is-active")).toBe(true);
  });
});
