// @vitest-environment jsdom
/**
 * Issue #382 — RecentFilesPanel UI: day-grouped mtime list, click-to-open,
 * mode switch (recent N days / since last opened) and read-only guarantee.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { setExcludedFiles } from "@core/excludedFiles";
import { setLocale, t } from "@core/i18n";
import { Store } from "@core/store";
import type { FileNode, FolderNode } from "@core/types";
import {
  DEFAULT_RECENT_WINDOW_DAYS,
  resetRecentFilesSession,
  setRecentFilesMode,
  setRecentFilesWindowDays,
  writeLastOpenedAt,
} from "@core/recentFiles";
import { RecentFilesPanel } from "@features/recentFiles/RecentFilesPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

function file(path: string, mtime: number): FileNode {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return {
    kind: "file",
    path,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1) : "",
    mtime,
  };
}

function tree(...files: Array<[string, number]>): FolderNode {
  return {
    kind: "folder",
    path: "",
    name: "",
    children: files.map(([p, m]) => file(p, m)),
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let vault: {
  tree: Store<FolderNode | null>;
  getVaultPath: () => string | null;
  writeFile: ReturnType<typeof vi.fn>;
  createFile: ReturnType<typeof vi.fn>;
  rename: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
};
let openFile: ReturnType<typeof vi.fn>;

async function renderPanel() {
  const app = {
    vault,
    workspace: { openFile },
  } as never;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(RecentFilesPanel)));
  });
}

function queryAll(testid: string): HTMLElement[] {
  return Array.from(host?.querySelectorAll(`[data-testid="${testid}"]`) ?? []) as HTMLElement[];
}

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

beforeEach(() => {
  localStorage.clear();
  setExcludedFiles("");
  setLocale("en");
  resetRecentFilesSession();
  setRecentFilesWindowDays(DEFAULT_RECENT_WINDOW_DAYS);
  setRecentFilesMode("recent");
  vault = {
    tree: new Store<FolderNode | null>(
      tree(
        ["Notes/Today.md", NOW - 1000],
        ["Notes/Yesterday.adoc", NOW - DAY - 1000],
        ["Notes/Ancient.md", NOW - 60 * DAY],
      ),
    ),
    getVaultPath: () => "C:/Vault",
    writeFile: vi.fn(async () => {}),
    createFile: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  };
  openFile = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
});

describe("RecentFilesPanel (issue #382)", () => {
  it("groups files by day, opens on click and never mutates the vault", async () => {
    await renderPanel();
    expect(query("recent-files-mode-recent").getAttribute("aria-pressed")).toBe("true");
    const groups = queryAll("recent-files-day-group");
    expect(groups).toHaveLength(2);
    const rows = queryAll("recent-files-entry");
    expect(rows.map((r) => r.getAttribute("data-path"))).toEqual([
      "Notes/Today.md",
      "Notes/Yesterday.adoc",
    ]);
    expect(rows[0].textContent).toContain("Today.md");
    expect(rows[0].textContent).toContain("Notes");

    await act(async () => {
      rows[0].click();
    });
    expect(openFile).toHaveBeenCalledWith("Notes/Today.md");
    expect(vault.writeFile).not.toHaveBeenCalled();
    expect(vault.createFile).not.toHaveBeenCalled();
    expect(vault.rename).not.toHaveBeenCalled();
    expect(vault.remove).not.toHaveBeenCalled();
  });

  it("switches to since-last-open using the per-vault previous-open timestamp", async () => {
    writeLastOpenedAt("C:/Vault", NOW - DAY / 2);
    await renderPanel();
    await act(async () => {
      query("recent-files-mode-since-last-open").click();
    });
    expect(query("recent-files-mode-since-last-open").getAttribute("aria-pressed")).toBe("true");
    expect(queryAll("recent-files-entry").map((r) => r.getAttribute("data-path"))).toEqual([
      "Notes/Today.md",
    ]);
    expect(localStorage.getItem("geode.recentFilesLastOpened:c:/vault")).not.toBeNull();
  });

  it("shows a disabled message when windowDays is 0 in recent mode", async () => {
    setRecentFilesWindowDays(0);
    await renderPanel();
    expect(queryAll("recent-files-entry")).toHaveLength(0);
    expect(host?.textContent).toContain(t("recentFiles.disabled"));
  });

  it("reacts to excludedFiles changes", async () => {
    await renderPanel();
    expect(queryAll("recent-files-entry")).toHaveLength(2);
    await act(async () => {
      setExcludedFiles("*.adoc");
    });
    expect(queryAll("recent-files-entry").map((r) => r.getAttribute("data-path"))).toEqual([
      "Notes/Today.md",
    ]);
  });
});
