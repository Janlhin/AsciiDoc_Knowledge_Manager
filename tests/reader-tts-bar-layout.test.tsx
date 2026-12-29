// @vitest-environment jsdom
/**
 * Issue #206 — the reading-view TTS status label must stay grouped with the
 * play/stop controls, and the bar must be a compact pill rather than a
 * full-width strip with the status pushed to the far right.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
let createElement: typeof import("react").createElement;
let ReaderTtsBar: typeof import("@features/readerTts/ReaderTtsBar").ReaderTtsBar;

beforeEach(async () => {
  vi.resetModules();
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: {
      getVoices: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
      speak: () => {},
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

describe("ReaderTtsBar layout (#206)", () => {
  it("places the status label right after the play/stop buttons in idle and paused states", async () => {
    const content = document.createElement("div");
    content.innerHTML = "<p>正文内容</p>";
    const scrollerRef = { current: document.createElement("div") };
    const contentRef = { current: content };
    await act(async () => {
      root.render(
        createElement(ReaderTtsBar, {
          scrollerRef,
          contentRef,
          docPath: "note.md",
          contentKey: "v1",
        }),
      );
    });

    const order = () =>
      Array.from(host.querySelector('[data-testid="reader-tts-bar"]')!.children).map((el) =>
        el.getAttribute("data-testid"),
      );
    expect(order().slice(0, 3)).toEqual([
      "reader-tts-play",
      "reader-tts-stop",
      "reader-tts-status",
    ]);
    expect(host.querySelector('[data-testid="reader-tts-status"]')?.textContent).toBe(
      "readerTts.statusIdle",
    );

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(order().slice(0, 3)).toEqual([
      "reader-tts-play",
      "reader-tts-stop",
      "reader-tts-status",
    ]);
    expect(host.querySelector('[data-testid="reader-tts-status"]')?.textContent).toBe(
      "readerTts.statusPaused",
    );
  });

  it("does not push the status to the far right or render a full-width empty strip", () => {
    const scss = readFileSync(resolve(process.cwd(), "src/features/readerTts/readerTts.scss"), "utf8");
    const statusRule = scss.match(/\.reader-tts-status\s*\{[^}]*\}/)?.[0] ?? "";
    const barRule = scss.match(/\.reader-tts-bar\s*\{[^}]*\}/)?.[0] ?? "";
    expect(statusRule).not.toContain("margin-left: auto");
    expect(barRule).toContain("width: fit-content");
    expect(barRule).not.toContain("border-bottom");
    expect(barRule).toContain("var(--bg-panel)");
  });
});
