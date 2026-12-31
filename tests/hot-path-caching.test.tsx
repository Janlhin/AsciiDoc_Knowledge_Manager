// @vitest-environment jsdom
/**
 * Issue #467: editor / preview hot-path caching regressions.
 *
 * Verifies that typing, cursor movement, status-bar re-renders and preview
 * key generation do not重复扫描 / 渲染 / 布局 whole documents or vault tables,
 * while every observable behavior (block state, widget toggling, xref styling,
 * blob invalidation, preview cache hits) stays identical.
 */
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import type { GeodeApp } from "@app/AppContext";
import { useFlipMotion } from "@app/useFlipMotion";
import {
  clearPreviewCache,
  getPreviewCacheStats,
  renderAsciiDocPreview,
} from "@core/asciidoctorPreview";
import { EventBus } from "@core/events";
import { Store } from "@core/store";
import { adocXrefExtensions } from "@features/editor/adocXref";
import {
  adocAssistExtensions,
  adocBlockStateAt,
  adocShortXrefInput,
} from "@features/editor/asciiDocAssists";
import { getEmbedUrl } from "@features/editor/embeds";
import { collectRstDjotHeadings, collectAdocHeadings } from "@features/editor/folding";
import { liveBlockWidgets } from "@features/editor/liveBlockWidget";
import { findMathBlockRanges } from "@features/editor/liveMath";

// jsdom lacks Range.getClientRects; CodeMirror's text measurement calls it on
// plain text nodes, so provide an empty list to let measurement bail cleanly.
if (!Range.prototype.getClientRects) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => [] as unknown as DOMRectList,
    configurable: true,
    writable: true,
  });
}

const markdownMocks = vi.hoisted(() => ({
  renderMarkdownToHtml: vi.fn(),
}));

vi.mock("@core/markdown", async (importOriginal) => {
  const real = await importOriginal<typeof import("@core/markdown")>();
  return {
    ...real,
    renderMarkdownToHtml: (...args: Parameters<typeof real.renderMarkdownToHtml>) => {
      const html = real.renderMarkdownToHtml(...args);
      markdownMocks.renderMarkdownToHtml(...args);
      return html;
    },
  };
});

afterEach(() => {
  clearPreviewCache();
  markdownMocks.renderMarkdownToHtml.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.dataset.motionDragging = "";
  delete document.body.dataset.motionDragging;
});

describe("AsciiDoc assists on CM Text (no full-doc toString / rescan)", () => {
  it("computes the same block state from Text and string without calling toString", () => {
    const doc = "= Title\n\n----\ncode\n----\n<<\n";
    const state = EditorState.create({ doc });
    const toStringSpy = vi.spyOn(Text.prototype, "toString");

    expect(adocBlockStateAt(state.doc, doc.indexOf("code"))).toEqual(adocBlockStateAt(doc, doc.indexOf("code")));
    expect(adocBlockStateAt(state.doc, doc.indexOf("code")).inCode).toBe(true);
    expect(adocBlockStateAt(state.doc, doc.indexOf("<<")).inCode).toBe(false);
    expect(adocShortXrefInput(state.doc, doc.length - 2, doc.length - 2, "<")?.changes.insert).toBe("<<>>");
    expect(toStringSpy).not.toHaveBeenCalled();
  });

  it("dispatches the inputHandler using the immutable Text directly", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({ doc: "<", extensions: adocAssistExtensions(true) }),
      parent: host,
    });
    const toStringSpy = vi.spyOn(Text.prototype, "toString");
    const applied = view.state
      .facet(EditorView.inputHandler)
      .some((h) => h(view, 1, 1, "<", () => {}));
    expect(applied).toBe(true);
    expect(toStringSpy).not.toHaveBeenCalled();
    expect(view.state.doc.sliceString(0)).toBe("<<>>");
    view.destroy();
    host.remove();
  });
});

