// @vitest-environment jsdom
/**
 * ReaderTtsBar async content capture: AsciiDoc's reading view renders
 * asynchronously (first commit = "rendering" placeholder, prose arrives
 * later). The bar must re-capture blocks when the rendered body changes —
 * previously it captured once on mount, saw zero blocks and stayed on
 * "nothing to read" (plus a bogus "no Chinese voice" warning because the
 * empty-document language probe defaulted to English).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
let createElement: typeof import("react").createElement;
let ReaderTtsBar: typeof import("@features/readerTts/ReaderTtsBar").ReaderTtsBar;
const spoken: string[] = [];
let cancelCount = 0;
let lastUtterance: { text: string; onend?: (() => void) | null } | null = null;

function selectRange(
  root: HTMLElement,
  start: [Node, number],
  end: [Node, number],
): Selection {
  const range = document.createRange();
  range.setStart(start[0], start[1]);
  range.setEnd(end[0], end[1]);
  const selection = root.ownerDocument.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

beforeEach(async () => {
  vi.resetModules();
  spoken.length = 0;
  cancelCount = 0;
  lastUtterance = null;
  const voices = [
    { voiceURI: "huihui", name: "Microsoft Huihui", lang: "zh-CN", default: true },
  ];
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: {
      getVoices: () => voices,
      addEventListener: () => {},
      removeEventListener: () => {},
      speak: (u: { text: string; onend?: (() => void) | null }) => {
        spoken.push(u.text);
        lastUtterance = u;
      },
      cancel: () => {
        cancelCount += 1;
      },
      pause: () => {},
    },
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
    configurable: true,
    value: class {
      text: string;
      lang = "en-US";
      rate = 1;
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    },
  });
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  const react = await import("react");
  act = react.act;
  createElement = react.createElement;
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  const { createRoot } = await import("react-dom/client");
  ReaderTtsBar = (await import("@features/readerTts/ReaderTtsBar")).ReaderTtsBar;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function renderBar(args: {
  docPath: string;
  contentKey: string;
  contentRef: { current: HTMLDivElement | null };
  scrollerRef?: { current: HTMLDivElement | null };
}) {
  const scrollerRef = args.scrollerRef ?? { current: document.createElement("div") };
  await act(async () => {
    root.render(createElement(ReaderTtsBar, { scrollerRef, ...args }));
  });
}

function mountContent(html: string): HTMLDivElement {
  const content = document.createElement("div");
  content.innerHTML = html;
  document.body.appendChild(content);
  return content;
}

describe("ReaderTtsBar — async reading content", () => {
  it("re-captures prose when async (AsciiDoc) content arrives after mount", async () => {
    const content = document.createElement("div");
    content.innerHTML = '<div class="adoc-render-loading">…</div>';
    const contentRef = { current: content };

    await renderBar({ docPath: "NOTICE.adoc", contentKey: "loading", contentRef });
    // Placeholder only: the "nothing to read" hint may show, but the
    // "no Chinese voice" warning must not fire on an empty document.
    expect(host.textContent).toContain("readerTts.empty");
    expect(host.querySelector('[data-testid="reader-tts-warning"]')).toBeNull();

    content.innerHTML = "<h1>标题一</h1><p>正文内容</p>";
    await renderBar({ docPath: "NOTICE.adoc", contentKey: "rendered", contentRef });
    expect(host.textContent).not.toContain("readerTts.empty");
    expect(host.textContent).not.toContain("readerTts.voiceFallback");

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(spoken).toEqual(["标题一"]);
    await act(async () => {
      lastUtterance?.onend?.();
    });
    expect(spoken).toEqual(["标题一", "正文内容"]);
  });

  it("reads prose in nested blocks once", async () => {
    const content = document.createElement("div");
    content.innerHTML =
      "<blockquote><p>引用一</p><p>引用二</p></blockquote>" +
      "<ul><li>父项 <b>重点</b><ul><li><p>子项</p></li></ul>末尾</li></ul>" +
      "<table><tbody><tr><td><p>同值</p></td><td><p>同值</p></td></tr></tbody></table>";
    await renderBar({ docPath: "nested.md", contentKey: "nested", contentRef: { current: content } });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    for (let i = 0; i < 8; i++) {
      await act(async () => {
        const ended = lastUtterance;
        lastUtterance = null;
        ended?.onend?.();
      });
    }
    expect(spoken).toEqual(["引用一", "引用二", "父项 重点", "子项", "末尾", "同值", "同值"]);
  });

  it("still warns about voice fallback when there is prose to read", async () => {
    const content = document.createElement("div");
    content.innerHTML = "<p>Hello world</p>";
    const contentRef = { current: content };

    await renderBar({ docPath: "en.md", contentKey: "en", contentRef });
    expect(host.querySelector('[data-testid="reader-tts-warning"]')?.textContent).toBe(
      "readerTts.voiceFallback",
    );
  });
});

describe("ReaderTtsBar — selection-aware playback", () => {
  it("reads only the selected blocks across paragraphs, ignoring the scroll position", async () => {
    const content = mountContent(
      "<p>First paragraph</p><p>Second <b>mid</b> paragraph</p><p>Third paragraph</p>",
    );
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 400 });
    Object.defineProperty(scroller, "clientHeight", { value: 100 });
    scroller.scrollTop = 300; // bottom of the document

    await renderBar({
      docPath: "selection.md",
      contentKey: "selection",
      contentRef: { current: content },
      scrollerRef: { current: scroller },
    });
    const mid = content.querySelector("b")!.firstChild!;
    const third = content.querySelectorAll("p")[2].firstChild!;
    selectRange(content, [mid, 1], [third, 5]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(spoken).toEqual(["id paragraph"]);
    expect(host.textContent).toContain("readerTts.statusSpeaking");
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        const ended = lastUtterance;
        lastUtterance = null;
        ended?.onend?.();
      });
    }
    expect(spoken).toEqual(["id paragraph", "Third"]);
    expect(host.textContent).toContain("readerTts.statusEnded");
    content.remove();
  });

  it("keeps scroll-position playback when there is no selection", async () => {
    const content = mountContent("<p>First paragraph</p><p>Second paragraph</p><p>Third</p>");
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 400 });
    Object.defineProperty(scroller, "clientHeight", { value: 100 });
    scroller.scrollTop = 300;

    await renderBar({
      docPath: "no-selection.md",
      contentKey: "no-selection",
      contentRef: { current: content },
      scrollerRef: { current: scroller },
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(spoken).toEqual(["Third"]);
    content.remove();
  });

  it("stops selection playback and restores the document queue when the selection is cleared", async () => {
    const content = mountContent("<p>First</p><p>Second selection</p><p>Third</p>");
    await renderBar({
      docPath: "clear.md",
      contentKey: "clear",
      contentRef: { current: content },
    });
    const second = content.querySelectorAll("p")[1].firstChild!;
    selectRange(content, [second, 7], [second, 16]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(spoken).toEqual(["selection"]);
    const cancelsBefore = cancelCount;

    await act(async () => {
      content.ownerDocument.getSelection()!.removeAllRanges();
      content.ownerDocument.dispatchEvent(new Event("selectionchange"));
    });
    expect(cancelCount).toBeGreaterThan(cancelsBefore);
    expect(host.textContent).toContain("readerTts.statusIdle");

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(spoken[spoken.length - 1]).toBe("First");
    content.remove();
  });

  it("cancels the active queue and restarts when a new selection is made mid-read", async () => {
    const content = mountContent("<p>Alpha one</p><p>Beta two</p><p>Gamma three</p>");
    await renderBar({
      docPath: "reselect.md",
      contentKey: "reselect",
      contentRef: { current: content },
    });
    const first = content.querySelectorAll("p")[0].firstChild!;
    const second = content.querySelectorAll("p")[1].firstChild!;
    const third = content.querySelectorAll("p")[2].firstChild!;
    selectRange(content, [first, 0], [first, 9]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(spoken).toEqual(["Alpha one"]);
    const cancelsBefore = cancelCount;

    selectRange(content, [second, 5], [third, 5]);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(cancelCount).toBeGreaterThan(cancelsBefore);
    expect(spoken).toEqual(["Alpha one", "two"]);
    await act(async () => {
      lastUtterance?.onend?.();
    });
    expect(spoken).toEqual(["Alpha one", "two", "Gamma"]);
    content.remove();
  });

  it("reads captured selection blocks from the context menu request", async () => {
    const content = mountContent("<p>First</p><p>Selected text</p>");
    await renderBar({
      docPath: "ctx.md",
      contentKey: "ctx",
      contentRef: { current: content },
    });
    const { requestReadSelection } = await import("@core/tts/readerSelection");
    await act(async () => {
      requestReadSelection(content, ["Selected text"]);
    });
    expect(spoken).toEqual(["Selected text"]);
    content.remove();
  });
});
