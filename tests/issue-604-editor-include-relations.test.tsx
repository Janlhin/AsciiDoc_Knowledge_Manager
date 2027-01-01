// @vitest-environment jsdom
/**
 * PR #604 / CR-001: EditorPane's include-relations useMemo must degrade
 * gracefully on compat adapters that lack vault.getIndexableFiles() or whose
 * metadata entries omit `links`, instead of throwing during render.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorState, StateEffect, type Extension } from "@codemirror/state";
import { EventBus } from "@core/events";
import { Store } from "@core/store";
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
  refreshWikilinks: { of: () => StateEffect.define<null>().of(null) },
  revealFlash: () => [],
}));
vi.mock("../src/features/editor/preview", () => ({
  renderPreview: mocks.renderPreview,
  planTaskToggle: () => null,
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
  isAsciiDocPath: (path: string) => path.endsWith(".adoc"),
  renderAsciiDocPreview: vi.fn(async () => null),
}));

import { EditorPane } from "../src/features/editor/EditorPane";

const appRef = { current: undefined as unknown as Record<string, unknown> };

function makeHandle(text = "include::part.adoc[]\n") {
  return {
    path: "docs/index.adoc",
    revision: new Store(0),
    getText: () => text,
    setText: () => {},
    createViewState: (extensions: Extension[]) => EditorState.create({ doc: text, extensions }),
    attachView: () => () => {},
    release: () => {},
  };
}

function makeApp(opts: {
  vault?: Record<string, unknown>;
  getMetadata?: (path: string) => unknown;
}) {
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
        getMetadata: opts.getMetadata ?? (() => undefined),
        resolveLink: () => null,
        resolveAttachment: () => null,
        resolveMarkdownLink: () => null,
        resolveSubpath: () => null,
      },
      plugins: { revision: new Store(0) },
      vault: {
        read: vi.fn(async () => "include::part.adoc[]\n"),
        modify: vi.fn(async () => {}),
        getFiles: () => [],
        tree: new Store(null),
        ...opts.vault,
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

function makeTab(mode: ViewMode = "source"): TabState {
  return {
    id: "tab-604",
    filePath: "docs/index.adoc",
    title: "index",
    mode,
  } as TabState;
}

async function renderPane(): Promise<{ root: Root; host: HTMLDivElement }> {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(EditorPane, { tab: makeTab(), autoFocus: false }));
  });
  return { root, host };
}

describe("PR #604 EditorPane include relations graceful degradation", () => {
  beforeEach(() => {
    mocks.acquire.mockReset();
    document.body.innerHTML = "";
  });

  it("renders without throwing when vault lacks getIndexableFiles", async () => {
    const { app } = makeApp({ vault: { getIndexableFiles: undefined } });
    appRef.current = app;
    const { root, host } = await renderPane();
    try {
      expect(host.querySelector('[data-testid="include-relations-bar"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("ignores metadata entries whose links field is undefined", async () => {
    const { app } = makeApp({
      vault: {
        getIndexableFiles: () => [
          { path: "docs/index.adoc" },
          { path: "docs/part.adoc" },
          { path: "docs/broken.adoc" },
        ],
      },
      getMetadata: (path: string) =>
        path === "docs/broken.adoc" ? { path, links: undefined } : { path, links: [] },
    });
    appRef.current = app;
    const { root, host } = await renderPane();
    try {
      // The live buffer's include::part.adoc[] is still resolved.
      const bar = host.querySelector('[data-testid="include-relations-bar"]');
      expect(bar).not.toBeNull();
      expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".adoc-include-relations-link")).map(
        (b) => b.dataset.target,
      )).toEqual(["docs/part.adoc"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("does not rebuild the vault include index on unrelated note saves (#622)", async () => {
    const events = new EventBus();
    const getIndexableFiles = vi.fn(() => [
      { path: "docs/index.adoc" },
      { path: "docs/other.md" },
    ]);
    const getMetadata = vi.fn((path: string) => ({ path, links: [] }));
    const { app } = makeApp({ vault: { getIndexableFiles }, getMetadata });
    app.events = { on: events.on.bind(events) };
    appRef.current = app;
    const { root } = await renderPane();
    try {
      const filesBefore = getIndexableFiles.mock.calls.length;
      const metaBefore = getMetadata.mock.calls.length;
      await act(async () => {
        events.emit("file:modified", { path: "docs/other.md" });
        app.metadata.revision.set(app.metadata.revision.get() + 1);
      });
      expect(getIndexableFiles).toHaveBeenCalledTimes(filesBefore);
      expect(getMetadata).toHaveBeenCalledTimes(metaBefore);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
