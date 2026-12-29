// @vitest-environment jsdom
/**
 * Right-sidebar TTS panel: registry wiring (opt-in, never an automatic
 * fallback), shared-session lifecycle, persisted speech parameters,
 * language-grouped voices, plugin-disable cleanup and selection reading.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KNOWN_BUILTIN_PANELS,
  RIGHT_PANEL_FALLBACK_ORDER,
  RIGHT_PANEL_PLUGIN,
  isPluginOwnedRightPanel,
  resolveRightPanel,
} from "@app/rightPanelRegistry";
import {
  clampPitch,
  clampVolume,
  groupVoicesByLang,
  TTS_ENGINES,
  type TtsVoiceLike,
} from "@core/tts/readerTts";
import {
  loadReaderTtsSettings,
  READER_TTS_SETTINGS_KEY,
  readerTtsSettings,
} from "@core/tts/readerTtsSettings";
import { readerTtsSession } from "@core/tts/readerTtsSession";
import { READ_SELECTION_EVENT } from "@core/tts/readerSelection";
import { ReaderTtsPanel } from "@features/readerTts/ReaderTtsPanel";
import { READER_TTS_PLUGIN_ID } from "@features/readerTts/readerTtsEnabled";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const voices: TtsVoiceLike[] = [
  { voiceURI: "en-us", name: "Sara", lang: "en-US", default: true },
  { voiceURI: "zh-cn", name: "Xiaoxiao", lang: "zh-CN", default: false },
  { voiceURI: "zh-tw", name: "Yunxi", lang: "zh-TW", default: false },
];

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let speak: ReturnType<typeof vi.fn>;
let cancel: ReturnType<typeof vi.fn>;
let lastUtterance: {
  text: string;
  lang: string;
  rate: number;
  volume: number;
  pitch: number;
  voice: TtsVoiceLike | null;
  onend?: (() => void) | null;
} | null;
let contentRef: { current: HTMLDivElement | null };
let scrollerRef: { current: HTMLDivElement | null };

function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  readerTtsSettings.set({
    engineId: "webspeech",
    rate: 1,
    volume: 1,
    pitch: 1,
    voiceURI: null,
    voiceLang: null,
    autoVoiceByLang: true,
  });
  speak = vi.fn((u: typeof lastUtterance) => {
    lastUtterance = u;
  });
  cancel = vi.fn();
  lastUtterance = null;
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: {
      getVoices: () => voices,
      addEventListener: () => {},
      removeEventListener: () => {},
      speak,
      cancel,
      pause: () => {},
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
  const content = document.createElement("div");
  content.innerHTML = "<p>Hello world</p><p>这是中文内容</p>";
  document.body.appendChild(content);
  contentRef = { current: content };
  scrollerRef = { current: document.createElement("div") };
  readerTtsSession.setEnabled(true);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  readerTtsSession.dispose();
  contentRef.current?.remove();
  localStorage.clear();
});

async function renderPanel() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(ReaderTtsPanel));
  });
}

describe("TTS right-sidebar panel registration", () => {
  it("registers tts as an opt-in plugin-owned panel at the end of fallback order", () => {
    expect(RIGHT_PANEL_PLUGIN.tts).toBe(READER_TTS_PLUGIN_ID);
    expect(isPluginOwnedRightPanel("tts")).toBe(true);
    expect(KNOWN_BUILTIN_PANELS.has("tts")).toBe(true);
    expect(RIGHT_PANEL_FALLBACK_ORDER.slice(-2)).toContain("tts");
    const all = () => true;
    expect(resolveRightPanel("tts", [], all)).toBe("tts");
    // Unknown persisted id must never auto-select the TTS panel.
    for (const id of KNOWN_BUILTIN_PANELS) {
      expect(resolveRightPanel("unknown-panel", [], all)).not.toBe("tts");
      expect(id).toBeTruthy();
    }
  });

  it("degrades a persisted tts panel when the reader-tts plugin is disabled", () => {
    const enabled = (id: string) => id !== READER_TTS_PLUGIN_ID;
    expect(resolveRightPanel("tts", [], enabled)).toBe("backlinks");
    expect(resolveRightPanel("tts", [{ id: "tts" }], enabled)).toBe("tts");
  });

  it("ships only the local Web Speech engine with no network-capable slot", () => {
    expect(TTS_ENGINES).toHaveLength(1);
    expect(TTS_ENGINES[0]).toMatchObject({ id: "webspeech", localOnly: true });
  });
});

describe("TTS panel controls, settings persistence and lifecycle", () => {
  it("keeps all reader-tts testids and renders volume, pitch, engine and language-grouped voices", async () => {
    await renderPanel();
    for (const id of [
      "reader-tts-panel",
      "reader-tts-bar",
      "reader-tts-play",
      "reader-tts-stop",
      "reader-tts-status",
      "reader-tts-rate",
      "reader-tts-volume",
      "reader-tts-pitch",
      "reader-tts-engine",
      "reader-tts-voice-lang",
      "reader-tts-voice",
      "reader-tts-auto-voice",
      "reader-tts-read-selection",
    ]) {
      expect(host?.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    const voiceSelect = host!.querySelector<HTMLSelectElement>('[data-testid="reader-tts-voice"]')!;
    const groups = [...voiceSelect.querySelectorAll("optgroup")].map((g) => g.getAttribute("label"));
    expect(groups).toEqual(["中文 (zh)", "English (en)"]);
    expect(voiceSelect.querySelectorAll("option").length).toBe(voices.length + 1);

    // Language filter narrows the voice list to the chosen language prefix.
    await act(async () => {
      setNativeValue(host!.querySelector<HTMLSelectElement>('[data-testid="reader-tts-voice-lang"]')!, "zh");
    });
    expect([...voiceSelect.querySelectorAll("optgroup")].map((g) => g.getAttribute("label"))).toEqual(["中文 (zh)"]);
    expect(voiceSelect.querySelectorAll("option").length).toBe(3);
  });

  it("persists rate, volume and pitch and applies them to the next utterance", async () => {
    await renderPanel();
    await act(async () => {
      setNativeValue(host!.querySelector<HTMLInputElement>('[data-testid="reader-tts-rate"]')!, "1.5");
      setNativeValue(host!.querySelector<HTMLInputElement>('[data-testid="reader-tts-volume"]')!, "0.35");
      setNativeValue(host!.querySelector<HTMLInputElement>('[data-testid="reader-tts-pitch"]')!, "1.3");
    });
    const saved = JSON.parse(localStorage.getItem(READER_TTS_SETTINGS_KEY) ?? "{}");
    expect(saved).toMatchObject({ rate: 1.5, volume: 0.35, pitch: 1.3 });
    expect(loadReaderTtsSettings()).toMatchObject({ rate: 1.5, volume: 0.35, pitch: 1.3 });
    expect(clampVolume(2)).toBe(1);
    expect(clampPitch(0)).toBe(0.5);

    await act(async () => {
      readerTtsSession.attach({
        docPath: "note.md",
        contentKey: "v1",
        contentRef,
        scrollerRef,
      });
      host!.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(lastUtterance).toMatchObject({ text: "Hello world", rate: 1.5, volume: 0.35, pitch: 1.3 });
  });

  it("auto-selects the voice for the document language and supports an explicit override", async () => {
    const groups = groupVoicesByLang(voices);
    expect(groups.map((g) => g.lang)).toEqual(["zh", "en"]);
    expect(groups[0].voices.map((v) => v.voiceURI)).toEqual(["zh-cn", "zh-tw"]);

    await renderPanel();
    await act(async () => {
      readerTtsSession.attach({
        docPath: "zh.md",
        contentKey: "zh",
        contentRef,
        scrollerRef,
      });
    });
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(lastUtterance?.voice?.voiceURI).toBe("zh-cn");

    await act(async () => {
      setNativeValue(host!.querySelector<HTMLSelectElement>('[data-testid="reader-tts-voice"]')!, "en-us");
    });
    expect(readerTtsSettings.get()).toMatchObject({ voiceURI: "en-us", autoVoiceByLang: false });
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="reader-tts-stop"]')!.click();
      host!.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(lastUtterance?.voice?.voiceURI).toBe("en-us");
  });

  it("clears an explicit voice that the chosen language filter would hide", async () => {
    await renderPanel();
    await act(async () => {
      setNativeValue(host!.querySelector<HTMLSelectElement>('[data-testid="reader-tts-voice"]')!, "en-us");
    });
    expect(readerTtsSettings.get().voiceURI).toBe("en-us");

    await act(async () => {
      setNativeValue(host!.querySelector<HTMLSelectElement>('[data-testid="reader-tts-voice-lang"]')!, "zh");
    });
    expect(readerTtsSettings.get()).toMatchObject({ voiceURI: null, voiceLang: "zh" });
    expect(host!.querySelector<HTMLSelectElement>('[data-testid="reader-tts-voice"]')!.value).toBe("");
  });

  it("reads the selection through READ_SELECTION_EVENT and stops on detach / plugin disable", async () => {
    await renderPanel();
    await act(async () => {
      readerTtsSession.attach({
        docPath: "ctx.md",
        contentKey: "ctx",
        contentRef,
        scrollerRef,
      });
    });
    await act(async () => {
      contentRef.current!.dispatchEvent(
        new CustomEvent(READ_SELECTION_EVENT, { detail: ["Selected text"] }),
      );
    });
    expect(speak).toHaveBeenCalled();
    expect(lastUtterance?.text).toBe("Selected text");
    const cancelsBeforeDisable = cancel.mock.calls.length;

    // Plugin disabled → session stops playback and cancels the utterance.
    await act(async () => {
      readerTtsSession.setEnabled(false);
    });
    expect(cancel.mock.calls.length).toBeGreaterThan(cancelsBeforeDisable);
    expect(readerTtsSession.getSnapshot().status).toBe("idle");
    expect(host!.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.disabled).toBe(false);

    await act(async () => {
      readerTtsSession.setEnabled(true);
      readerTtsSession.attach({
        docPath: "ctx.md",
        contentKey: "ctx",
        contentRef,
        scrollerRef,
      });
    });
    const cancelsBeforeDetach = cancel.mock.calls.length;
    await act(async () => {
      readerTtsSession.detach();
    });
    expect(cancel.mock.calls.length).toBeGreaterThanOrEqual(cancelsBeforeDetach);
    expect(readerTtsSession.getSnapshot().chunkCount).toBe(0);
  });
});
