/**
 * Unit tests for the reading-view TTS engine. The synthesizer is a fake host:
 * the real WebView2 voices, audio output and pause/resume timing cannot be
 * exercised here — see the PR's manual checklist for the real-device pass.
 */
import { describe, expect, it } from "vitest";
import {
  ReaderTtsController,
  chunkIndexForFraction,
  chunkText,
  clampRate,
  detectLang,
  pickVoice,
  type TtsHost,
  type TtsUtterance,
  type TtsVoiceLike,
} from "@core/tts/readerTts";

function voice(uri: string, lang: string, name = uri, defaultVoice = false): TtsVoiceLike {
  return { voiceURI: uri, name, lang, default: defaultVoice };
}

class FakeHost implements TtsHost {
  voices: TtsVoiceLike[];
  spoken: Array<{ text: string; voiceURI: string | null; rate: number; lang: string }> = [];
  cancelled = 0;
  pausedCount = 0;
  current: TtsUtterance | null = null;
  private listeners = new Set<() => void>();

  constructor(voices: TtsVoiceLike[]) {
    this.voices = voices;
  }

  getVoices(): TtsVoiceLike[] {
    return this.voices;
  }

  onVoicesChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  speak(utterance: TtsUtterance): void {
    this.current = utterance;
    this.spoken.push({
      text: utterance.text,
      voiceURI: utterance.voice?.voiceURI ?? null,
      rate: utterance.rate,
      lang: utterance.lang,
    });
  }

  cancel(): void {
    if (this.current !== null) this.cancelled += 1;
    this.current = null;
  }

  pause(): void {
    this.pausedCount += 1;
  }

  createUtterance(text: string): TtsUtterance {
    return { text, lang: "en-US", rate: 1, voice: null, onend: null, onerror: null };
  }

  emitVoicesChanged(voices: TtsVoiceLike[]): void {
    this.voices = voices;
    this.listeners.forEach((fn) => fn());
  }

  endCurrent(): void {
    const current = this.current;
    this.current = null;
    current?.onend?.();
  }

  failCurrent(error: unknown): void {
    const current = this.current;
    this.current = null;
    current?.onerror?.(error);
  }
}

/* ------------------------------- pure helpers ---------------------------- */

describe("detectLang", () => {
  it("detects CJK content as zh", () => {
    expect(detectLang("这是一段中文笔记")).toBe("zh");
    expect(detectLang("mixed 中文 content")).toBe("zh");
  });

  it("treats latin content as en", () => {
    expect(detectLang("A plain English note.")).toBe("en");
  });
});

describe("clampRate", () => {
  it("keeps in-range rates", () => {
    expect(clampRate(1)).toBe(1);
    expect(clampRate(0.75)).toBe(0.75);
  });
  it("clamps out-of-range and invalid values", () => {
    expect(clampRate(0)).toBe(0.5);
    expect(clampRate(5)).toBe(2);
    expect(clampRate(Number.NaN)).toBe(1);
  });
});

describe("pickVoice", () => {
  it("matches an exact locale", () => {
    const voices = [voice("en1", "en-US", "Sara"), voice("zh1", "zh-CN", "Xiaoxiao")];
    expect(pickVoice(voices, "zh")).toEqual({ voice: voices[1], fallback: false });
  });

  it("falls back to a language prefix match", () => {
    const voices = [voice("zh-tw", "zh-TW", "Min")];
    expect(pickVoice(voices, "zh")).toEqual({ voice: voices[0], fallback: false });
  });

  it("flags fallback when no language voice exists", () => {
    const voices = [voice("en1", "en-US", "Sara", true)];
    const picked = pickVoice(voices, "zh");
    expect(picked.fallback).toBe(true);
    expect(picked.voice).toBe(voices[0]);
  });

  it("returns null without voices, without a fallback flag", () => {
    expect(pickVoice([], "zh")).toEqual({ voice: null, fallback: false });
  });
});

describe("chunkText", () => {
  it("splits paragraphs on blank lines", () => {
    expect(chunkText("First paragraph.\n\nSecond paragraph.")).toEqual([
      "First paragraph.",
      "Second paragraph.",
    ]);
  });

  it("cuts an overlong block at the chunk limit", () => {
    const long = "x".repeat(500);
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 220)).toBe(true);
  });
});

describe("chunkIndexForFraction", () => {
  it("maps scroll fraction onto a chunk index", () => {
    expect(chunkIndexForFraction(0, 4)).toBe(0);
    expect(chunkIndexForFraction(0.5, 4)).toBe(2);
    expect(chunkIndexForFraction(1, 4)).toBe(3);
  });
  it("is safe with no chunks and NaN", () => {
    expect(chunkIndexForFraction(0.9, 0)).toBe(0);
    expect(chunkIndexForFraction(Number.NaN, 3)).toBe(0);
  });
});

/* ------------------------------- controller ------------------------------ */

