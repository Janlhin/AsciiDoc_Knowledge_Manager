// @vitest-environment jsdom
/**
 * T-067 regression: same-document short anchors (`<<intro>>`, `xref:intro[]`)
 * must resolve against the live editor document for both click navigation and
 * link styling, while explicit cross-file targets still navigate to their file.
 */
import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { GeodeApp } from "@app/AppContext";
import { adocXrefOpenMode, setAdocXrefOpenMode } from "@core/appearance";
import { adocWindowLabel, buildAdocOpenUrl, type AdocWindowHost } from "@core/adocWindow";
import { adocXrefExtensions, openAdocXref } from "@features/editor/adocXref";
import { findXrefAt } from "@features/editor/asciidocLanguage";

function makeWindowHost(existing: string | null = null): AdocWindowHost & {
  getWindow: ReturnType<typeof vi.fn>;
  createWindow: ReturnType<typeof vi.fn>;
  emitReveal: ReturnType<typeof vi.fn>;
  setFocus: ReturnType<typeof vi.fn>;
} {
  const setFocus = vi.fn(async () => {});
  return {
    setFocus,
    getWindow: vi.fn(async (label: string) => (label === existing ? { setFocus } : null)),
    createWindow: vi.fn(async () => {}),
    emitReveal: vi.fn(async () => {}),
  };
}

function makeApp(opts: {
  disk?: string;
  resolve?: (target: string, from: string) => string | null;
  subpath?: { from: number; to: number } | null;
} = {}) {
  const reveal = vi.fn();
  const openFile = vi.fn();
  const read = vi.fn(async (_path: string) => opts.disk ?? "");
  const resolveSubpath = vi.fn(() => opts.subpath ?? null);
  const app = {
    vault: { read },
    metadata: {
      resolveMarkdownLink: vi.fn((target: string, from: string) => opts.resolve?.(target, from) ?? null),
      resolveLink: vi.fn(() => null),
      resolveSubpath,
    },
    workspace: { requestReveal: reveal, openFile },
  } as unknown as GeodeApp;
  return { app, reveal, openFile, read, resolveSubpath };
}

