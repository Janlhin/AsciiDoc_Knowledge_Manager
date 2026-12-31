// @vitest-environment jsdom
/**
 * Issue #421: renaming a file so its extension changes must switch the source
 * view's language, live-preview gate, smart lists, AsciiDoc xref/checklist
 * decorations and attribute completion in place (same CM view / handle).
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { language } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  setAutoPairMarkdown,
  setSmartLists,
} from "@core/appearance";
import { editorLivePreviewModeFacet } from "@core/editorContext";
import { setLocale } from "@core/i18n";
import { Store } from "@core/store";
import type { TabState, ViewMode } from "@core/types";
import { asciiDocLanguageSupport } from "../src/features/editor/asciidocLanguage";

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  renderPreview: vi.fn(() => "<h1>Heading</h1>"),
  isReaderTtsEnabled: vi.fn(() => false),
}));

vi.mock("@app/AppContext", () => ({ useApp: () => appRef.current }));
vi.mock("@core/i18n", () => ({
  useI18n: () => (key: string) => key,
  setLocale: vi.fn(),
  t: (key: string) => key,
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
import { adocCompletionSource } from "../src/features/editor/asciiDocAssists";

// jsdom lacks Range.getClientRects, which CodeMirror's measure path calls.
if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
}

const appRef = { current: undefined as unknown as Record<string, unknown> };
const ADOC_LANGUAGE = asciiDocLanguageSupport().language;
const DOC = "Title\n\n[%interactive]\n* [ ] task\n\n<<target.adoc>>\n";

interface FakeHandle {
  path: string;
  revision: Store<number>;
  getText: () => string;
  setText: (next: string) => void;
  createViewState: (extensions: Extension[]) => EditorState;
  attachView: (view: EditorView) => () => void;
  release: () => void;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let handle: FakeHandle;
let attachedView: EditorView | null = null;
let currentMode: ViewMode = "source";

function makeApp() {
  const text = DOC;
  attachedView = null;
  handle = {
    path: "note.md",
    revision: new Store(0),
    getText: () => text,
    setText: () => {},
    createViewState: (extensions: Extension[]) =>
      EditorState.create({ doc: text, extensions }),
    attachView: (view: EditorView) => {
      attachedView = view;
      return () => {};
    },
    release: () => {},
  };
  mocks.acquire.mockResolvedValue(handle);
  return {
    commands: { handleKeydown: () => false },
    events: { on: () => () => {} },
    metadata: {
      revision: new Store(0),
      getMetadata: () => undefined,
      resolveLink: () => null,
      resolveMarkdownLink: () => null,
      resolveAttachment: () => null,
      resolveSubpath: () => null,
      getAliasMap: () => new Map(),
    },
    plugins: { revision: new Store(0) },
    vault: {
      read: vi.fn(async () => text),
      modify: vi.fn(async () => {}),
      getFiles: () => [],
      getIndexableFiles: () => [{ path: "target.adoc", basename: "target" }],
      fileExists: () => false,
      tree: new Store(null),
    },
    workspace: {
      state: new Store({ modal: false }),
      propertiesInDocument: new Store("visible"),
      revealTarget: new Store(null),
      getActiveTab: () => null,
      setTabMode: () => {},
    },
    documents: {
      acquire: mocks.acquire,
      get: () => handle,
      getActiveView: () => null,
      setActiveView: () => {},
    },
  };
}

function makeTab(mode: ViewMode, filePath = "note.md"): TabState {
  return { id: "tab-1", filePath, title: "note", mode } as TabState;
}

async function renderPane(tab: TabState): Promise<void> {
  await act(async () => {
    root!.render(React.createElement(EditorPane, { tab, autoFocus: false }));
  });
}

/** Simulate file:renamed — the handle is retargeted in place, then the tab updates. */
async function rename(newPath: string): Promise<void> {
  await act(async () => {
    handle.path = newPath;
  });
  await renderPane(makeTab(currentMode, newPath));
}

/** Invoke CM's inputHandler facet the way the DOM input path does. */
function typeText(view: EditorView, text: string): void {
  const { from, to } = view.state.selection.main;
  const insert = () =>
    view.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      userEvent: "input.type",
    });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) {
    insert();
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = "";
  setLocale("en");
  setAutoPairMarkdown(true);
  setSmartLists(true);
  appRef.current = makeApp();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  document.body.innerHTML = "";
});

describe("issue #421 — rename extension switches source view format", () => {
  it("switches .md → .adoc in place: language, live-preview gate, xref/checklist widgets and attribute completion", async () => {
    currentMode = "live";
    await renderPane(makeTab("live"));
    const view = attachedView!;
    expect(view).not.toBeNull();
    expect(view.state.facet(language)).not.toBe(ADOC_LANGUAGE);
    expect(view.state.facet(editorLivePreviewModeFacet)).toBe(true);
    expect(view.dom.querySelector("[data-adoc-xref]")).toBeNull();
    expect(view.dom.querySelector('[data-testid="adoc-task-checkbox"]')).toBeNull();

    await rename("note.adoc");

    // Same CM view — no rebuild (undo history / selection / scroll survive).
    expect(attachedView).toBe(view);
    expect(view.state.facet(language)).toBe(ADOC_LANGUAGE);
    expect(view.state.facet(editorLivePreviewModeFacet)).toBe(false);
    expect(view.dom.querySelectorAll("[data-adoc-xref]").length).toBe(1);
    expect(view.dom.querySelectorAll('[data-testid="adoc-task-checkbox"]').length).toBe(1);

    // Attribute completion works on the renamed .adoc path.
    const source = ":to";
    const completion = adocCompletionSource(appRef.current as never, () => handle.path)({
      state: EditorState.create({ doc: source, selection: { anchor: source.length } }),
      pos: source.length,
      explicit: false,
    } as never);
    expect(completion?.options.some((o) => o.label === "toc")).toBe(true);
  });

  it("switches .adoc → .md in place: clears adoc slices and restores Markdown wrap", async () => {
    currentMode = "source";
    handle.path = "note.adoc";
    await renderPane(makeTab("source", "note.adoc"));
    const view = attachedView!;
    expect(view.state.facet(language)).toBe(ADOC_LANGUAGE);
    expect(view.dom.querySelectorAll("[data-adoc-xref]").length).toBe(1);
    expect(view.dom.querySelectorAll('[data-testid="adoc-task-checkbox"]').length).toBe(1);

    await rename("note.md");

    expect(attachedView).toBe(view);
    expect(view.state.facet(language)).not.toBe(ADOC_LANGUAGE);
    expect(view.dom.querySelector("[data-adoc-xref]")).toBeNull();
    expect(view.dom.querySelector('[data-testid="adoc-task-checkbox"]')).toBeNull();

    view.dispatch({ selection: { anchor: 0, head: 5 } }); // "Title"
    typeText(view, "=");
    expect(view.state.doc.toString().startsWith("=Title=")).toBe(true);
  });

  it("switches Markdown wrap off on .md → .adoc without rebuilding in source mode", async () => {
    currentMode = "source";
    await renderPane(makeTab("source"));
    const view = attachedView!;
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    typeText(view, "=");
    expect(view.state.doc.toString().startsWith("=Title=")).toBe(true);
    // restore the original doc for the rename assertions
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: DOC } });

    await rename("note.adoc");

    expect(attachedView).toBe(view);
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    typeText(view, "=");
    expect(view.state.doc.toString().startsWith("=Title=\n")).toBe(false);
  });
});
