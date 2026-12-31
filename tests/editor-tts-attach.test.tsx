// @vitest-environment jsdom
/**
 * Reading-view attachment lifecycle for the shared read-aloud session:
 * plugin disable→enable recovery, preview content refreshes, and unmount.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorState, type Extension } from "@codemirror/state";
import { Store } from "@core/store";
import type { TabState, ViewMode } from "@core/types";
import { readerTtsSession } from "@core/tts/readerTtsSession";

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  renderPreview: vi.fn(() => "<h1>Heading</h1><p>Body</p>"),
  isReaderTtsEnabled: vi.fn(() => true),
}));

vi.mock("@app/AppContext", () => ({ useApp: () => appRef.current }));
vi.mock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
vi.mock("../src/features/editor/cmExtensions", () => ({
  buildEditorExtensions: () => [],
  formatReconfigureEffects: () => [],
  clearRevealFlash: () => undefined,
  closeBracketsExtension: () => [],
  markdownWrapExtension: () => [],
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
let enabled = true;
let appHandle: Record<string, unknown>;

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
  const metadataRevision = new Store(0);
  const pluginRevision = new Store(0);
  const app = {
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
        revision: metadataRevision,
        getMetadata: () => undefined,
        resolveLink: () => null,
        resolveAttachment: () => null,
        resolveMarkdownLink: () => null,
        resolveSubpath: () => null,
      },
      plugins: { revision: pluginRevision },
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
  return { ...app, metadataRevision, pluginRevision };
}

function makeTab(mode: ViewMode): TabState {
  return { id: "tab-1", filePath: "note.md", title: "note", mode } as TabState;
}

async function renderPane(): Promise<{ root: Root; host: HTMLDivElement }> {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(EditorPane, { tab: makeTab("preview"), autoFocus: false }));
  });
  return { root, host };
}

beforeEach(() => {
  enabled = true;
  mocks.acquire.mockReset();
  mocks.renderPreview.mockReturnValue("<h1>Heading</h1><p>Body</p>");
  mocks.isReaderTtsEnabled.mockImplementation(() => enabled);
  document.body.innerHTML = "";
  const built = makeApp();
  appHandle = built.app;
  (appHandle as { __revisions: unknown }).__revisions = {
    metadata: built.metadataRevision,
    plugins: built.pluginRevision,
  };
  appRef.current = appHandle;
  readerTtsSession.dispose();
  readerTtsSession.setEnabled(true);
});

describe("reading-view TTS attachment lifecycle", () => {
  it("recaptures the shared session after the plugin is disabled and re-enabled", async () => {
    const { root } = await renderPane();
    try {
      expect(readerTtsSession.getSnapshot().chunkCount).toBeGreaterThan(0);

      // App reacts to a plugin toggle by updating the shared session and the
      // plugin revision that re-renders the pane.
      enabled = false;
      await act(async () => {
        (appHandle.__revisions as { plugins: Store<number> }).plugins.set(1);
        readerTtsSession.setEnabled(false);
      });
      expect(readerTtsSession.getSnapshot().chunkCount).toBe(0);

      enabled = true;
      await act(async () => {
        (appHandle.__revisions as { plugins: Store<number> }).plugins.set(2);
        readerTtsSession.setEnabled(true);
      });
      expect(readerTtsSession.getSnapshot().chunkCount).toBeGreaterThan(0);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the session across preview HTML refreshes and detaches on unmount", async () => {
    const detach = vi.spyOn(readerTtsSession, "detach");
    const { root } = await renderPane();
    try {
      expect(readerTtsSession.getSnapshot().chunkCount).toBeGreaterThan(0);
      detach.mockClear();

      mocks.renderPreview.mockReturnValue("<h1>Updated heading</h1><p>Body</p>");
      await act(async () => {
        (appHandle.__revisions as { metadata: Store<number> }).metadata.set(1);
      });
      expect(detach).not.toHaveBeenCalled();
      expect(readerTtsSession.getSnapshot().chunkCount).toBeGreaterThan(0);

      await act(async () => root.unmount());
      expect(detach).toHaveBeenCalled();
      expect(readerTtsSession.getSnapshot().chunkCount).toBe(0);
    } finally {
      detach.mockRestore();
    }
  });
});
