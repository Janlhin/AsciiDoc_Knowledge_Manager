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
let lastUtterance: { text: string; onend?: (() => void) | null } | null = null;

beforeEach(async () => {
  vi.resetModules();
  spoken.length = 0;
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
      cancel: () => {},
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
}) {
  const scrollerRef = { current: document.createElement("div") };
  await act(async () => {
    root.render(createElement(ReaderTtsBar, { scrollerRef, ...args }));
  });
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
