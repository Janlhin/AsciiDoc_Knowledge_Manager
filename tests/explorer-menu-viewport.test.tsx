// @vitest-environment jsdom
/**
 * #364: the Explorer context menu must stay fully inside the viewport when
 * opened near the right/bottom window edge, using its real measured size.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "@core/store";
import type { FileNode, FolderNode } from "@core/types";
import { defaultState } from "@core/workspace/layout";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
import { Explorer } from "../src/features/explorer/Explorer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FILE: FileNode = {
  kind: "file",
  path: "Untitled.adoc",
  name: "Untitled.adoc",
  basename: "Untitled",
  extension: "adoc",
};
const TREE: FolderNode = { kind: "folder", path: "", name: "Blueprint", children: [FILE] };

function makeApp(): unknown {
  return {
    vault: {
      tree: new Store<FolderNode | null>(TREE),
      getVaultPath: () => "C:\\Vault\\Blueprint",
      vaultName: "Blueprint",
      adapter: { getVaultPath: () => "C:\\Vault\\Blueprint" },
      uniquePath: vi.fn(),
      createBinary: vi.fn(),
      readBinary: vi.fn(),
    },
    workspace: {
      state: new Store(defaultState()),
      revealInExplorer: new Store<string | null>(null),
      explorerFileAction: new Store<null>(null),
      openFile: vi.fn(),
      flushAll: vi.fn(async () => {}),
      splitActivePane: vi.fn(),
    },
    metadata: { revision: new Store(0), getParseError: () => undefined },
    plugins: { collectFileMenu: () => [], collectFilesMenu: () => [] },
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let menuWidth = 320;
let menuHeight = 400;
let savedWidth: PropertyDescriptor | undefined;
let savedHeight: PropertyDescriptor | undefined;
let savedInnerWidth: number;
let savedInnerHeight: number;

function stubMenuSize(width: number, height: number): void {
  menuWidth = width;
  menuHeight = height;
}

async function openMenuAt(clientX: number, clientY: number): Promise<HTMLElement> {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
    host?.remove();
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Explorer />);
  });
  const row = host.querySelector('[data-path="Untitled.adoc"]') as HTMLElement | null;
  expect(row).not.toBeNull();
  await act(async () => {
    row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX, clientY }));
  });
  const menu = host.querySelector('[data-testid="explorer-menu"]') as HTMLElement | null;
  expect(menu).not.toBeNull();
  return menu!;
}

function positionOf(menu: HTMLElement): { left: number; top: number } {
  return {
    left: Number.parseFloat(menu.style.left),
    top: Number.parseFloat(menu.style.top),
  };
}

beforeEach(() => {
  localStorage.clear();
  mock.app = makeApp();
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView = vi.fn();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

  savedWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  savedHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains("explorer-menu") ? menuWidth : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains("explorer-menu") ? menuHeight : 0;
    },
  });
  savedInnerWidth = window.innerWidth;
  savedInnerHeight = window.innerHeight;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 800 });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 600 });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  if (savedWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", savedWidth);
  else delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
  if (savedHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", savedHeight);
  else delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: savedInnerWidth });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: savedInnerHeight });
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  localStorage.clear();
});

describe("explorer context menu viewport clamping (#364)", () => {
  it("flips left/up and stays fully visible when right-clicked near the right edge", async () => {
    stubMenuSize(320, 400);
    const menu = await openMenuAt(780, 580);
    const { left, top } = positionOf(menu);

    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + menuWidth).toBeLessThanOrEqual(window.innerWidth);
    expect(top + menuHeight).toBeLessThanOrEqual(window.innerHeight);
    // opening leftward/upward from the cursor rather than overflowing the viewport
    expect(left).toBeLessThan(780);
    expect(top).toBeLessThan(580);
  });

  it("keeps a wide plugin-contributed menu within the viewport", async () => {
    stubMenuSize(520, 460);
    const menu = await openMenuAt(790, 590);
    const { left, top } = positionOf(menu);

    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + menuWidth).toBeLessThanOrEqual(window.innerWidth);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top + menuHeight).toBeLessThanOrEqual(window.innerHeight);
  });

  it("opens right/down from the cursor when there is enough room", async () => {
    stubMenuSize(320, 400);
    const menu = await openMenuAt(10, 10);
    expect(positionOf(menu)).toEqual({ left: 10, top: 10 });
  });
});
