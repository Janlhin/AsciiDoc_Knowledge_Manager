// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorState, type Extension } from "@codemirror/state";
import { Store } from "@core/store";
import { showInlineTitle } from "@core/appearance";
import type { TabState, ViewMode } from "@core/types";

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  renderPreview: vi.fn(() => "<h1>Heading</h1>"),
  isReaderTtsEnabled: vi.fn(() => false),
}));

vi.mock("@app/AppContext", () => ({ useApp: () => appRef.current }));
vi.mock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
vi.mock("../src/features/editor/cmExtensions", () => ({
  buildEditorExtensions: () => [],
  formatReconfigureEffects: () => [],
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
vi.mock("../src/features/editor/preview", () => ({
  renderPreview: mocks.renderPreview,
  toggleTaskOnLine: () => null,
}));
vi.mock("../src/features/editor/embeds", () => ({
  getEmbedUrl: () => null,
  hydrateEmbeds: vi.fn(async () => {}),
}));
vi.mock("../src/features/editor/codeCopy", () => ({ hydrateCodeCopy: () => {} }));
vi.mock("../src/features/editor/PropertiesPanel", () => ({ PropertiesPanel: () => null }));
vi.mock("../src/features/editor/BacklinksInDocument", () => ({ BacklinksInDocument: () => null }));
vi.mock("../src/features/editor/IncludeWarningBar", () => ({ IncludeWarningBar: () => null }));
vi.mock("../src/features/readerTts/ReaderTtsBar", () => ({ ReaderTtsBar: () => null }));
vi.mock("../src/features/readerTts/readerTtsEnabled", () => ({
  isReaderTtsEnabled: mocks.isReaderTtsEnabled,
}));
vi.mock("@core/asciidoctorPreview", () => ({
  isAsciiDocPath: () => false,
  renderAsciiDocPreview: vi.fn(async () => null),
}));

import { EditorPane } from "../src/features/editor/EditorPane";

const appRef = { current: undefined as unknown as Record<string, unknown> };

function makeText(): string {
  return "# Heading\n\nBody\n";
}

function makeHandle() {
  const text = makeText();
  return {
    path: "note.md",
    revision: new Store(0),
    getText: () => text,
    setText: () => {},
    createViewState: (extensions: Extension[]) => EditorState.create({ doc: text, extensions }),
    attachView: () => () => {},
    release: () => {},
  };
}

function makeApp() {
  const handle = makeHandle();
  mocks.acquire.mockResolvedValue(handle);
  return {
    handle,
    app: {
      documents: {
        acquire: mocks.acquire,
        get: () => handle,
        getActiveView: () => null,
        setActiveView: () => {},
      },
      events: { on: () => () => {} },
      metadata: {
        revision: new Store(0),
        getMetadata: () => undefined,
        resolveLink: () => null,
        resolveAttachment: () => null,
        resolveMarkdownLink: () => null,
        resolveSubpath: () => null,
      },
      plugins: { revision: new Store(0) },
      vault: {
        read: vi.fn(async () => makeText()),
        modify: vi.fn(async () => {}),
        getFiles: () => [],
        tree: new Store(null),
      },
      workspace: {
        state: new Store({ modal: false }),
        propertiesInDocument: new Store("visible"),
        revealTarget: new Store(null),
        getActiveTab: () => null,
        requestSearch: () => {},
        setTabMode: () => {},
      },
    },
  };
}

function makeTab(mode: ViewMode): TabState {
  return {
    id: "tab-1",
    filePath: "note.md",
    title: "note",
    mode,
  } as TabState;
}

async function renderPane(mode: ViewMode): Promise<{ root: Root; host: HTMLDivElement }> {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(EditorPane, { tab: makeTab(mode), autoFocus: false }));
  });
  return { root, host };
}

describe("inline title mode gating (#257)", () => {
  beforeEach(() => {
    mocks.acquire.mockReset();
    showInlineTitle.set(true);
    document.body.innerHTML = "";
    const { app } = makeApp();
    appRef.current = app;
  });

  it.each<ViewMode>(["source", "live"])(
    "renders inline-title in %s mode when showInlineTitle is on",
    async (mode) => {
      const { root, host } = await renderPane(mode);
      try {
        const title = host.querySelector('[data-testid="inline-title"]');
        expect(title).not.toBeNull();
        expect(title?.textContent).toBe("note");
        expect(host.querySelector('[data-testid="cm-editor"]')).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
      }
    },
  );

  it("does not render inline-title in preview mode", async () => {
    const { root, host } = await renderPane("preview");
    try {
      expect(host.querySelector('[data-testid="inline-title"]')).toBeNull();
      expect(host.querySelector('[data-testid="inline-title-input"]')).toBeNull();
      expect(host.querySelector('[data-testid="preview"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps inline-title hidden in preview and visible in source across mode switches", async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(EditorPane, { tab: makeTab("live"), autoFocus: false }));
      });
      expect(host.querySelector('[data-testid="inline-title"]')).not.toBeNull();
      const cmHost = host.querySelector('[data-testid="cm-editor"]');

      await act(async () => {
        root.render(React.createElement(EditorPane, { tab: makeTab("preview"), autoFocus: false }));
      });
      expect(host.querySelector('[data-testid="inline-title"]')).toBeNull();

      await act(async () => {
        root.render(React.createElement(EditorPane, { tab: makeTab("source"), autoFocus: false }));
      });
      expect(host.querySelector('[data-testid="inline-title"]')).not.toBeNull();
      // cm-host is a fresh mount after the preview round-trip, so only compare
      // that the element exists (R94 protects live↔source, not preview↔editor).
      expect(host.querySelector('[data-testid="cm-editor"]')).not.toBeNull();
      expect(cmHost).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("respects showInlineTitle off in source mode", async () => {
    showInlineTitle.set(false);
    const { root, host } = await renderPane("source");
    try {
      expect(host.querySelector('[data-testid="inline-title"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("does not remount cm-host when showInlineTitle toggles in live mode (R94)", async () => {
    const { root, host } = await renderPane("live");
    try {
      const cmHost = host.querySelector('[data-testid="cm-editor"]');
      expect(cmHost).not.toBeNull();
      await act(async () => showInlineTitle.set(false));
      expect(host.querySelector('[data-testid="inline-title"]')).toBeNull();
      await act(async () => showInlineTitle.set(true));
      expect(host.querySelector('[data-testid="inline-title"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cm-editor"]')).toBe(cmHost);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