describe("ReaderTtsController", () => {
  it("speaks blocks in order and ends after the last one", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["First block.", "Second block.", "Third block."]);
    ctl.play();
    expect(host.spoken.map((s) => s.text)).toEqual(["First block."]);
    expect(ctl.getSnapshot().status).toBe("speaking");

    host.endCurrent();
    expect(host.spoken.map((s) => s.text)).toEqual(["First block.", "Second block."]);
    host.endCurrent();
    expect(host.spoken.map((s) => s.text)).toEqual([
      "First block.",
      "Second block.",
      "Third block.",
    ]);
    host.endCurrent();
    expect(ctl.getSnapshot().status).toBe("ended");
  });

  it("pauses and resumes through the host", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A.", "B."]);
    ctl.play();
    ctl.pause();
    expect(ctl.getSnapshot().status).toBe("paused");
    expect(host.pausedCount).toBe(1);
    ctl.play();
    expect(ctl.getSnapshot().status).toBe("speaking");
  });

  it("stays paused when the current block ends right after pause()", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A.", "B."]);
    ctl.play();
    ctl.pause();
    host.endCurrent();
    expect(ctl.getSnapshot()).toMatchObject({ status: "paused", chunkIndex: 1 });
    expect(host.spoken.map((s) => s.text)).toEqual(["A."]);
    ctl.play();
    expect(ctl.getSnapshot().status).toBe("speaking");
    expect(host.spoken.map((s) => s.text)).toEqual(["A.", "B."]);
  });

  it("stop() cancels the queue and resets to the head", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A.", "B."]);
    ctl.play(1);
    expect(host.spoken[0].text).toBe("B.");
    ctl.stop();
    expect(host.cancelled).toBeGreaterThan(0);
    const snap = ctl.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.chunkIndex).toBe(0);
    ctl.play();
    expect(host.spoken[host.spoken.length - 1].text).toBe("A.");
  });

  it("warns with a fallback flag when the requested language has no voice", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["这是中文内容。"]);
    expect(ctl.getSnapshot().preferredLang).toBe("zh");
    expect(ctl.getSnapshot().fallback).toBe(true);
    ctl.play();
    expect(host.spoken[0].lang).toBe("zh-CN");
    expect(host.spoken[0].voiceURI).toBe("en1");
  });

  it("picks the matched voice once a late voiceschanged event arrives", () => {
    const host = new FakeHost([]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["中文。"]);
    expect(ctl.getSnapshot().voices).toEqual([]);
    expect(ctl.getSnapshot().fallback).toBe(false); // no voices → no fallback claim

    host.emitVoicesChanged([voice("zh1", "zh-CN", "Xiaoxiao")]);
    const snap = ctl.getSnapshot();
    expect(snap.voices).toHaveLength(1);
    expect(snap.fallback).toBe(false);
    ctl.play();
    expect(host.spoken[0].voiceURI).toBe("zh1");
  });

  it("replacing blocks while speaking cancels the old queue (document switch)", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["Old one.", "Old two."]);
    ctl.play();
    expect(host.cancelled).toBe(0);
    ctl.setBlocks(["New one."]);
    expect(host.cancelled).toBeGreaterThan(0);
    expect(ctl.getSnapshot().chunkCount).toBe(1);
    expect(ctl.getSnapshot().status).toBe("idle");
  });

  it("play() from a requested index starts at that block", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A.", "B.", "C."]);
    ctl.play(2);
    expect(host.spoken[0].text).toBe("C.");
  });

  it("records an utterance error and returns to idle", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A."]);
    ctl.play();
    host.failCurrent(new Error("audio device busy"));
    const snap = ctl.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.error).toBe("audio device busy");
  });

  it("stays idle and reports unsupported when there is no host", () => {
    const ctl = new ReaderTtsController(null);
    ctl.setBlocks(["A."]);
    ctl.play();
    const snap = ctl.getSnapshot();
    expect(snap.supported).toBe(false);
    expect(snap.status).toBe("idle");
  });

  it("dispose() detaches and stops playback", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A.", "B."]);
    ctl.play();
    ctl.dispose();
    expect(host.cancelled).toBeGreaterThan(0);
    expect(ctl.getSnapshot().status).toBe("idle");
  });

  it("ignores a cancelled utterance's late error after pause → play restarts", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A.", "B."]);
    ctl.play();
    const first = host.current!;
    ctl.pause();
    ctl.play();
    expect(ctl.getSnapshot().status).toBe("speaking");

    // WebView2/Chromium fires error "interrupted" on the cancelled utterance
    // after the replacement utterance has already started speaking.
    first.onerror?.(new Error("interrupted"));

    const snap = ctl.getSnapshot();
    expect(snap.status).toBe("speaking");
    expect(snap.error).toBeNull();
  });

  it("ignores a cancelled utterance's late end after stop", () => {
    const host = new FakeHost([voice("en1", "en-US", "Sara", true)]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["A.", "B."]);
    ctl.play();
    const first = host.current!;
    ctl.stop();
    const spokenBefore = host.spoken.length;

    first.onend?.();

    expect(ctl.getSnapshot().status).toBe("idle");
    expect(host.spoken.length).toBe(spokenBefore);
  });

  it("reads a selection queue with the same language detection and voice pick", () => {
    const host = new FakeHost([
      voice("en1", "en-US", "Sara", true),
      voice("zh1", "zh-CN", "Xiaoxiao"),
    ]);
    const ctl = new ReaderTtsController(host);
    ctl.setBlocks(["English head.", "这是选中的第一段。", "这是选中的第二段。", "English tail."]);
    ctl.play(1);
    expect(host.spoken[0].text).toBe("这是选中的第一段。");
    expect(host.spoken[0].lang).toBe("zh-CN");
    expect(host.spoken[0].voiceURI).toBe("zh1");

    // Re-selecting mid-read cancels the old queue and starts from the new one.
    ctl.setBlocks(["New selection."]);
    ctl.play(0);
    expect(host.cancelled).toBeGreaterThan(0);
    expect(host.spoken[host.spoken.length - 1].text).toBe("New selection.");
    expect(host.spoken[host.spoken.length - 1].voiceURI).toBe("en1");

    host.endCurrent();
    expect(ctl.getSnapshot().status).toBe("ended");
  });
});
