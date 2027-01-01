// @vitest-environment jsdom
/**
 * Issue #404 — 索引回填进度可观测 + 大笔记编辑保护。
 *
 * Covers:
 *  1. `syncSearchIndex` publishes throttled backfill progress (start / spaced
 *     intermediate snapshots / final idle), never once per 8-note chunk;
 *  2. `cancelSearchIndex()` hides the progress immediately and the loop stops;
 *  3. the status-bar indicator shows "索引 420/647" + a cancel button, obeys
 *     the `geode.indexProgressInStatusBar` setting and disappears when idle;
 *  4. the large-note threshold (`geode.largeNoteEditorWarnKb`, default 1024 KB)
 *     only gates editable text notes, strictly above the threshold, and never
 *     attachment previews;
 *  5. `LargeNoteGuard` asks 「只读预览 / 仍要编辑」 before mounting the editor,
 *     routes read-only preview to reading view (and re-gates when the user
 *     tries to switch back to editing), and remembers an explicit edit choice.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { Vault } from "@core/vault";
import { MetadataIndex } from "@core/metadata";
import { isIndexable } from "@core/parsers/indexable";
import {
  IDLE_INDEX_PROGRESS,
  INDEX_PROGRESS_THROTTLE_MS,
  cancelSearchIndex,
  indexProgress,
  resetSearchIndexCancel,
  syncSearchIndex,
  type IndexHost,
  type IndexProgressState,
  type IndexedNote,
} from "@core/indexer";
import {
  indexProgressInStatusBar,
  setIndexProgressInStatusBar,
} from "@core/appearance";
import {
  LARGE_NOTE_WARN_KB_DEFAULT,
  LARGE_NOTE_WARN_KB_MAX,
  LARGE_NOTE_WARN_KB_MIN,
  clampLargeNoteWarnKb,
  isLargeTextNote,
  largeNoteEditorWarnKb,
  resetLargeNoteChoices,
  setLargeNoteEditorWarnKb,
} from "@core/largeNote";
import { setLocale } from "@core/i18n";
import type { FileNode, TabState } from "@core/types";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const mocks = vi.hoisted(() => {
  const setTabMode = vi.fn();
  const files: FileNode[] = [];
  const app = {
    vault: {
      getFiles: () => files,
      stat: async (p: string) => {
        const f = files.find((n) => n.path === p);
        return f?.size === undefined ? null : { mtimeMs: 1, size: f.size };
      },
    },
    workspace: { setTabMode },
  };
  return { setTabMode, files, app };
});

vi.mock("@app/AppContext", () => ({
  useApp: () => mocks.app,
}));

import { IndexProgressStatus } from "../src/app/components/IndexProgressStatus";
import { LargeNoteGuard } from "../src/features/editor/LargeNoteGuard";

/* ---------------- fake vault for the indexer ---------------- */

function fileNode(path: string, content: string): FileNode {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return {
    kind: "file",
    path,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
    size: content.length,
    mtime: 1,
  };
}

async function makeHost(
  files: Record<string, string>,
  onRead?: (path: string) => void,
): Promise<IndexHost> {
  const events = new EventBus();
  const nodes = Object.entries(files).map(([path, content]) => fileNode(path, content));
  const vault = {
    getFiles: () => nodes,
    getIndexableFiles: () => nodes.filter((n) => isIndexable(n.path)),
    read: async (p: string) => {
      onRead?.(p);
      return files[p] ?? "";
    },
    getVaultPath: () => "C:\\FakeVault\\404",
    fileExists: (p: string) => p in files,
  };
  const metadata = new MetadataIndex(vault as unknown as Vault, events);
  return { vault: vault as unknown as Vault, metadata, events };
}

const upserts: IndexedNote[] = [];

beforeEach(() => {
  upserts.length = 0;
  invoke.mockReset();
  (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "index_open") {
      return { notes: 0, links: 0, tags: 0, parseRulesVersion: 1, dbPath: "" };
    }
    if (cmd === "index_known") return [];
    if (cmd === "index_upsert") {
      upserts.push(args?.note as IndexedNote);
      return undefined;
    }
    return undefined;
  });
  resetSearchIndexCancel();
  indexProgress.set(IDLE_INDEX_PROGRESS);
  setIndexProgressInStatusBar(true);
  setLargeNoteEditorWarnKb(LARGE_NOTE_WARN_KB_DEFAULT);
  resetLargeNoteChoices();
  localStorage.clear();
  document.body.innerHTML = "";
  mocks.setTabMode.mockReset();
  mocks.files.length = 0;
  setLocale("zh");
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

