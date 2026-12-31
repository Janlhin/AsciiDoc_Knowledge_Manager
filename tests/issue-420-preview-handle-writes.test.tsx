// @vitest-environment jsdom
/**
 * #420: reading-view property edits and task checkbox toggles must go through
 * the shared DocumentHandle's checked save path (applyExternalEdits), NOT
 * setText + bare vault.modify. Otherwise an in-flight debounce save clobbers
 * the edit and external concurrent changes are silently overwritten.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EventBus } from "@core/events";
import { DocumentManager } from "@core/documents";
import type { BaseVersion, Vault, WriteOutcome } from "@core/vault";
import { Store } from "@core/store";
import type { PropertyEdit } from "@core/properties";
import type { TabState, ViewMode } from "@core/types";

const mocks = vi.hoisted(() => ({
  applyEditRef: { current: null as ((edit: PropertyEdit) => void) | null },
  isAsciiDocPath: (p: string) => p.endsWith(".adoc"),
  adocHtml: '<input type="checkbox" class="task-checkbox" data-line="0" data-source-text="* [ ] task">',
}));

vi.mock("@app/AppContext", () => ({ useApp: () => appRef.current }));
vi.mock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
vi.mock("../src/features/editor/cmExtensions", () => ({
  buildEditorExtensions: () => [],
  clearRevealFlash: () => undefined,
  closeBracketsExtension: () => [],
  markdownWrapExtension: () => [],
  markdownAssistFormat: (f: string) => f === "md" || f === "txt",
  adocAssistExtensions: () => [],
  adocSmartListExtension: () => [],
  smartListExtension: () => [],
  vimExtension: () => [],
  editorModeExtensions: () => [],
  indentExtensions: () => [],
  refreshProperties: { of: () => ({}) },
  refreshWikilinks: { of: () => ({}) },
  revealFlash: () => [],
}));
vi.mock("../src/features/editor/embeds", () => ({
  getEmbedUrl: () => null,
  hydrateEmbeds: vi.fn(async () => {}),
}));
vi.mock("../src/features/editor/codeCopy", () => ({ hydrateCodeCopy: () => {} }));
vi.mock("../src/features/editor/markdownPostProcess", () => ({
  runMarkdownPostProcessors: () => null,
}));
vi.mock("../src/features/editor/PropertiesPanel", () => ({
  PropertiesPanel: ({ applyEdit }: { applyEdit: (edit: PropertyEdit) => void }) => {
    mocks.applyEditRef.current = applyEdit;
    return null;
  },
}));
vi.mock("../src/features/editor/BacklinksInDocument", () => ({ BacklinksInDocument: () => null }));
vi.mock("../src/features/editor/IncludeWarningBar", () => ({ IncludeWarningBar: () => null }));
vi.mock("../src/features/readerTts/ReaderTtsBar", () => ({ ReaderTtsBar: () => null }));
vi.mock("../src/features/readerTts/readerTtsEnabled", () => ({
  isReaderTtsEnabled: () => false,
}));
vi.mock("@core/asciidoctorPreview", () => ({
  isAsciiDocPath: (p: string) => mocks.isAsciiDocPath(p),
  renderAsciiDocPreview: vi.fn(async () => ({
    html: mocks.adocHtml,
    warnings: [],
    checklistMarkers: [],
  })),
}));
vi.mock("@core/rstDjotPreview", () => ({
  isRstDjotPath: () => false,
  renderRstDjotPreview: () => "",
}));
vi.mock("@core/security", () => ({ restrictAdocPassthrough: { get: () => false } }));

import { EditorPane } from "../src/features/editor/EditorPane";

const appRef = { current: undefined as unknown as Record<string, unknown> };

interface StubVault {
  files: Map<string, string>;
  checkedCalls: Array<{ path: string; content: string; expected: BaseVersion }>;
  modify: ReturnType<typeof vi.fn>;
  checkImpl: (path: string, content: string, expected: BaseVersion) => Promise<WriteOutcome>;
}

/** Vault stub with real baseline-checked write semantics (mirrors the adapter). */
function makeVault(seed: Record<string, string>): StubVault {
  const files = new Map(Object.entries(seed));
  const checkedCalls: StubVault["checkedCalls"] = [];
  const stub: StubVault = {
    files,
    checkedCalls,
    modify: vi.fn(async (p: string, c: string) => {
      files.set(p, c);
    }),
    checkImpl: async (p, c, expected) => {
      const disk = files.get(p);
      if (disk === undefined) return { status: "conflict", current: null };
      if (expected.content !== undefined && expected.content !== disk) {
        return { status: "conflict", current: { mtimeMs: 2000, size: disk.length } };
      }
      files.set(p, c);
      return { status: "ok", current: { mtimeMs: 3000, size: c.length } };
    },
  };
  const vault = {
    files,
    fileExists: (p: string) => files.has(p),
    read: async (p: string) => files.get(p) ?? "",
    readFresh: async (p: string) => files.get(p) ?? "",
    getFiles: () => [],
    tree: new Store(null),
    modify: stub.modify,
    create: async (p: string, c: string) => {
      if (files.has(p)) throw new Error(`File already exists: ${p}`);
      files.set(p, c);
    },
    uniquePath: (folder: string, base: string, ext: string) =>
      `${folder ? folder + "/" : ""}${base}${ext ? "." + ext : ""}`,
    stat: async (p: string) =>
      files.has(p) ? { mtimeMs: 1000, size: files.get(p)!.length } : null,
    writeFileChecked: async (p: string, c: string, expected: BaseVersion) => {
      checkedCalls.push({ path: p, content: c, expected });
      return stub.checkImpl(p, c, expected);
    },
  } as unknown as Vault;
  return Object.assign(vault, stub);
}

