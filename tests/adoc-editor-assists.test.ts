// @vitest-environment jsdom
/**
 * Format-aware default editing mode and syntax assists.
 *
 * Covers the AsciiDoc-first opening mode, Markdown-assist format gating,
 * AsciiDoc typing assists, line-break ownership, toggle persistence and
 * Markdown non-regression.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultEditMode,
  defaultNewTabMode,
  resolveDefaultNewTabMode,
  setAutoPairMarkdown,
  setDefaultEditMode,
  setDefaultNewTabMode,
  setHideReferenceMarks,
  setSmartLists,
  strictLineBreaks,
  strictLineBreaksForPath,
} from "@core/appearance";
import { editorLivePreviewModeFacet } from "@core/editorContext";
import type { GeodeApp } from "@app/AppContext";
import {
  adocAssistExtensions,
  adocAttributeColonInput,
  adocBlockDelimiterEnter,
  adocCompletionSource,
  adocListEnter,
  adocPlusBreakInput,
  adocShortXrefInput,
  adocWrapInput,
} from "../src/features/editor/asciiDocAssists";
import {
  buildEditorExtensions,
  editorModeExtensions,
  markdownAssistFormat,
} from "../src/features/editor/cmExtensions";
import { formatOfPath } from "@core/parsers/indexable";
import { Workspace } from "@core/workspace/Workspace";
import { EventBus } from "@core/events";
import { Store } from "@core/store";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function withView(doc: string, extensions: Parameters<typeof EditorState.create>[0]["extensions"]): EditorView {
  const host = document.createElement("div");
  document.body.appendChild(host);
  return new EditorView({ state: EditorState.create({ doc, extensions }), parent: host });
}

/** Invoke the CM inputHandler facet the way the DOM input path does. */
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

