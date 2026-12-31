// @vitest-environment jsdom
/**
 * #454: tab context / view-header "more options" menus must clamp their top by
 * the measured menu height (and cap their height in CSS) so bottom items stay
 * visible and reachable on short windows.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext, type GeodeApp } from "@app/AppContext";
import type { PaneLeaf } from "@core/types";
import { TabBar } from "../src/app/App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEAF: PaneLeaf = {
  kind: "leaf",
  id: "leaf-1",
  activeTabId: "tab-1",
  stacked: false,
  tabs: [{ id: "tab-1", title: "Note.adoc", filePath: "Note.adoc", viewType: "markdown", mode: "source" }],
};

function makeApp(): GeodeApp {
  return {
    workspace: {
      canTabNavigateBack: () => false,
      canTabNavigateForward: () => false,
      setActiveTab: vi.fn(),
      toggleTabPin: vi.fn(),
      closeTab: vi.fn(),
      closeOtherTabs: vi.fn(),
      closeTabsToRight: vi.fn(),
      closeAllTabs: vi.fn(),
      splitActivePane: vi.fn(),
      toggleStacked: vi.fn(),
      moveTab: vi.fn(),
    },
    commands: { list: () => [] },
  } as unknown as GeodeApp;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let measuredHeight = 560;
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

function setViewport(height: number): void {
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
}

beforeEach(() => {
  measuredHeight = 560;
  setViewport(900);
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get() {
      return this.classList?.contains("tab-context-menu") ? measuredHeight : 0;
    },
  });
  HTMLElement.prototype.getBoundingClientRect = function () {
    return {
      left: 0, top: 864, right: 24, bottom: 880, width: 24, height: 16,
      x: 0, y: 864, toJSON: () => ({}),
    } as DOMRect;
  };
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight);
  else delete (HTMLElement.prototype as { offsetHeight?: unknown }).offsetHeight;
  HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
});

async function renderTabBar(): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <AppContext.Provider value={makeApp()}>
        <TabBar leaf={LEAF} />
      </AppContext.Provider>,
    );
  });
}

function menuTop(menu: Element | null): number {
  expect(menu).not.toBeNull();
  const top = parseFloat((menu as HTMLElement).style.top);
  expect(Number.isNaN(top)).toBe(false);
  return top;
}

describe("tab context menu viewport clamping (#454)", () => {
  it("clamps view-options menu top using measured height instead of a fixed 380px", async () => {
    await renderTabBar();
    const more = host!.querySelector<HTMLButtonElement>("[data-testid='view-header-more-leaf-1']");
    expect(more).not.toBeNull();
    await act(async () => more!.click());

    const menu = host!.querySelector("[data-testid='view-options-menu']");
    const top = menuTop(menu);
    expect(top).toBe(900 - measuredHeight - 8);
    expect(top + measuredHeight).toBeLessThanOrEqual(window.innerHeight);
    expect(host!.querySelector("[data-testid='viewopt-close-others']")).not.toBeNull();
  });

  it("re-clamps the open menu top when the window resizes", async () => {
    await renderTabBar();
    measuredHeight = 560;
    const more = host!.querySelector<HTMLButtonElement>("[data-testid='view-header-more-leaf-1']");
    expect(more).not.toBeNull();
    await act(async () => more!.click());

    const menu = host!.querySelector("[data-testid='view-options-menu']");
    expect(menuTop(menu)).toBe(900 - measuredHeight - 8);

    // Shrink the viewport while the menu stays open; the resize listener must
    // re-measure and re-clamp instead of keeping the stale top.
    setViewport(400);
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(menuTop(menu)).toBe(Math.max(0, 400 - measuredHeight - 8));
    expect(menuTop(menu) + measuredHeight).toBeLessThanOrEqual(window.innerHeight);
  });

  it("clamps tab right-click menu top using measured height", async () => {
    await renderTabBar();
    measuredHeight = 260;
    const tab = host!.querySelector<HTMLElement>("[role='tab']");
    expect(tab).not.toBeNull();
    await act(async () => {
      tab!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientY: 880 }));
    });

    const top = menuTop(host!.querySelector("[data-testid='tab-context-menu']"));
    expect(top).toBe(900 - measuredHeight - 8);
    expect(top + measuredHeight).toBeLessThanOrEqual(window.innerHeight);
  });

  it("caps menu height and enables scrolling in app.scss", () => {
    const scss = readFileSync(resolve(process.cwd(), "src/styles/app.scss"), "utf8");
    const rule = scss.match(/\.tab-context-menu\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("max-height: calc(100vh - 16px)");
    expect(rule).toContain("overflow-y: auto");
  });
});
