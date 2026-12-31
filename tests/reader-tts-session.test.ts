// @vitest-environment jsdom
/**
 * Issue #453 — resuming a paused read-aloud must continue from the chunk the
 * controller remembers, not from the reading view's scroll position (the view
 * does not auto-scroll during playback).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReaderTtsSession } from "@core/tts/readerTtsSession";

interface FakeUtterance {
  text: string;
  lang: string;
  rate: number;
  volume: number;
  pitch: number;
  voice: unknown;
  onend: (() => void) | null;
  onerror: ((e: unknown) => void) | null;
}

let spoken: FakeUtterance[];
let pause: ReturnType<typeof vi.fn>;
let cancel: ReturnType<typeof vi.fn>;

function makeSession(): { session: ReaderTtsSession; scroller: HTMLDivElement } {
  const content = document.createElement("div");
  content.innerHTML =
    "<p>First block.</p><p>Second block.</p><p>Third block.</p><p>Fourth block.</p><p>Fifth block.</p>";
  const scroller = document.createElement("div");
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 100 });
  scroller.scrollTop = 0;
  const session = new ReaderTtsSession();
  session.attach({
    docPath: "note.md",
    contentKey: "k",
    contentRef: { current: content },
    scrollerRef: { current: scroller },
  });
  return { session, scroller };
}

beforeEach(() => {
  spoken = [];
  pause = vi.fn();
  cancel = vi.fn();
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: {
      getVoices: () => [{ voiceURI: "en1", name: "Voice", lang: "en-US", default: true }],
      addEventListener: () => {},
      removeEventListener: () => {},
      speak: (u: FakeUtterance) => spoken.push(u),
      cancel,
      pause,
    },
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
    configurable: true,
    value: class {
      text: string;
      lang = "en-US";
      rate = 1;
      volume = 1;
      pitch = 1;
      voice: unknown = null;
      onend: (() => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ReaderTtsSession pause/resume (issue #453)", () => {
  it("resumes from the paused chunk while the scroller is still at the top", () => {
    const { session } = makeSession();
    try {
      session.handlePlayPause();
      expect(spoken.map((u) => u.text)).toEqual(["First block."]);
      spoken[0].onend?.();
      spoken[1].onend?.();
      spoken[2].onend?.();
      expect(session.getSnapshot()).toMatchObject({ status: "speaking", chunkIndex: 3 });

      session.handlePlayPause();
      expect(session.getSnapshot().status).toBe("paused");
      expect(pause).toHaveBeenCalled();

      session.handlePlayPause();
      expect(session.getSnapshot()).toMatchObject({ status: "speaking", chunkIndex: 3 });
      expect(spoken[spoken.length - 1].text).toBe("Fourth block.");
    } finally {
      session.dispose();
    }
  });

  it("still derives the start chunk from scrollFraction when starting fresh", () => {
    const { session, scroller } = makeSession();
    try {
      scroller.scrollTop = 900;
      session.handlePlayPause();
      expect(session.getSnapshot()).toMatchObject({ status: "speaking", chunkIndex: 4 });
      expect(spoken[0].text).toBe("Fifth block.");
    } finally {
      session.dispose();
    }
  });
});