function makeApp(seed: Record<string, string>) {
  const events = new EventBus();
  const vault = makeVault(seed);
  const documents = new DocumentManager(vault, events);
  const app = {
    documents,
    events,
    metadata: {
      revision: new Store(0),
      getMetadata: () => undefined,
      resolveLink: () => null,
      resolveAttachment: () => null,
      resolveMarkdownLink: () => null,
      resolveSubpath: () => null,
    },
    plugins: { revision: new Store(0) },
    vault,
    workspace: {
      state: new Store({ modal: false }),
      propertiesInDocument: new Store("visible"),
      revealTarget: new Store(null),
      getActiveTab: () => null,
      requestSearch: () => {},
      setTabMode: () => {},
    },
  };
  appRef.current = app;
  return app;
}

function makeTab(filePath: string, mode: ViewMode = "preview"): TabState {
  return { id: "tab-1", filePath, title: filePath, mode } as TabState;
}

async function renderPane(tab: TabState): Promise<{ root: Root; host: HTMLDivElement }> {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.applyEditRef.current = null;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(EditorPane, { tab, autoFocus: false }));
  });
  return { root, host };
}

beforeEach(() => {
  document.body.innerHTML = "";
  mocks.adocHtml = '<input type="checkbox" class="task-checkbox" data-line="0" data-source-text="* [ ] task">';
});