/* ---------------- 1. indexer progress ---------------- */

describe("#404 索引回填进度事件", () => {
  it("32 篇跨 4 个 8 篇分块：冻结时钟时只有开始 / 结束两次发布（不按分块触发）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const seen: IndexProgressState[] = [];
    const unsubscribe = indexProgress.subscribe(() => seen.push(indexProgress.get()));
    try {
      const files: Record<string, string> = {};
      for (let i = 0; i < 32; i++) files[`notes/n${i}.md`] = `# Note ${i}`;
      const host = await makeHost(files);
      const written = await syncSearchIndex(host);
      expect(written).toBe(32);
      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({ active: true, processed: 0, total: 32, written: 0 });
      expect(seen[1]).toMatchObject({ active: false, processed: 32, total: 32, written: 32 });
    } finally {
      unsubscribe();
    }
  });

  it("时钟推进时按节流间隔发布中间进度，且单调递增", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(0));
    const seen: Array<{ state: IndexProgressState; at: number }> = [];
    const unsubscribe = indexProgress.subscribe(() =>
      seen.push({ state: indexProgress.get(), at: Date.now() }),
    );
    try {
      const files: Record<string, string> = {};
      for (let i = 0; i < 30; i++) files[`notes/n${i}.md`] = `# Note ${i}`;
      const host = await makeHost(files, () => vi.setSystemTime(Date.now() + 100));
      const written = await syncSearchIndex(host);
      expect(written).toBe(30);
      const middle = seen.slice(1, -1);
      expect(middle.length).toBeGreaterThan(0);
      expect(middle.length).toBeLessThan(30);
      for (let i = 1; i < middle.length; i++) {
        expect(middle[i].at - middle[i - 1].at).toBeGreaterThanOrEqual(INDEX_PROGRESS_THROTTLE_MS);
        expect(middle[i].state.processed).toBeGreaterThan(middle[i - 1].state.processed);
      }
      for (const item of middle) expect(item.state.active).toBe(true);
      expect(seen[seen.length - 1].state.active).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it("取消后立即结束进度，循环停在当前篇", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 8; i++) files[`notes/n${i}.md`] = `# Note ${i}`;
    let raised = false;
    const host = await makeHost(files, () => {
      if (!raised) {
        raised = true;
        cancelSearchIndex();
      }
    });
    const written = await syncSearchIndex(host);
    expect(written).toBe(1);
    expect(indexProgress.get().active).toBe(false);
    expect(upserts.map((u) => u.path)).toEqual(["notes/n0.md"]);
  });

  it("空库不发活跃进度", async () => {
    const host = await makeHost({});
    await syncSearchIndex(host);
    expect(indexProgress.get().active).toBe(false);
  });
});

/* ---------------- 2. status bar indicator ---------------- */

describe("#404 状态栏索引进度", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  function render(): HTMLDivElement {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(React.createElement(IndexProgressStatus));
    });
    return host;
  }

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
  });

  it("显示「索引 420/647」与取消按钮，点击取消后隐藏", () => {
    indexProgress.set({ active: true, processed: 420, total: 647, written: 400 });
    const el = render();
    const item = el.querySelector('[data-testid="status-index-progress"]');
    expect(item).not.toBeNull();
    expect(item!.textContent).toContain("索引 420/647");
    const cancel = el.querySelector<HTMLButtonElement>('[data-testid="index-progress-cancel"]');
    expect(cancel).not.toBeNull();
    expect(cancel!.getAttribute("aria-label")).toBe("取消索引");
    act(() => {
      cancel!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(indexProgress.get().active).toBe(false);
    expect(el.querySelector('[data-testid="status-index-progress"]')).toBeNull();
  });

  it("空闲时不显示；关闭设置后不显示", () => {
    indexProgress.set(IDLE_INDEX_PROGRESS);
    const idle = render();
    expect(idle.querySelector('[data-testid="status-index-progress"]')).toBeNull();
    act(() => root?.unmount());
    root = null;
    host?.remove();
    setIndexProgressInStatusBar(false);
    indexProgress.set({ active: true, processed: 1, total: 2, written: 1 });
    expect(indexProgressInStatusBar.get()).toBe(false);
    const off = render();
    expect(off.querySelector('[data-testid="status-index-progress"]')).toBeNull();
  });
});

