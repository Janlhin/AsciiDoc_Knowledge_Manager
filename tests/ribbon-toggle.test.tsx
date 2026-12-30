// @vitest-environment jsdom
/**
 * Ribbon button behaviour: right-panel toggle semantics and top-left folder icon.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { I18nKey } from "@core/i18n";
import { Store, useStore } from "@core/store";
import type { WorkspaceState } from "@core/types";
import { Ribbon, type RibbonWorkspaceActions } from "../src/app/Ribbon";
import { resolveRightPanel } from "../src/app/rightPanelRegistry";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FOLDER_PATH = "M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z";
const STACKED_FILES_PATH = "M15 2H9a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z";

function state(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    root: { kind: "leaf", id: "leaf-1", tabs: [], activeTabId: null },
    activePaneId: "leaf-1",
    leftPanel: "explorer",
    rightPanel: "backlinks",
    leftSidebarOpen: true,
    rightSidebarOpen: false,
    leftWidth: 270,
    rightWidth: 290,
    modal: null,
    theme: "system",
    fontSize: 16,
    ...overrides,
  };
}

function mountRibbon(initial: WorkspaceState) {
  const store = new Store<WorkspaceState>(initial);
  const workspace: RibbonWorkspaceActions = {
    setLeftPanel: (panel) => store.update((s) => ({ ...s, leftPanel: panel, leftSidebarOpen: true })),
    toggleLeftSidebar: () => store.update((s) => ({ ...s, leftSidebarOpen: !s.leftSidebarOpen })),
    setRightPanel: (panel) => store.update((s) => ({ ...s, rightPanel: panel, rightSidebarOpen: true })),
    toggleRightSidebar: () => store.update((s) => ({ ...s, rightSidebarOpen: !s.rightSidebarOpen })),
    openGraph: vi.fn(),
    openGpuGraph: vi.fn(),
    openModal: vi.fn(),
    toggleTheme: vi.fn(),
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);

  function Harness() {
    const ws = useStore(store);
    const effectiveRight = resolveRightPanel(ws.rightPanel, [], () => true);
    return (
      <Ribbon
        t={(key: I18nKey) => key}
        ws={ws}
        effectiveLeft={ws.leftPanel}
        effectiveRight={effectiveRight}
        explorerEnabled={true}
        searchEnabled={true}
        bookmarksEnabled={true}
        graphAvailable={false}
        rightPanelAvailable={() => true}
        leftPanels={[]}
        ribbonItems={[]}
        workspace={workspace}
      />
    );
  }

  return {
    host,
    store,
    workspace,
    async render() {
      await act(async () => {
        root.render(<Harness />);
      });
    },
    async click(testid: string) {
      const el = host.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement | null;
      if (!el) throw new Error(`missing ${testid}`);
      await act(async () => {
        el.click();
      });
    },
    button(testid: string): HTMLButtonElement {
      const el = host.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement | null;
      if (!el) throw new Error(`missing ${testid}`);
      return el;
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

const mounted: Array<ReturnType<typeof mountRibbon>> = [];
function mount(initial: WorkspaceState) {
  const h = mountRibbon(initial);
  mounted.push(h);
  return h;
}

afterEach(async () => {
  while (mounted.length > 0) {
    await mounted.pop()?.unmount();
  }
});

describe("ribbon right-panel toggle", () => {
  it("opens, closes on the second click, and reopens on the third click", async () => {
    const h = mount(state());
    await h.render();
    const btn = h.button("ribbon-syntax-guide");
    expect(btn.classList.contains("is-active")).toBe(false);
    expect(h.store.get().rightSidebarOpen).toBe(false);

    await h.click("ribbon-syntax-guide");
    expect(h.store.get().rightSidebarOpen).toBe(true);
    expect(h.store.get().rightPanel).toBe("syntax-guide");
    expect(btn.classList.contains("is-active")).toBe(true);

    await h.click("ribbon-syntax-guide");
    expect(h.store.get().rightSidebarOpen).toBe(false);
    expect(h.store.get().rightPanel).toBe("syntax-guide");
    expect(btn.classList.contains("is-active")).toBe(false);

    await h.click("ribbon-syntax-guide");
    expect(h.store.get().rightSidebarOpen).toBe(true);
    expect(h.store.get().rightPanel).toBe("syntax-guide");
    expect(btn.classList.contains("is-active")).toBe(true);
  });

  it("switches from another right panel to the syntax guide without closing first", async () => {
    const h = mount(state({ rightPanel: "outline", rightSidebarOpen: true }));
    await h.render();
    const setRightPanel = vi.spyOn(h.workspace, "setRightPanel");
    const toggleRightSidebar = vi.spyOn(h.workspace, "toggleRightSidebar");

    await h.click("ribbon-syntax-guide");

    expect(setRightPanel).toHaveBeenCalledExactlyOnceWith("syntax-guide");
    expect(toggleRightSidebar).not.toHaveBeenCalled();
    expect(h.store.get().rightSidebarOpen).toBe(true);
    expect(h.store.get().rightPanel).toBe("syntax-guide");
    expect(h.button("ribbon-syntax-guide").classList.contains("is-active")).toBe(true);
  });

  it("opens and closes the read-aloud ribbon entry with the same toggle semantics", async () => {
    const h = mount(state());
    await h.render();
    const btn = h.button("ribbon-tts");
    expect(btn.classList.contains("is-active")).toBe(false);

    await h.click("ribbon-tts");
    expect(h.store.get().rightPanel).toBe("tts");
    expect(h.store.get().rightSidebarOpen).toBe(true);
    expect(btn.classList.contains("is-active")).toBe(true);

    await h.click("ribbon-tts");
    expect(h.store.get().rightSidebarOpen).toBe(false);
    expect(btn.classList.contains("is-active")).toBe(false);

    await h.click("ribbon-tts");
    expect(h.store.get().rightSidebarOpen).toBe(true);
    expect(btn.classList.contains("is-active")).toBe(true);
  });

  it("uses the standard folder icon for the top-left explorer entry and keeps its toggle", async () => {
    const h = mount(state());
    await h.render();
    const explorer = h.host.querySelector('button[title="app.ribbonExplorer"]');
    if (!(explorer instanceof HTMLButtonElement)) throw new Error("missing explorer button");
    const paths = Array.from(explorer.querySelectorAll("path")).map((p) => p.getAttribute("d"));
    expect(paths).toContain(FOLDER_PATH);
    expect(paths).not.toContain(STACKED_FILES_PATH);

    expect(explorer.classList.contains("is-active")).toBe(true);
    await act(async () => {
      explorer.click();
    });
    expect(h.store.get().leftSidebarOpen).toBe(false);
    expect(explorer.classList.contains("is-active")).toBe(false);

    await act(async () => {
      explorer.click();
    });
    expect(h.store.get().leftSidebarOpen).toBe(true);
    expect(explorer.classList.contains("is-active")).toBe(true);
  });
});