describe("adoc xref — local anchors and decorations", () => {
  it("navigates a short local anchor inside the current document", async () => {
    const source = "= Doc\n\n[[intro]]\n== Intro\n\nSee <<intro>> here.\n";
    const { app, reveal, read } = makeApp({ disk: source });
    const ref = findXrefAt("See <<intro>> here.", 0, 8);
    expect(ref?.target).toBe("intro");
    expect(ref?.subpath).toBe("");

    const outcome = await openAdocXref(app, ref!, "doc.adoc", source);
    const at = source.indexOf("[[intro]]");
    expect(outcome).toBe("opened");
    expect(reveal).toHaveBeenCalledWith("doc.adoc", at, at);
    // The live snapshot wins; no disk read is needed for a local anchor.
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps explicit cross-file navigation in same-window mode", async () => {
    const source = "= Doc\n\n[[intro]]\n\nxref:other.adoc#intro[Other]\n";
    const { app, reveal, openFile, resolveSubpath } = makeApp({
      resolve: (target) => (target === "other.adoc" ? "other.adoc" : null),
      subpath: { from: 3, to: 9 },
    });
    const ref = findXrefAt("xref:other.adoc#intro[Other]", 0, 10);
    expect(ref?.target).toBe("other.adoc");
    expect(ref?.subpath).toBe("intro");

    const outcome = await openAdocXref(app, ref!, "doc.adoc", source, { openMode: "same-window" });
    expect(outcome).toBe("opened");
    expect(openFile).toHaveBeenCalledWith("other.adoc");
    expect(resolveSubpath).toHaveBeenCalledWith("other.adoc", "intro");
    expect(reveal).toHaveBeenCalledWith("other.adoc", 3, 9);
  });

  it("uses real CodeMirror decoration classes and rebuilds them after an anchor edit", () => {
    const source = "= Doc\n\n[[intro]]\n== Intro\n\nSee <<intro>> here.\n";
    const { app } = makeApp();
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      state: EditorState.create({
        doc: source,
        extensions: adocXrefExtensions(app, () => "doc.adoc"),
      }),
      parent,
    });

    const mark = () => parent.querySelector("[data-adoc-xref]") as HTMLElement | null;
    expect(mark()).not.toBeNull();
    expect(mark()!.className).toContain("cm-wikilink");
    expect(mark()!.className).not.toContain("cm-wikilink-unresolved");

    // Edit the anchor line; the reference lives on a different line.
    const from = source.indexOf("[[intro]]");
    view.dispatch({
      changes: { from, to: from + "[[intro]]".length, insert: "[[renamed]]" },
    });
    expect(mark()!.className).toContain("cm-wikilink-unresolved");

    view.destroy();
    parent.remove();
  });

  it("navigates with unsaved text even when the saved file lacks the anchor", async () => {
    const source = "= Doc\n\n[[draft]]\n\nSee <<draft>> here.\n";
    const { app, reveal, read } = makeApp({ disk: "= Doc\n\n(anchor not saved yet)\n" });
    const ref = findXrefAt("See <<draft>> here.", 0, 8);

    const outcome = await openAdocXref(app, ref!, "doc.adoc", source);
    const at = source.indexOf("[[draft]]");
    expect(outcome).toBe("opened");
    expect(reveal).toHaveBeenCalledWith("doc.adoc", at, at);
    expect(read).not.toHaveBeenCalled();
  });

  it("defaults to a dedicated window for cross-file xrefs", async () => {
    const source = "xref:other.adoc#intro[Other]\n";
    const { app, openFile, reveal } = makeApp({
      resolve: (target) => (target === "other.adoc" ? "other.adoc" : null),
    });
    const host = makeWindowHost();
    const ref = findXrefAt(source, 0, 10);

    expect(adocXrefOpenMode.get()).toBe("new-window");
    expect(await openAdocXref(app, ref!, "doc.adoc", source, { windowHost: host })).toBe("opened");
    expect(openFile).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
    expect(host.createWindow).toHaveBeenCalledTimes(1);
    const [label, options] = host.createWindow.mock.calls[0];
    expect(label).toBe(adocWindowLabel("other.adoc"));
    expect(options.url).toBe(buildAdocOpenUrl("other.adoc", "intro"));
  });

  it("persists the setting and switches back to same-window overwrite", async () => {
    const source = "xref:other.adoc[Other]\n";
    const { app, openFile } = makeApp({
      resolve: (target) => (target === "other.adoc" ? "other.adoc" : null),
    });
    const host = makeWindowHost();
    const ref = findXrefAt(source, 0, 10);
    try {
      setAdocXrefOpenMode("same-window");
      expect(localStorage.getItem("geode.adocXrefOpenMode")).toBe("same-window");
      expect(await openAdocXref(app, ref!, "doc.adoc", source, { windowHost: host })).toBe("opened");
      expect(openFile).toHaveBeenCalledWith("other.adoc");
      expect(host.createWindow).not.toHaveBeenCalled();
    } finally {
      setAdocXrefOpenMode("new-window");
    }
  });

  it("does not open a window for same-document anchors", async () => {
    const source = "= Doc\n\n[[intro]]\n\nxref:#intro[Intro]\n";
    const { app, openFile, reveal } = makeApp({ disk: source });
    const host = makeWindowHost();
    const ref = findXrefAt("xref:#intro[Intro]", 0, 8);
    expect(await openAdocXref(app, ref!, "doc.adoc", source, { windowHost: host })).toBe("opened");
    expect(host.createWindow).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it("does not open an empty window for an unresolved target", async () => {
    const source = "xref:missing.adoc[Missing]\n";
    const { app, openFile } = makeApp();
    const host = makeWindowHost();
    const ref = findXrefAt(source, 0, 10);
    expect(await openAdocXref(app, ref!, "doc.adoc", source, { windowHost: host })).toBe("unresolved");
    expect(host.createWindow).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    document.querySelector("[data-testid='adoc-xref-notice']")?.remove();
  });

  it("falls back to same-window overwrite when the window host fails", async () => {
    const source = "xref:other.adoc[Other]\n";
    const { app, openFile } = makeApp({
      resolve: (target) => (target === "other.adoc" ? "other.adoc" : null),
    });
    const host = makeWindowHost();
    host.createWindow.mockRejectedValue(new Error("no window"));
    expect(await openAdocXref(app, findXrefAt(source, 0, 10)!, "doc.adoc", source, {
      windowHost: host,
    })).toBe("opened");
    expect(openFile).toHaveBeenCalledWith("other.adoc");
  });

  it("reuses the existing window for a deduplicated target", async () => {
    const source = "xref:other.adoc#intro[Other]\n";
    const { app, openFile } = makeApp({
      resolve: (target) => (target === "other.adoc" ? "other.adoc" : null),
    });
    const host = makeWindowHost(adocWindowLabel("other.adoc"));
    expect(await openAdocXref(app, findXrefAt(source, 0, 10)!, "doc.adoc", source, {
      windowHost: host,
    })).toBe("opened");
    expect(host.createWindow).not.toHaveBeenCalled();
    expect(host.setFocus).toHaveBeenCalledTimes(1);
    expect(host.emitReveal).toHaveBeenCalledWith(adocWindowLabel("other.adoc"), "other.adoc", "intro");
    expect(openFile).not.toHaveBeenCalled();
  });
});
