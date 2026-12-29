// @vitest-environment jsdom
/**
 * Context-menu full local path copy, shared path join and locale wording.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { setLocale, t } from "@core/i18n";
import * as dictPanels from "@core/i18n/dict.panels";
import { zhHant } from "@core/i18n/dict.zhHant";
import { Store } from "@core/store";
import type { FileNode, FolderNode } from "@core/types";
import { toAbsolutePath } from "@core/vault";
import { defaultState } from "@core/workspace/layout";
import { registerExplorerCommands, type ExplorerApp } from "@features/explorer/explorerCommands";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
import { Explorer } from "../src/features/explorer/Explorer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WINDOWS_ROOT = "C:\\Users\\Janlhin\\Desktop\\Blueprint";
const EXPECTED_LOCAL = "C:\\Users\\Janlhin\\Desktop\\Blueprint\\LICENSE.adoc";
const FILE: FileNode = {
  kind: "file",
  path: "LICENSE.adoc",
  name: "LICENSE.adoc",
  basename: "LICENSE",
  extension: "adoc",
};
const TREE: FolderNode = { kind: "folder", path: "", name: "Blueprint", children: [FILE] };

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let writeText: ReturnType<typeof vi.fn>;

function setDesktop(on: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (on) w.__TAURI_INTERNALS__ = {};
  else delete w.__TAURI_INTERNALS__;
}

function makeApp(vaultPath: string | null): unknown {
  return {
    vault: {
      tree: new Store<FolderNode | null>(TREE),
      getVaultPath: () => vaultPath,
      vaultName: "Blueprint",
      adapter: { getVaultPath: () => vaultPath },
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

async function openContextMenu(): Promise<void> {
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
  const row = host.querySelector('[data-path="LICENSE.adoc"]') as HTMLElement | null;
  expect(row).not.toBeNull();
  await act(async () => {
    row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
  });
}

async function clickMenuButton(testId: string): Promise<void> {
  const btn = host!.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;
  expect(btn).not.toBeNull();
  await act(async () => {
    btn!.click();
  });
}

function notice(testId: string): string | null {
  return document.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;
}

beforeEach(() => {
  localStorage.clear();
  writeText = vi.fn(async () => {});
  Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
  if (typeof CSS === "undefined") (globalThis as { CSS?: unknown }).CSS = {};
  if (!("escape" in CSS)) Object.assign(CSS, { escape: (s: string) => s });
  Element.prototype.scrollIntoView = vi.fn();
  setDesktop(true);
  setLocale("zh");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.querySelector('[data-testid="link-update-notice"]')?.remove();
  document.querySelector('[data-testid="command-notice"]')?.remove();
  setDesktop(false);
  localStorage.clear();
});

describe("local path join", () => {
  it("joins a Windows drive root and relative path with backslashes and extension", () => {
    expect(toAbsolutePath(WINDOWS_ROOT, FILE.path)).toBe(EXPECTED_LOCAL);
    expect(toAbsolutePath(WINDOWS_ROOT, "sub/notes/LICENSE.adoc")).toBe(
      "C:\\Users\\Janlhin\\Desktop\\Blueprint\\sub\\notes\\LICENSE.adoc",
    );
    expect(toAbsolutePath("C:\\Vault\\", FILE.path)).toBe("C:\\Vault\\LICENSE.adoc");
    expect(toAbsolutePath("/home/me/Vault", FILE.path)).toBe("/home/me/Vault/LICENSE.adoc");
  });
});

describe("three-locale wording", () => {
  it("uses full local path wording while keeping the vault path wording intact", () => {
    expect(dictPanels.en["explorer.copyAbsolutePath"]).toBe("Copy full local path");
    expect(dictPanels.en["explorer.copiedAbsolutePath"]).toBe("Local path copied to clipboard");
    expect(dictPanels.zh["explorer.copyAbsolutePath"]).toBe("复制本地路径");
    expect(dictPanels.zh["explorer.copiedAbsolutePath"]).toBe("已复制本地路径到剪贴板");
    expect(zhHant["explorer.copyAbsolutePath"]).toBe("複製本地路徑");
    expect(zhHant["explorer.copiedAbsolutePath"]).toBe("已複製本地路徑到剪貼簿");

    expect(dictPanels.en["explorer.copyPath"]).toBe("Copy path");
    expect(dictPanels.zh["explorer.copyPath"]).toBe("复制库内路径");
    expect(zhHant["explorer.copyPath"]).toBe("複製庫內路徑");

    setLocale("en");
    expect(t("explorer.copyAbsolutePath")).toBe("Copy full local path");
    setLocale("zh");
    expect(t("explorer.copyAbsolutePath")).toBe("复制本地路径");
    setLocale("zh-Hant");
    expect(t("explorer.copyAbsolutePath")).toBe("複製本地路徑");
    expect(t("explorer.copiedAbsolutePath")).toBe("已複製本地路徑到剪貼簿");
  });
});

describe("command palette entry", () => {
  it("reuses the same absolute path join and updated wording, gated on a vault path", () => {
    const commands = new CommandRegistry();
    let vaultPath: string | null = WINDOWS_ROOT;
    let activeFile: string | null = FILE.path;
    const app = {
      vault: { getVaultPath: () => vaultPath },
      workspace: { getActiveFile: () => activeFile },
      commands,
    } as unknown as ExplorerApp;
    registerExplorerCommands(app);
    const cmd = commands.list().find((c) => c.id === "file-explorer:copy-absolute-path");
    expect(cmd).toBeDefined();
    expect(cmd!.name()).toBe("复制本地路径");
    expect(cmd!.available?.()).toBe(true);
    cmd!.callback();
    expect(writeText).toHaveBeenCalledWith(EXPECTED_LOCAL);
    expect(notice("command-notice")).toBe("已复制本地路径到剪贴板");

    vaultPath = null;
    expect(cmd!.available?.()).toBe(false);
    vaultPath = WINDOWS_ROOT;
    activeFile = null;
    expect(cmd!.available?.()).toBe(false);
  });
});

describe("explorer context menu", () => {
  it("copies the full local path and shows the local path notice on desktop", async () => {
    mock.app = makeApp(WINDOWS_ROOT);
    await openContextMenu();
    const btn = host!.querySelector('[data-testid="explorerctx-copy-local-path"]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toContain("复制本地路径");
    await clickMenuButton("explorerctx-copy-local-path");
    expect(writeText).toHaveBeenCalledWith(EXPECTED_LOCAL);
    expect(notice("link-update-notice")).toBe("已复制本地路径到剪贴板");
    expect(host!.querySelector('[data-testid="explorer-menu"]')).toBeNull();
  });

  it("hides the local path button in browser mode", async () => {
    setDesktop(false);
    mock.app = makeApp(WINDOWS_ROOT);
    await openContextMenu();
    expect(host!.querySelector('[data-testid="explorerctx-copy-local-path"]')).toBeNull();
    expect(host!.querySelector('[data-testid="explorerctx-copy-path"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="explorerctx-copy-obsidian-url"]')).not.toBeNull();
  });

  it("hides the local path button when the vault has no local path", async () => {
    mock.app = makeApp(null);
    await openContextMenu();
    expect(host!.querySelector('[data-testid="explorerctx-copy-local-path"]')).toBeNull();
    expect(host!.querySelector('[data-testid="explorerctx-copy-path"]')).not.toBeNull();
  });

  it("keeps vault-relative path copy and obsidian URL copy unchanged", async () => {
    mock.app = makeApp(WINDOWS_ROOT);
    await openContextMenu();
    await clickMenuButton("explorerctx-copy-path");
    expect(writeText).toHaveBeenCalledWith("LICENSE.adoc");
    expect(notice("link-update-notice")).toBe("已复制库内路径到剪贴板");

    await openContextMenu();
    await clickMenuButton("explorerctx-copy-obsidian-url");
    expect(writeText).toHaveBeenCalledWith("obsidian://open?vault=Blueprint&file=LICENSE.adoc");
    expect(notice("link-update-notice")).toBe("已复制 Obsidian 链接到剪贴板");
  });
});