/* ---------------- 3. large-note threshold + guard ---------------- */

describe("#404 大笔记阈值（geode.largeNoteEditorWarnKb）", () => {
  it("默认 1024 KB，非法值回退默认，越界夹紧", () => {
    expect(LARGE_NOTE_WARN_KB_DEFAULT).toBe(1024);
    expect(clampLargeNoteWarnKb(Number.NaN)).toBe(1024);
    expect(clampLargeNoteWarnKb(0)).toBe(LARGE_NOTE_WARN_KB_MIN);
    expect(clampLargeNoteWarnKb(-5)).toBe(LARGE_NOTE_WARN_KB_MIN);
    expect(clampLargeNoteWarnKb(99_999_999)).toBe(LARGE_NOTE_WARN_KB_MAX);
    expect(clampLargeNoteWarnKb(2048.4)).toBe(2048);
  });

  it("设置写入 geode.largeNoteEditorWarnKb 并更新 store", () => {
    setLargeNoteEditorWarnKb(2048);
    expect(largeNoteEditorWarnKb.get()).toBe(2048);
    expect(localStorage.getItem("geode.largeNoteEditorWarnKb")).toBe("2048");
  });

  it("严格大于阈值才拦截，且只针对可编辑文本笔记", () => {
    const kb = 1024;
    const limit = kb * 1024;
    expect(isLargeTextNote("notes/big.adoc", limit, kb)).toBe(false);
    expect(isLargeTextNote("notes/big.adoc", limit + 1, kb)).toBe(true);
    expect(isLargeTextNote("notes/big.md", limit + 1, kb)).toBe(true);
    expect(isLargeTextNote("notes/plain", limit + 1, kb)).toBe(true);
    // attachments / binaries are never gated here (heavyLoadMode owns them)
    expect(isLargeTextNote("assets/scan.pdf", 200 * 1024 * 1024, kb)).toBe(false);
    expect(isLargeTextNote("assets/cover.png", 50 * 1024 * 1024, kb)).toBe(false);
    expect(isLargeTextNote("assets/report.docx", 10 * 1024 * 1024, kb)).toBe(false);
    expect(isLargeTextNote("assets/clip.mp4", 500 * 1024 * 1024, kb)).toBe(false);
    // missing / unknown size
    expect(isLargeTextNote("notes/big.adoc", undefined, kb)).toBe(false);
    expect(isLargeTextNote(null, limit + 1, kb)).toBe(false);
  });
});

function makeTab(filePath: string, mode: TabState["mode"] = "live"): TabState {
  return { id: "tab-1", filePath, title: filePath.split("/").pop() ?? filePath, mode } as TabState;
}

function pushFile(path: string, size: number): void {
  mocks.files.push({ ...fileNode(path, ""), size });
}