describe("live block widgets — selection-only transaction mapping", () => {
  it("reuses cached ranges and widgets when only the selection moves", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    class StubWidget extends WidgetType {
      toDOM(): HTMLElement {
        const el = document.createElement("span");
        el.textContent = "WIDGET";
        return el;
      }
    }
    const ranges = vi.fn((_state: EditorState) => [{ from: 0, to: 6 }]);
    const widget = vi.fn(() => new StubWidget());
    const view = new EditorView({
      state: EditorState.create({
        doc: "abcdef\nsecond line",
        extensions: [liveBlockWidgets({ ranges, widget })],
      }),
      parent: host,
    });
    // Selection starts in the block → source visible; candidates are cached once.
    expect(host.textContent).toContain("abcdef");
    expect(ranges).toHaveBeenCalledTimes(1);
    expect(widget).toHaveBeenCalledTimes(1);

    // Move the selection out of the block → cached widget replaces the source.
    view.dispatch({ selection: { anchor: 8 } });
    expect(host.textContent).toContain("WIDGET");
    expect(host.textContent).not.toContain("abcdef");
    expect(ranges).toHaveBeenCalledTimes(1);
    expect(widget).toHaveBeenCalledTimes(1);

    // Move back into the block → source revealed without rebuilding.
    view.dispatch({ selection: { anchor: 2 } });
    expect(host.textContent).toContain("abcdef");
    expect(host.textContent).not.toContain("WIDGET");
    expect(ranges).toHaveBeenCalledTimes(1);
    expect(widget).toHaveBeenCalledTimes(1);

    // A doc change invalidates the cache and recomputes.
    view.dispatch({ changes: { from: 0, to: 6, insert: "ABCDEF" } });
    expect(ranges).toHaveBeenCalledTimes(2);
    expect(widget).toHaveBeenCalledTimes(2);
    view.destroy();
    host.remove();
  });

  it("confirms identical math blocks once across separate documents", () => {
    markdownMocks.renderMarkdownToHtml.mockClear();
    const first = findMathBlockRanges(EditorState.create({ doc: "before\n$$\nx^2\n$$\nafter\n" }));
    expect(first).toEqual([{ from: 7, to: 16 }]);
    const calls = markdownMocks.renderMarkdownToHtml.mock.calls.length;
    expect(calls).toBeGreaterThan(0);

    findMathBlockRanges(EditorState.create({ doc: "other\n$$\nx^2\n$$\nend" }));
    expect(markdownMocks.renderMarkdownToHtml).toHaveBeenCalledTimes(calls);
  });
});

describe("linear heading offset scanning", () => {
  it("computes RST/Djot and AsciiDoc heading offsets on large documents", () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
    lines[0] = "Title";
    lines[1] = "=====";
    lines[2999] = "Sub";
    lines.push("---");
    const rst = lines.join("\n");
    const rstHeadings = collectRstDjotHeadings(rst, "rst");
    expect(rstHeadings[0]).toEqual({ line: 0, level: 1, from: 0, to: 5 });
    const sub = rstHeadings.find((h) => h.line === 2999);
    expect(sub?.from).toBe(rst.indexOf("Sub"));
    expect(sub?.to).toBe(sub!.from + 3);

    const djot = "= Title\n\n" + lines.slice(2).join("\n");
    expect(collectRstDjotHeadings(djot, "djot")[0].from).toBe(0);

    const adoc = "= Title\n\n" + "body\n".repeat(2000) + "== End\n";
    const heads = collectAdocHeadings(adoc);
    expect(heads).toHaveLength(2);
    expect(heads[1].from).toBe(adoc.indexOf("== End"));
  });
});

describe("xref resolution caching", () => {
  function makeApp() {
    const revision = new Store(0);
    const resolveMarkdownLink = vi.fn((target: string) => (target === "other.adoc" ? "other.adoc" : null));
    const app = {
      events: new EventBus(),
      metadata: {
        revision,
        resolveMarkdownLink,
        resolveLink: vi.fn(() => null),
        resolveSubpath: vi.fn(() => null),
      },
    } as unknown as GeodeApp;
    return { app, revision, resolveMarkdownLink };
  }

  it("resolves each target once per metadata revision and refreshes on change", () => {
    const { app, revision, resolveMarkdownLink } = makeApp();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({
      state: EditorState.create({
        doc: "xref:other.adoc[A]\n",
        extensions: adocXrefExtensions(app, () => "doc.adoc"),
      }),
      parent: host,
    });
    expect(resolveMarkdownLink).toHaveBeenCalledTimes(1);
    expect((host.querySelector("[data-adoc-xref]") as HTMLElement).className).toContain("cm-wikilink");
    expect((host.querySelector("[data-adoc-xref]") as HTMLElement).className).not.toContain("unresolved");

    view.dispatch({ changes: { from: 0, to: 0, insert: "// header\n" } });
    expect(resolveMarkdownLink).toHaveBeenCalledTimes(1);

    revision.update((n) => n + 1);
    view.dispatch({ changes: { from: 0, to: 0, insert: "// header 2\n" } });
    expect(resolveMarkdownLink).toHaveBeenCalledTimes(2);
    view.destroy();
    host.remove();
  });
});

describe("preview cache key digest", () => {
  it("omits the vault path list but still distinguishes different expanded sources", async () => {
    const files = Array.from({ length: 200 }, (_, i) => `folder/note-with-long-name-${i}.adoc`);
    const source = "= Hello\n\nBody.\n";
    const first = await renderAsciiDocPreview(source, { forceInPage: true, path: "a.adoc", files });
    const second = await renderAsciiDocPreview(source, {
      forceInPage: true,
      path: "a.adoc",
      files: [...files].reverse(),
    });
    expect(second.elapsedMs).toBe(0);
    expect(second.html).toBe(first.html);
    const keys = getPreviewCacheStats().keys;
    expect(keys).toHaveLength(1);
    expect(keys[0].length).toBeLessThan(200);
    expect(keys[0]).not.toContain("note-with-long-name");

    // Same warning count, different included text ⇒ different digest ⇒ cache miss.
    const include = "include::part.adoc[]\n";
    const a = await renderAsciiDocPreview(include, {
      forceInPage: true,
      path: "a.adoc",
      files: ["a.adoc", "part.adoc"],
      read: async () => "PART A",
    });
    const b = await renderAsciiDocPreview(include, {
      forceInPage: true,
      path: "a.adoc",
      files: ["a.adoc", "part.adoc"],
      read: async () => "PART B",
    });
    expect(a.warnings).toHaveLength(0);
    expect(b.warnings).toHaveLength(0);
    expect(a.html).toContain("PART A");
    expect(b.html).toContain("PART B");
    expect(b.elapsedMs).toBeGreaterThan(0);
  });
});

