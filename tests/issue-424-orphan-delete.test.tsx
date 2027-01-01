// @vitest-environment jsdom
/**
 * Issue #424: deleting a single .adoc/.rst/.djot/.txt note must trigger the same
 * orphan-attachment detection as deleting a .md note (App `app:delete-file` and
 * Explorer deleteNode / bulkDelete).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAttachmentDeleteMode, setDeleteConfirm } from "@core/appearance";
import { CommandRegistry } from "@core/commands";
import { setLocale } from "@core/i18n";
import { Store } from "@core/store";
import type { FileNode, FolderNode } from "@core/types";
import { defaultState } from "@core/workspace/layout";

const mock = vi.hoisted(() => ({ app: null as unknown }));
const IDLE_INDEX_PROGRESS = { active: false, processed: 0, total: 0, written: 0 };
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
vi.mock("@core/indexer", () => ({
  startSearchIndex: () => {},
  cancelSearchIndex: () => {},
  indexProgress: {
    subscribe: () => () => {},
    get: () => IDLE_INDEX_PROGRESS,
  },
}));
vi.mock("@features/backlinks/BacklinksPanel", () => ({ BacklinksPanel: () => null }));
import { App } from "../src/app/App";
import { Explorer } from "../src/features/explorer/Explorer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Core `getOrphanedAttachments` semantics (body + frontmatter referrer union). */
function makeMetadata(refs: Record<string, string[]>) {
  return {
    revision: new Store(0),
    getParseError: () => undefined,
    getAttachmentMap: () => {
      const m = new Map<string, Set<string>>();
      for (const [att, notes] of Object.entries(refs)) m.set(att, new Set(notes));
      return m;
    },
    getOrphanedAttachments: (deletedNotePaths: Set<string>): string[] =>
      Object.entries(refs)
        .filter(([, notes]) => notes.length > 0 && notes.every((n) => deletedNotePaths.has(n)))
        .map(([att]) => att),
  };
}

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

interface StubOptions {
  notePath: string;
  attachmentPath?: string;
  /** Additional note that still references the attachment (must survive). */
  survivingNote?: string;
}

function makeApp({ notePath, attachmentPath = "pic.png", survivingNote }: StubOptions) {
  const refs: Record<string, string[]> = {
    [attachmentPath]: survivingNote ? [notePath, survivingNote] : [notePath],
  };
  const files = [notePath, attachmentPath, ...(survivingNote ? [survivingNote] : [])].map(file);
  const tree: FolderNode = { kind: "folder", path: "", name: "Vault", children: files };
  const vaultTree = new Store<FolderNode | null>(tree);
  const trash = vi.fn(async () => {});
  const commands = new CommandRegistry();
  return {
    app: {
      events: { on: () => () => {}, emit: () => {} },
      documents: { getConflict: () => null },
      vault: {
        tree: vaultTree,
        getVaultPath: () => null,
        vaultName: "Vault",
        adapter: { getVaultPath: () => null },
        getIndexableFiles: () => files.filter((f) => /\.(md|adoc|txt|rst|djot)$/i.test(f.path)),
        uniquePath: vi.fn(),
        create: vi.fn(),
        createBinary: vi.fn(),
        readBinary: vi.fn(),
        trash,
      },
      workspace: {
        state: new Store(defaultState()),
        revealInExplorer: new Store<string | null>(null),
        explorerFileAction: new Store<null>(null),
        getActiveFile: () => notePath,
        openFile: vi.fn(),
        flushAll: vi.fn(async () => {}),
        splitActivePane: vi.fn(),
        closeTab: vi.fn(),
      },
      metadata: makeMetadata(refs),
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
    trash,
    commands,
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(Component: () => React.JSX.Element, app: unknown): Promise<void> {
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
    root!.render(<Component />);
  });
}

function rowOf(path: string): HTMLElement {
  const row = host!.querySelector(`[data-path="${path}"]`) as HTMLElement | null;
  expect(row).not.toBeNull();
  return row!;
}

async function clickContextMenuItem(path: string, testId: string): Promise<void> {
  await act(async () => {
    rowOf(path).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
  });
  const btn = host!.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null;
  expect(btn).not.toBeNull();
  await act(async () => {
    btn!.click();
  });
}

async function bulkDeletePaths(paths: string[]): Promise<void> {
  for (const p of paths) {
    await act(async () => {
      rowOf(p).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
  }
  await clickContextMenuItem(paths[0], "explorerctx-bulk-delete");
}

const NOTE_EXTENSIONS = ["md", "adoc", "rst", "djot", "txt"] as const;

beforeEach(() => {
  localStorage.clear();
  setLocale("zh");
  setDeleteConfirm(false);
  setAttachmentDeleteMode("delete");
  window.confirm = vi.fn(() => true);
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

describe("issue #424 — app:delete-file orphan attachments", () => {
  it.each(NOTE_EXTENSIONS)("trashes orphan attachment when deleting a single .%s note", async (ext) => {
    const notePath = `note.${ext}`;
    const { app, trash, commands } = makeApp({ notePath });
    await mount(App, app);
    const cmd = commands.list().find((c) => c.id === "app:delete-file");
    expect(cmd).toBeDefined();
    await act(async () => {
      cmd!.callback();
      // callback returns void and launches an async IIFE
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(trash).toHaveBeenCalledWith(notePath);
    expect(trash).toHaveBeenCalledWith("pic.png");
  });

  it("keeps an attachment still referenced by another note", async () => {
    const notePath = "note.adoc";
    const { app, trash, commands } = makeApp({ notePath, survivingNote: "other.md" });
    await mount(App, app);
    const cmd = commands.list().find((c) => c.id === "app:delete-file");
    await act(async () => {
      cmd!.callback();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(trash).toHaveBeenCalledTimes(1);
    expect(trash).toHaveBeenCalledWith(notePath);
  });
});

describe("issue #424 — Explorer delete / bulkDelete orphan attachments", () => {
  it.each(NOTE_EXTENSIONS)("trashes orphan attachment on Explorer single delete of .%s", async (ext) => {
    const notePath = `note.${ext}`;
    const { app, trash } = makeApp({ notePath });
    await mount(Explorer, app);
    await clickContextMenuItem(notePath, "explorerctx-delete");
    expect(trash).toHaveBeenCalledWith(notePath);
    expect(trash).toHaveBeenCalledWith("pic.png");
  });

  it.each(NOTE_EXTENSIONS)("trashes orphan attachment on Explorer bulk delete of .%s", async (ext) => {
    const notePath = `note.${ext}`;
    const { app, trash } = makeApp({ notePath });
    await mount(Explorer, app);
    await bulkDeletePaths([notePath, "pic.png"]);
    expect(trash).toHaveBeenCalledWith(notePath);
    expect(trash).toHaveBeenCalledWith("pic.png");
  });

  it("does not cascade when deleting an attachment directly", async () => {
    const { app, trash } = makeApp({ notePath: "note.adoc" });
    await mount(Explorer, app);
    await clickContextMenuItem("pic.png", "explorerctx-delete");
    expect(trash).toHaveBeenCalledTimes(1);
    expect(trash).toHaveBeenCalledWith("pic.png");
  });
});