describe("#404 大笔记编辑保护闸门", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  function renderGuard(tab: TabState): HTMLDivElement {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        React.createElement(
          LargeNoteGuard,
          { tab },
          React.createElement("div", { "data-testid": "editor-child" }, "editor"),
        ),
      );
    });
    return host;
  }

  function rerender(tab: TabState): void {
    act(() => {
      root!.render(
        React.createElement(
          LargeNoteGuard,
          { tab },
          React.createElement("div", { "data-testid": "editor-child" }, "editor"),
        ),
      );
    });
  }

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
  });

  it("未超过阈值的文本笔记直接进入编辑器", () => {
    pushFile("notes/small.md", 10 * 1024);
    const el = renderGuard(makeTab("notes/small.md"));
    expect(el.querySelector('[data-testid="large-note-guard"]')).toBeNull();
    expect(el.querySelector('[data-testid="editor-child"]')).not.toBeNull();
  });

  it("超过阈值的文本笔记先弹「只读预览 / 仍要编辑」，不挂载编辑器", () => {
    pushFile("notes/huge.adoc", 30 * 1024 * 1024);
    const el = renderGuard(makeTab("notes/huge.adoc"));
    expect(el.querySelector('[data-testid="editor-child"]')).toBeNull();
    expect(el.querySelector('[data-testid="large-note-guard"]')).not.toBeNull();
    const preview = el.querySelector<HTMLButtonElement>('[data-testid="large-note-preview"]');
    const edit = el.querySelector<HTMLButtonElement>('[data-testid="large-note-edit"]');
    expect(preview?.textContent).toBe("只读预览");
    expect(edit?.textContent).toBe("仍要编辑");
  });

  it("选「仍要编辑」进入编辑器，且本次会话后续不再拦截", () => {
    pushFile("notes/huge.md", 5 * 1024 * 1024);
    const el = renderGuard(makeTab("notes/huge.md"));
    const edit = el.querySelector<HTMLButtonElement>('[data-testid="large-note-edit"]');
    act(() => {
      edit!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="editor-child"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="large-note-guard"]')).toBeNull();
    expect(mocks.setTabMode).not.toHaveBeenCalled();
    // a fresh mount for the same path stays approved for this session
    act(() => root?.unmount());
    root = null;
    host?.remove();
    const again = renderGuard(makeTab("notes/huge.md"));
    expect(again.querySelector('[data-testid="editor-child"]')).not.toBeNull();
  });

  it("选「只读预览」切到阅读视图；再尝试进入编辑模式会被重新拦截", () => {
    pushFile("notes/huge.adoc", 3 * 1024 * 1024);
    const el = renderGuard(makeTab("notes/huge.adoc", "live"));
    const preview = el.querySelector<HTMLButtonElement>('[data-testid="large-note-preview"]');
    act(() => {
      preview!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(mocks.setTabMode).toHaveBeenCalledWith("tab-1", "preview");
    // parent reflects the mode change
    rerender(makeTab("notes/huge.adoc", "preview"));
    expect(el.querySelector('[data-testid="editor-child"]')).not.toBeNull();
    // user clicks the live/source toggle → the guard re-engages
    rerender(makeTab("notes/huge.adoc", "live"));
    expect(el.querySelector('[data-testid="large-note-guard"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="editor-child"]')).toBeNull();
    // then explicitly opting into editing lets it through
    const edit = el.querySelector<HTMLButtonElement>('[data-testid="large-note-edit"]');
    act(() => {
      edit!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="editor-child"]')).not.toBeNull();
  });

  it("附件（pdf / png）即使很大也不被拦截", () => {
    pushFile("assets/scan.pdf", 200 * 1024 * 1024);
    const el = renderGuard(makeTab("assets/scan.pdf"));
    expect(el.querySelector('[data-testid="large-note-guard"]')).toBeNull();
    expect(el.querySelector('[data-testid="editor-child"]')).not.toBeNull();
  });

  it("阈值设置变化立即生效", () => {
    pushFile("notes/mid.md", 100 * 1024);
    setLargeNoteEditorWarnKb(1024);
    const el = renderGuard(makeTab("notes/mid.md"));
    expect(el.querySelector('[data-testid="editor-child"]')).not.toBeNull();
    act(() => {
      setLargeNoteEditorWarnKb(64);
    });
    expect(el.querySelector('[data-testid="large-note-guard"]')).not.toBeNull();
    act(() => {
      setLargeNoteEditorWarnKb(1024);
    });
    expect(el.querySelector('[data-testid="editor-child"]')).not.toBeNull();
  });
});

/* ---------------- 4. shell wiring ---------------- */

describe("#404 壳层接线", () => {
  const appSource = readFileSync(join(process.cwd(), "src", "app", "App.tsx"), "utf8");

  it("状态栏挂载索引进度组件，编辑器分支包在大笔记闸门内", () => {
    expect(appSource).toContain("<IndexProgressStatus />");
    expect(appSource).toContain("<LargeNoteGuard");
    expect(appSource).toMatch(/<LargeNoteGuard[^>]*>[\s\S]{0,200}<EditorPane/);
  });
});