describe("useFlipMotion structural gate", () => {
  it("reads layout only when the [data-flip-id] structure changes", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const idx = Number(this.dataset.testid ?? 0);
        return {
          x: idx * 50,
          y: 0,
          left: idx * 50,
          top: 0,
          width: 40,
          height: 20,
          right: idx * 50 + 40,
          bottom: 20,
          toJSON: () => {},
        } as DOMRect;
      });
    let setStatus!: (v: number) => void;
    let setOrder!: (v: string[]) => void;
    function Shell() {
      const ref = useRef<HTMLDivElement>(null);
      const [status, updateStatus] = useState(0);
      const [order, updateOrder] = useState(["a", "b"]);
      setStatus = updateStatus;
      setOrder = updateOrder;
      useFlipMotion(ref);
      return createElement(
        "div",
        { ref },
        createElement("span", { "data-status": status }, String(status)),
        ...order.map((id, i) =>
          createElement("span", { key: id, "data-flip-id": id, "data-testid": String(i) }, id),
        ),
      );
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    await act(async () => {
      root.render(createElement(Shell));
    });
    const initial = rectSpy.mock.calls.length;
    expect(initial).toBe(2);

    // Status-only re-renders (the per-keystroke App case) must not read layout.
    await act(async () => {
      setStatus(1);
    });
    await act(async () => {
      setStatus(2);
    });
    expect(rectSpy.mock.calls.length).toBe(initial);

    // Reordering tabs changes the structural signature → FLIP reads layout.
    await act(async () => {
      setOrder(["b", "a"]);
    });
    expect(rectSpy.mock.calls.length).toBe(initial + 2);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("keeps the baseline across a suppression toggle and rebuilds it on re-enable", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const idx = Number(this.dataset.testid ?? 0);
        return {
          x: idx * 50,
          y: 0,
          left: idx * 50,
          top: 0,
          width: 40,
          height: 20,
          right: idx * 50 + 40,
          bottom: 20,
          toJSON: () => {},
        } as DOMRect;
      });
    let setStatus!: (v: number) => void;
    let setOrder!: (v: string[]) => void;
    function Shell() {
      const ref = useRef<HTMLDivElement>(null);
      const [status, updateStatus] = useState(0);
      const [order, updateOrder] = useState(["a", "b"]);
      setStatus = updateStatus;
      setOrder = updateOrder;
      useFlipMotion(ref);
      return createElement(
        "div",
        { ref },
        createElement("span", { "data-status": status }, String(status)),
        ...order.map((id, i) =>
          createElement("span", { key: id, "data-flip-id": id, "data-testid": String(i) }, id),
        ),
      );
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    await act(async () => {
      root.render(createElement(Shell));
    });
    expect(rectSpy.mock.calls.length).toBe(2);

    // Enter suppressed (dragging) with an unchanged structure: no layout read,
    // baseline must be retained rather than wiped.
    document.body.dataset.motionDragging = "true";
    await act(async () => {
      setStatus(1);
    });
    expect(rectSpy.mock.calls.length).toBe(2);

    // Reordering while suppressed still captures no layout.
    await act(async () => {
      setOrder(["b", "a"]);
    });
    expect(rectSpy.mock.calls.length).toBe(2);

    // Re-enable motion: the baseline is rebuilt even on this otherwise
    // unchanged commit, so the later structural change has before-rectangles.
    delete document.body.dataset.motionDragging;
    await act(async () => {
      setStatus(2);
    });
    expect(rectSpy.mock.calls.length).toBe(4);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});

describe("embeds invalidation per app instance", () => {
  it("hooks file events for a second app sharing the module-level URL cache", async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    let serial = 0;
    const revoked: string[] = [];
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => `blob:issue467-${++serial}`),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: vi.fn((url: string) => revoked.push(url)),
      configurable: true,
      writable: true,
    });
    try {
      const makeApp = () =>
        ({
          events: new EventBus(),
          vault: { readBinary: vi.fn(async () => new Uint8Array([1, 2, 3])) },
        }) as unknown as GeodeApp;
      const app1 = makeApp();
      const app2 = makeApp();
      const path = "assets/issue467-image.png";

      expect(await getEmbedUrl(app1, path)).toBe("blob:issue467-1");
      expect(await getEmbedUrl(app2, path)).toBe("blob:issue467-1");
      app2.events.emit("file:modified", { path });
      await Promise.resolve();
      expect(revoked).toEqual(["blob:issue467-1"]);
      expect(await getEmbedUrl(app2, path)).toBe("blob:issue467-2");
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        value: originalCreate,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: originalRevoke,
        configurable: true,
        writable: true,
      });
    }
  });
});