describe("#420 reading-view writes go through DocumentHandle", () => {
  it("property edit in reading view uses the checked save path and marks the handle dirty", async () => {
    const src = "---\ntitle: Old\n---\nBody";
    const { documents, vault } = makeApp({ "note.md": src });
    const { root } = await renderPane(makeTab("note.md"));
    try {
      const handle = await documents.acquire("note.md");
      const from = src.indexOf("Old");
      await act(async () => {
        mocks.applyEditRef.current?.({ from, to: from + 3, insert: "New" });
      });

      expect(handle.dirty).toBe(true);
      expect(vault.modify).not.toHaveBeenCalled();
      await act(async () => { await documents.flushAll(); });
      expect(vault.checkedCalls.length).toBeGreaterThan(0);
      expect(vault.files.get("note.md")).toBe("---\ntitle: New\n---\nBody");
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("property edit survives an in-flight debounce save holding older text", async () => {
    const src = "---\ntitle: Old\n---\nBody";
    const { documents, vault } = makeApp({ "note.md": src });
    const { root } = await renderPane(makeTab("note.md"));
    try {
      const handle = await documents.acquire("note.md");
      // A pending local edit whose save is in flight with the OLD text.
      await act(async () => { handle.applyExternalEdits([{ from: src.length, to: src.length, insert: "\nA" }]); });
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const ready = new Promise<void>((r) => { entered = r; });
      const realCheck = vault.checkImpl;
      vault.checkImpl = async (p, c, expected) => {
        entered();
        await gate;
        return realCheck(p, c, expected);
      };
      const inFlight = handle.flush();
      await Promise.race([ready, new Promise<void>((r) => setTimeout(r, 40))]);

      const from = src.indexOf("Old");
      await act(async () => {
        mocks.applyEditRef.current?.({ from, to: from + 3, insert: "New" });
      });
      await act(async () => { release(); await inFlight; });
      await act(async () => { await documents.flushAll(); });

      expect(vault.modify).not.toHaveBeenCalled();
      expect(vault.files.get("note.md")).toBe("---\ntitle: New\n---\nBody\nA");
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("property edit detects a concurrent external change instead of silently overwriting", async () => {
    const src = "---\ntitle: Old\n---\nBody";
    const { documents, vault, events } = makeApp({ "note.md": src });
    const onConflict = vi.fn();
    events.on("document:conflict", onConflict);
    const { root } = await renderPane(makeTab("note.md"));
    try {
      const handle = await documents.acquire("note.md");
      // External writer changed disk after the handle captured its baseline.
      vault.files.set("note.md", "---\ntitle: External\n---\nBody");
      const from = src.indexOf("Old");
      await act(async () => {
        mocks.applyEditRef.current?.({ from, to: from + 3, insert: "New" });
      });
      await act(async () => { await documents.flushAll(); });

      expect(vault.modify).not.toHaveBeenCalled();
      expect(vault.files.get("note.md")).toBe("---\ntitle: External\n---\nBody");
      expect(onConflict).toHaveBeenCalledWith({ path: "note.md" });
      expect(handle.isConflicted()).toBe(true);
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("markdown task checkbox toggle uses the checked save path", async () => {
    const src = "- [ ] task\n";
    const { documents, vault } = makeApp({ "note.md": src });
    const { root, host } = await renderPane(makeTab("note.md"));
    try {
      const handle = await documents.acquire("note.md");
      const checkbox = host.querySelector<HTMLInputElement>("input.task-checkbox");
      expect(checkbox).not.toBeNull();
      await act(async () => {
        checkbox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });

      expect(handle.dirty).toBe(true);
      expect(vault.modify).not.toHaveBeenCalled();
      await act(async () => { await documents.flushAll(); });
      expect(vault.checkedCalls.length).toBeGreaterThan(0);
      expect(vault.files.get("note.md")).toBe("- [x] task\n");
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("markdown task checkbox toggle on a non-first line flips only that marker", async () => {
    const src = "intro line\n- [ ] second-line task\n";
    const { documents, vault } = makeApp({ "note.md": src });
    const { root, host } = await renderPane(makeTab("note.md"));
    try {
      const handle = await documents.acquire("note.md");
      const checkboxes = host.querySelectorAll<HTMLInputElement>("input.task-checkbox");
      const checkbox = Array.from(checkboxes).find((c) => c.dataset.line === "1");
      expect(checkbox).not.toBeNull();
      await act(async () => {
        checkbox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });

      expect(handle.dirty).toBe(true);
      expect(vault.modify).not.toHaveBeenCalled();
      await act(async () => { await documents.flushAll(); });
      expect(vault.checkedCalls.length).toBeGreaterThan(0);
      expect(vault.files.get("note.md")).toBe("intro line\n- [x] second-line task\n");
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("markdown task checkbox toggle does not clobber an in-flight debounce save", async () => {
    const src = "- [ ] task\n";
    const { documents, vault } = makeApp({ "note.md": src });
    const { root, host } = await renderPane(makeTab("note.md"));
    try {
      const handle = await documents.acquire("note.md");
      await act(async () => { handle.applyExternalEdits([{ from: src.length, to: src.length, insert: "tail\n" }]); });
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const ready = new Promise<void>((r) => { entered = r; });
      const realCheck = vault.checkImpl;
      vault.checkImpl = async (p, c, expected) => {
        entered();
        await gate;
        return realCheck(p, c, expected);
      };
      const inFlight = handle.flush();
      await Promise.race([ready, new Promise<void>((r) => setTimeout(r, 40))]);

      const checkbox = host.querySelector<HTMLInputElement>("input.task-checkbox");
      expect(checkbox).not.toBeNull();
      await act(async () => {
        checkbox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      await act(async () => { release(); await inFlight; });
      await act(async () => { await documents.flushAll(); });

      expect(vault.modify).not.toHaveBeenCalled();
      expect(vault.files.get("note.md")).toBe("- [x] task\ntail\n");
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("markdown task checkbox toggle detects a concurrent external change", async () => {
    const src = "- [ ] task\n";
    const { documents, vault, events } = makeApp({ "note.md": src });
    const onConflict = vi.fn();
    events.on("document:conflict", onConflict);
    const { root, host } = await renderPane(makeTab("note.md"));
    try {
      const handle = await documents.acquire("note.md");
      vault.files.set("note.md", "- [ ] external\n");
      const checkbox = host.querySelector<HTMLInputElement>("input.task-checkbox");
      expect(checkbox).not.toBeNull();
      await act(async () => {
        checkbox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      await act(async () => { await documents.flushAll(); });

      expect(vault.modify).not.toHaveBeenCalled();
      expect(vault.files.get("note.md")).toBe("- [ ] external\n");
      expect(onConflict).toHaveBeenCalledWith({ path: "note.md" });
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("asciidoc task checkbox toggle uses the checked save path", async () => {
    const src = "* [ ] task\n";
    const { documents, vault } = makeApp({ "note.adoc": src });
    const { root, host } = await renderPane(makeTab("note.adoc"));
    try {
      const handle = await documents.acquire("note.adoc");
      const checkbox = host.querySelector<HTMLInputElement>("input.task-checkbox");
      expect(checkbox).not.toBeNull();
      await act(async () => {
        checkbox!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(handle.dirty).toBe(true);
      expect(vault.modify).not.toHaveBeenCalled();
      await act(async () => { await documents.flushAll(); });
      expect(vault.checkedCalls.length).toBeGreaterThan(0);
      expect(vault.files.get("note.adoc")).toBe("* [x] task\n");
      handle.release();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
