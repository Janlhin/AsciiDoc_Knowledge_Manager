// @vitest-environment jsdom
/**
 * Issue #482 side item — workspace layout diff.
 *
 * Before a saved workspace layout is applied, the current tab set is compared
 * with the incoming one; tabs that the incoming layout does not keep would be
 * closed. The workspaces modal warns "will close your current N tabs" and only
 * applies the layout after confirmation.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { EventBus } from "@core/events";
import { setLocale } from "@core/i18n";
import { allTabs } from "@core/workspace/layout";
import { WorkspaceBase } from "@core/workspace/WorkspaceBase";
import { layoutLoadImpact, workspacesStore } from "@core/workspaces";
import { WorkspacesModal } from "@features/workspaces/WorkspacesModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type TabSpec = string | { view: "graph" | "outline" | "backlinks" | "docaudit" };

function leafLayout(specs: TabSpec[]) {
  const tabs = specs.map((spec, i) =>
    typeof spec === "string"
      ? { id: `tab-${i}`, viewType: "markdown", filePath: spec, mode: "source", title: spec }
      : { id: `tab-${i}`, viewType: spec.view, filePath: null, mode: "source", title: spec.view },
  );
  return { root: { kind: "leaf", id: "pane-1", tabs, activeTabId: tabs[0]?.id ?? null } };
}

describe("layoutLoadImpact", () => {
  it("counts current tabs that the incoming layout would close and new ones it opens", () => {
    const impact = layoutLoadImpact(
      leafLayout(["a.md", "b.md", "c.md"]),
      leafLayout(["a.md", "d.md"]),
    );
    expect(impact.currentTabs).toBe(3);
    expect(impact.incomingTabs).toBe(2);
    expect(impact.closingTabs).toBe(2);
    expect(impact.closingKeys).toEqual(["file:b.md", "file:c.md"]);
    expect(impact.openingTabs).toBe(1);
  });

  it("reports zero closings for an identical layout", () => {
    const layout = leafLayout(["a.md", "b.md"]);
    expect(layoutLoadImpact(layout, layout)).toMatchObject({
      currentTabs: 2,
      incomingTabs: 2,
      closingTabs: 0,
      openingTabs: 0,
    });
  });

  it("handles empty, missing or malformed inputs without throwing", () => {
    const current = leafLayout(["a.md", "b.md"]);
    expect(layoutLoadImpact(current, null)).toMatchObject({ currentTabs: 2, incomingTabs: 0, closingTabs: 2 });
    expect(layoutLoadImpact(current, {})).toMatchObject({ closingTabs: 2, incomingTabs: 0 });
    expect(layoutLoadImpact(current, "garbage")).toMatchObject({ closingTabs: 2, incomingTabs: 0 });
    expect(layoutLoadImpact(null, current)).toMatchObject({ currentTabs: 0, closingTabs: 0, openingTabs: 2 });
    expect(layoutLoadImpact(leafLayout([]), current)).toMatchObject({ currentTabs: 0, closingTabs: 0 });
  });

  it("matches fileless view tabs by view type and handles duplicates as a multiset", () => {
    expect(layoutLoadImpact(leafLayout([{ view: "graph" }]), leafLayout([{ view: "graph" }])).closingTabs).toBe(0);
    const dup = layoutLoadImpact(leafLayout(["a.md", "a.md"]), leafLayout(["a.md"]));
    expect(dup.closingTabs).toBe(1);
    expect(dup.closingKeys).toEqual(["file:a.md"]);
  });

  it("reads tabs across nested split panes", () => {
    const split = {
      root: {
        kind: "split",
        id: "pane-root",
        direction: "row",
        children: [leafLayout(["a.md"]).root, leafLayout(["b.md", "c.md"]).root],
        sizes: [0.5, 0.5],
      },
    };
    const impact = layoutLoadImpact(split, leafLayout(["a.md"]));
    expect(impact.currentTabs).toBe(3);
    expect(impact.closingTabs).toBe(2);
  });
});

describe("WorkspacesModal load confirmation (#482)", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let workspace: WorkspaceBase;
  let confirmMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    setLocale("en");
    workspacesStore.set({});
    workspace = new WorkspaceBase(new EventBus());
    confirmMock = vi.fn(() => false);
    vi.stubGlobal("confirm", confirmMock);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    workspacesStore.set({});
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function renderModal(): Promise<void> {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const app = { workspace, vault: { fileExists: () => true } } as never;
    await act(async () => {
      root!.render(
        createElement(AppContext.Provider, { value: app }, createElement(WorkspacesModal)),
      );
    });
  }

  async function clickLoad(): Promise<void> {
    const btn = host?.querySelector('[data-testid="workspaces-load"]');
    if (!(btn instanceof HTMLElement)) throw new Error("missing workspaces-load");
    await act(async () => {
      btn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("warns before closing open tabs and cancels when declined", async () => {
    workspace.applyLayout(leafLayout(["a.md", "b.md", "c.md"]), () => true);
    workspacesStore.set({ target: leafLayout(["a.md", "d.md"]) });
    const closeSpy = vi.spyOn(workspace, "closeModal");
    await renderModal();

    await clickLoad();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    // Browser `window.confirm` only receives the message; Tauri also gets the title.
    const [message] = confirmMock.mock.calls[0] as [string];
    expect(message).toContain("2");
    expect(message).toMatch(/close/i);
    // Declined: layout untouched, modal stays open.
    expect(allTabs(workspace.state.get().root).map((t) => t.filePath)).toEqual(["a.md", "b.md", "c.md"]);
    expect(closeSpy).not.toHaveBeenCalled();

    // Accepted: the layout is applied and the modal closes.
    confirmMock.mockReturnValue(true);
    await clickLoad();
    expect(allTabs(workspace.state.get().root).map((t) => t.filePath)).toEqual(["a.md", "d.md"]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("loads without prompting when the incoming layout closes nothing", async () => {
    workspace.applyLayout(leafLayout(["a.md"]), () => true);
    workspacesStore.set({ superset: leafLayout(["a.md", "b.md"]) });
    await renderModal();

    await clickLoad();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(allTabs(workspace.state.get().root).map((t) => t.filePath)).toEqual(["a.md", "b.md"]);
  });
});