function pressEnter(view: EditorView): void {
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

function makeApp(): GeodeApp {
  return {
    commands: { handleKeydown: () => false },
    metadata: {
      revision: new Store(0),
      getMetadata: () => undefined,
      resolveLink: () => null,
      resolveMarkdownLink: () => null,
      resolveAttachment: () => null,
      getAliasMap: () => new Map(),
    },
    vault: {
      getFiles: () => [],
      getIndexableFiles: () => [],
      fileExists: () => false,
      tree: new Store(null),
    },
    workspace: {
      propertiesInDocument: new Store("visible"),
      state: new Store({ modal: false }),
      revealTarget: new Store(null),
      getActiveTab: () => null,
      setTabMode: () => {},
    },
    documents: { getActiveView: () => null, setActiveView: () => {} },
    events: { on: () => () => {} },
    plugins: { revision: new Store(0) },
  } as unknown as GeodeApp;
}

/** Build the same extension stack EditorPane uses for one file path. */
function makeEditor(path: string, doc: string, mode: "live" | "source" = "source"): EditorView {
  const format = formatOfPath(path);
  return withView(
    doc,
    buildEditorExtensions({
      app: makeApp(),
      getPath: () => path,
      mode,
      modeCompartment: new Compartment(),
      lineNumberCompartment: new Compartment(),
      indentCompartment: new Compartment(),
      closeBracketsCompartment: new Compartment(),
      markdownWrapCompartment: new Compartment(),
      smartListCompartment: new Compartment(),
      adocAssistCompartment: new Compartment(),
      vimCompartment: new Compartment(),
      foldServiceCompartment: new Compartment(),
      compatExtensionCompartment: new Compartment(),
      languageCompartment: new Compartment(),
      format,
    }),
  );
}

beforeEach(() => {
  localStorage.clear();
  defaultNewTabMode.set("source");
  defaultEditMode.set("source");
  setAutoPairMarkdown(true);
  setSmartLists(true);
  setHideReferenceMarks(true);
  strictLineBreaks.set(false);
  document.body.innerHTML = "";
});

afterEach(() => {
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("opening mode by format", () => {
  it("defaults to source overall and for .adoc, while .md keeps live preview", async () => {
    vi.resetModules();
    const fresh = await import("../src/core/appearance");
    expect(fresh.defaultNewTabMode.get()).toBe("source");
    expect(fresh.defaultEditMode.get()).toBe("source");
    expect(fresh.resolveDefaultNewTabMode("Notes/Intro.adoc")).toBe("source");
    expect(fresh.resolveDefaultNewTabMode("Notes/Intro.rst")).toBe("source");
    expect(fresh.resolveDefaultNewTabMode("Notes/Intro.md")).toBe("live");
    expect(localStorage.getItem("geode.defaultNewTabMode")).toBeNull();
  });

  it("honours and persists an explicit preference, except .adoc never enters markdown live preview", () => {
    setDefaultNewTabMode("preview");
    expect(resolveDefaultNewTabMode("a.adoc")).toBe("preview");
    expect(resolveDefaultNewTabMode("a.md")).toBe("preview");

    setDefaultEditMode("source");
    setDefaultNewTabMode("source");
    expect(localStorage.getItem("geode.defaultNewTabMode")).toBe("source");
    expect(resolveDefaultNewTabMode("a.adoc")).toBe("source");
    expect(resolveDefaultNewTabMode("a.md")).toBe("source");

    setDefaultNewTabMode("live");
    expect(resolveDefaultNewTabMode("a.md")).toBe("live");
    expect(resolveDefaultNewTabMode("a.adoc")).toBe("source");
  });

  it("opens new tabs through the format-aware resolver", () => {
    const ws = new Workspace(new EventBus());
    ws.openFile("Intro.adoc", { newTab: true, focus: true });
    expect(ws.getActiveTab()?.mode).toBe("source");
    ws.openFile("Notes.md", { newTab: true, focus: true });
    expect(ws.getActiveTab()?.mode).toBe("live");

    setDefaultNewTabMode("preview");
    ws.openFile("Other.adoc", { newTab: true, focus: true });
    expect(ws.getActiveTab()?.mode).toBe("preview");

    setDefaultNewTabMode("live");
    ws.openFile("Third.adoc", { newTab: true, focus: true });
    expect(ws.getActiveTab()?.mode).toBe("source");
  });

  it("does not inherit Markdown Live Preview when openFile replaces a tab with .adoc", () => {
    const ws = new Workspace(new EventBus());
    ws.openFile("Notes.md", { newTab: true, focus: true });
    expect(ws.getActiveTab()?.mode).toBe("live");

    // In-place replacement (xref from a .md live tab) must never leave "live" on .adoc.
    ws.openFile("Target.adoc");
    expect(ws.getActiveTab()?.filePath).toBe("Target.adoc");
    expect(ws.getActiveTab()?.mode).toBe("source");
    expect(ws.getActivePane()?.tabs).toHaveLength(1);

    // Even with an explicit "live" default preference, .adoc stays out of live preview.
    setDefaultNewTabMode("live");
    ws.openFile("Back.md", { newTab: true, focus: true });
    expect(ws.getActiveTab()?.mode).toBe("live");
    ws.openFile("Again.adoc");
    expect(ws.getActiveTab()?.mode).toBe("source");

    // Reading ("preview") mode is preserved for .adoc and across .md→.md navigation.
    const tab = ws.getActiveTab();
    expect(tab).toBeDefined();
    ws.setTabMode(tab!.id, "preview");
    ws.openFile("Reader.adoc");
    expect(ws.getActiveTab()?.mode).toBe("preview");
    ws.openFile("Reader.md");
    expect(ws.getActiveTab()?.mode).toBe("preview");
  });

  it("never installs markdown live preview decorations for .adoc", () => {
    const app = {} as unknown as GeodeApp;
    const adocState = EditorState.create({
      doc: "= Title\n",
      extensions: editorModeExtensions(app, () => "a.adoc", "live", true, "adoc"),
    });
    expect(adocState.facet(editorLivePreviewModeFacet)).toBe(false);

    const mdState = EditorState.create({
      doc: "# Title\n",
      extensions: editorModeExtensions(app, () => "a.md", "live", true, "md"),
    });
    expect(mdState.facet(editorLivePreviewModeFacet)).toBe(true);
  });
});

describe("markdown syntax assists are format-gated", () => {
  it("routes Markdown assists only to .md and .txt", () => {
    expect(markdownAssistFormat("md")).toBe(true);
    expect(markdownAssistFormat("txt")).toBe(true);
    expect(markdownAssistFormat("adoc")).toBe(false);
    expect(markdownAssistFormat("rst")).toBe(false);
    expect(markdownAssistFormat("djot")).toBe(false);
  });

  it("does not apply markdown wrap or markdown list continuation to .adoc", () => {
    const adoc = makeEditor("Notes/Intro.adoc", "= Title\n");
    try {
      adoc.dispatch({ selection: { anchor: 2, head: 7 } }); // "Title"
      typeText(adoc, "="); // markdown wrap would produce "= =Title=\n"; AsciiDoc view must not
      expect(adoc.state.doc.toString()).toBe("= =\n");

      // Markdown blockquote continuation belongs to markdownKeymap only.
      adoc.dispatch({ changes: { from: 0, to: adoc.state.doc.length, insert: "> quote" }, selection: { anchor: 7 } });
      pressEnter(adoc);
      expect(adoc.state.doc.toString()).toBe("> quote\n");
    } finally {
      adoc.destroy();
    }
  });

  it("keeps Markdown wrap and list continuation intact on .md", () => {
    const md = makeEditor("Notes/Intro.md", "Title");
    try {
      md.dispatch({ selection: { anchor: 0, head: 5 } });
      typeText(md, "=");
      expect(md.state.doc.toString()).toBe("=Title=");

      md.dispatch({ changes: { from: 0, to: md.state.doc.length, insert: "* item" }, selection: { anchor: 6 } });
      pressEnter(md);
      expect(md.state.doc.toString()).toBe("* item\n* ");
    } finally {
      md.destroy();
    }
  });

  it("disables all assists when the toggles are off", () => {
    setAutoPairMarkdown(false);
    setSmartLists(false);
    const md = makeEditor("Notes/Intro.md", "Title");
    const adoc = makeEditor("Notes/Intro.adoc", "<<");
    try {
      md.dispatch({ selection: { anchor: 0, head: 5 } });
      typeText(md, "=");
      expect(md.state.doc.toString()).toBe("=");
      md.dispatch({ changes: { from: 0, to: md.state.doc.length, insert: "* item" }, selection: { anchor: 6 } });
      pressEnter(md);
      expect(md.state.doc.toString()).toBe("* item\n");

      adoc.dispatch({ selection: { anchor: 2 } });
      typeText(adoc, "<");
      expect(adoc.state.doc.toString()).toBe("<<<");
      adoc.dispatch({ changes: { from: 0, to: adoc.state.doc.length, insert: "* item" }, selection: { anchor: 6 } });
      pressEnter(adoc);
      expect(adoc.state.doc.toString()).toBe("* item\n");
    } finally {
      md.destroy();
      adoc.destroy();
    }
  });

  it("never applies Markdown Live Preview to .adoc even when live mode is selected", () => {
    const adoc = makeEditor("Notes/Intro.adoc", "Title", "live");
    try {
      expect(adoc.state.facet(editorLivePreviewModeFacet)).toBe(false);
      adoc.dispatch({ selection: { anchor: 0, head: 5 } });
      typeText(adoc, "=");
      expect(adoc.state.doc.toString()).toBe("=");
    } finally {
      adoc.destroy();
    }
  });

  it("persists syntax-assist toggles and applies them on a fresh load", async () => {
    setAutoPairMarkdown(false);
    setSmartLists(false);
    setHideReferenceMarks(false);
    expect(localStorage.getItem("geode.autoPairMarkdown")).toBe("false");
    expect(localStorage.getItem("geode.smartLists")).toBe("false");
    expect(localStorage.getItem("geode.hideReferenceMarks")).toBe("false");

    vi.resetModules();
    const reloaded = await import("../src/core/appearance");
    expect(reloaded.autoPairMarkdown.get()).toBe(false);
    expect(reloaded.smartLists.get()).toBe(false);
    expect(reloaded.hideReferenceMarks.get()).toBe(false);

    setAutoPairMarkdown(true);
    setSmartLists(true);
    setHideReferenceMarks(true);
  });

  it("wires the format gates and compartments in the extension stack", () => {
    const src = read("src/features/editor/cmExtensions.ts").replace(/\r\n/g, "\n");
    expect(src).toContain("adocAssistCompartment.of(isAdoc ? adocAssistExtensions(autoPairMarkdown.get()) : [])");
    expect(src).toMatch(/markdownWrapCompartment\.of\(\s+isMarkdownAssist \? markdownWrapExtension\(autoPairMarkdown\.get\(\)\) : \[\],/);
    expect(src).toContain("adocCompletionSource(app, getPath)");
    const pane = read("src/features/editor/EditorPane.tsx").replace(/\r\n/g, "\n");
    expect(pane).toContain("strictLineBreaksForPath(handle.path, strict)");
    expect(pane).toContain("adocAssistCompartmentRef.current = null");
    expect(pane.replace(/\r\n/g, "\n")).toContain(
      'adocCompartment.reconfigure(fmt === "adoc" ? adocAssistExtensions(autoPairMd) : [])',
    );
  });
});

describe("AsciiDoc typing assists", () => {
  it("wraps selections with AsciiDoc inline delimiters", () => {
    const doc = "hello world";
    expect(adocWrapInput(doc, 0, 5, "*")?.changes.insert).toBe("*hello*");
    expect(adocWrapInput(doc, 0, 5, "`")?.changes.insert).toBe("`hello`");
    expect(adocWrapInput(doc, 0, 5, "+")?.changes.insert).toBe("+hello+");
    expect(adocWrapInput(doc, 0, 5, "=")).toBeNull();
    expect(adocWrapInput(doc, 3, 3, "*")).toBeNull();
  });

  it("auto-pairs <<…>> xrefs", () => {
    expect(adocShortXrefInput("<<", 2, 2, "<")).toEqual({
      changes: { from: 1, to: 2, insert: "<<>>" },
      selection: { anchor: 3, head: 3 },
    });
    expect(adocShortXrefInput("<<>>", 2, 2, "<")).toBeNull();
    expect(adocShortXrefInput("----\n<<", 7, 7, "<")).toBeNull();
  });

  it("completes :name: attribute lines", () => {
    expect(adocAttributeColonInput(":toc", 4, 4, ":")).toEqual({
      changes: { from: 4, to: 4, insert: ": " },
      selection: { anchor: 6, head: 6 },
    });
    expect(adocAttributeColonInput(":toc: font", 10, 10, ":")).toBeNull();
  });

  it("pairs delimited blocks on Enter without duplicating a closer", () => {
    const open = adocBlockDelimiterEnter("A paragraph\n\n----", 17, 17);
    expect(open).toEqual({
      changes: { from: 17, to: 17, insert: "\n\n----" },
      selection: { anchor: 18, head: 18 },
    });
    const closer = adocBlockDelimiterEnter("----\ncode\n----", 14, 14);
    expect(closer).toBeNull();
    const indented = adocBlockDelimiterEnter("  ====", 6, 6);
    expect(indented?.changes.insert).toBe("\n\n  ====");
    expect(adocBlockDelimiterEnter("----\ncode", 9, 9)).toBeNull();
  });

  it("continues lists and exits empty list items", () => {
    expect(adocListEnter("* first", 7, 7)?.changes.insert).toBe("\n* ");
    expect(adocListEnter("1. one", 6, 6)?.changes.insert).toBe("\n1. ");
    expect(adocListEnter("* ", 2, 2)).toEqual({
      changes: { from: 0, to: 2, insert: "" },
      selection: { anchor: 0, head: 0 },
    });
  });

  it("inserts an explicit + hard line break assist", () => {
    expect(adocPlusBreakInput("first line\n", 11, 11, "+")).toEqual({
      changes: { from: 10, to: 11, insert: " +\n" },
      selection: { anchor: 13, head: 13 },
    });
    expect(adocPlusBreakInput("first line\n\nsecond", 12, 12, "+")).toBeNull();
    expect(adocPlusBreakInput("----\n", 5, 5, "+")).toBeNull();
  });

  it("dispatches typing and Enter assists through a real CM view", () => {
    const view = withView("Paragraph\n", adocAssistExtensions(true));
    try {
      view.dispatch({ selection: { anchor: 10 } });
      typeText(view, "+");
      expect(view.state.doc.toString()).toBe("Paragraph +\n");
      typeText(view, "Continued");
      expect(view.state.doc.toString()).toBe("Paragraph +\nContinued");

      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "----" }, selection: { anchor: 4 } });
      pressEnter(view);
      expect(view.state.doc.toString()).toBe("----\n\n----");
    } finally {
      view.destroy();
    }
  });

  it("gates AsciiDoc list continuation only by smartLists across both toggles", () => {
    for (const autoPair of [true, false]) {
      for (const smart of [true, false]) {
        setAutoPairMarkdown(autoPair);
        setSmartLists(smart);
        const view = makeEditor("Notes/Intro.adoc", "* item");
        try {
          view.dispatch({ selection: { anchor: 6 } });
          pressEnter(view);
          expect(view.state.doc.toString()).toBe(smart ? "* item\n* " : "* item\n");
        } finally {
          view.destroy();
        }
      }
    }
  });

  it("keeps delimited-block pairing independent of smartLists and + break gated by autoPairMarkdown", () => {
    setSmartLists(false);
    const view = makeEditor("Notes/Intro.adoc", "----");
    try {
      view.dispatch({ selection: { anchor: 4 } });
      pressEnter(view);
      expect(view.state.doc.toString()).toBe("----\n\n----");
    } finally {
      view.destroy();
    }
    setAutoPairMarkdown(false);
    const off = makeEditor("Notes/Intro.adoc", "Paragraph\n");
    try {
      off.dispatch({ selection: { anchor: 10 } });
      typeText(off, "+");
      expect(off.state.doc.toString()).toBe("Paragraph\n+");
    } finally {
      off.destroy();
    }
  });

  it("offers attribute, block-attribute and xref completions only for .adoc when enabled", () => {
    const app = {
      vault: {
        getIndexableFiles: () => [{ path: "Guides/Start.adoc", basename: "Start" }],
      },
    } as unknown as GeodeApp;
    const source = adocCompletionSource(app, () => "Notes/Demo.adoc");
    const ctx = (doc: string, pos: number) => ({ state: EditorState.create({ doc }), pos }) as Parameters<typeof source>[0];

    expect(source(ctx(":to", 3))?.options.some((o) => o.label === "toc")).toBe(true);
    expect(source(ctx("[NO", 3))?.options.some((o) => o.label === "NOTE")).toBe(true);
    expect(source(ctx("xref:Sta", 8))?.options[0]).toMatchObject({
      label: "Start",
      detail: "Guides/Start.adoc",
      apply: "Guides/Start.adoc]",
    });
    expect(source(ctx("<<Sta", 5))?.options[0]).toMatchObject({
      label: "Start",
      detail: "Guides/Start.adoc",
      apply: "Guides/Start.adoc>>",
    });
    expect(source(ctx("xref:Sta]", 8))?.options[0]).toMatchObject({
      label: "Start",
      apply: "Guides/Start.adoc",
    });
    expect(source(ctx("----\n:to", 7))).toBeNull();

    // #380: completion is decoupled from autoPairMarkdown; it has its own toggle.
    setAutoPairMarkdown(false);
    expect(source(ctx(":to", 3))?.options.some((o) => o.label === "toc")).toBe(true);
    setAutoPairMarkdown(true);
    const mdSource = adocCompletionSource(app, () => "Notes/Demo.md");
    expect(mdSource(ctx(":to", 3))).toBeNull();
  });
});

describe("line-break ownership", () => {
  it("never applies markdown <br> soft-break injection to .adoc", () => {
    expect(strictLineBreaksForPath("Note.adoc", false)).toBe(true);
    expect(strictLineBreaksForPath("Note.adoc", true)).toBe(true);
    expect(strictLineBreaksForPath("Note.md", false)).toBe(false);
    expect(strictLineBreaksForPath("Note.md", true)).toBe(true);
    expect(read("src/core/asciidoctorPreview.ts")).toContain("mod.convert");
  });
});
