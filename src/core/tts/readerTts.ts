/**
 * Reading-view text-to-speech engine.
 *
 * Uses the speech synthesizer hosted by the WebView2 window
 * (`window.speechSynthesis`, the standard Web Speech API) with no third-party
 * dependency. The reading view is spoken in short blocks behind an explicit
 * state machine (idle / speaking / paused / ended), so playback, pausing,
 * voice fallback and document switches stay predictable.
 *
 * The browser host sits behind the `TtsHost` interface; tests inject a fake
 * host to exercise the state machine, language fallback and the late-arriving
 * voice list without a real synthesizer.
 */

export type TtsStatus = "idle" | "speaking" | "paused" | "ended";
export type TtsLang = "zh" | "en";

export interface TtsVoiceLike {
  voiceURI: string;
  name: string;
  lang: string;
  default: boolean;
}

/** Minimal utterance shape the controller drives; the host adapts it to the
 *  real `SpeechSynthesisUtterance`. */
export interface TtsUtterance {
  text: string;
  lang: string;
  rate: number;
  voice: TtsVoiceLike | null;
  onend: (() => void) | null;
  onerror: ((error: unknown) => void) | null;
}

export interface TtsHost {
  getVoices(): TtsVoiceLike[];
  onVoicesChanged(listener: () => void): () => void;
  speak(utterance: TtsUtterance): void;
  cancel(): void;
  pause(): void;
  createUtterance(text: string): TtsUtterance;
}

/* -------------------------------------------------------------------------- */
/* Pure helpers (DOM-free, unit-tested directly)                              */
/* -------------------------------------------------------------------------- */

const CJK_RE = /[ぁ-んァ-ヶ㐀-䶿一-鿿豈-﫿]/;

/** Guess the content language from its text: CJK script → zh, otherwise en. */
export function detectLang(text: string): TtsLang {
  return CJK_RE.test(text) ? "zh" : "en";
}

export const TTS_RATE_MIN = 0.5;
export const TTS_RATE_MAX = 2;
export const TTS_RATE_DEFAULT = 1;

/** Speech rate stays inside the Web Speech API's sane 0.5–2.0 range. */
export function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return TTS_RATE_DEFAULT;
  return Math.min(TTS_RATE_MAX, Math.max(TTS_RATE_MIN, rate));
}

export interface VoicePick {
  voice: TtsVoiceLike | null;
  /** true when no voice matches the requested language; the picked voice is
   *  the system default (or null when the host exposes no voice at all). */
  fallback: boolean;
}

/** Pick a voice for the requested language: exact locale match, then a
 *  language-prefix match, then the default/first voice. `fallback` flags the
 *  last resort so the UI can warn explicitly instead of failing silently. */
export function pickVoice(voices: TtsVoiceLike[], lang: TtsLang): VoicePick {
  const wanted = lang.toLowerCase();
  const exact = voices.find((v) => v.lang.toLowerCase() === wanted);
  if (exact) return { voice: exact, fallback: false };
  const prefix = voices.find((v) => v.lang.toLowerCase().startsWith(wanted));
  if (prefix) return { voice: prefix, fallback: false };
  const fallbackVoice = voices.find((v) => v.default) ?? voices[0] ?? null;
  return { voice: fallbackVoice, fallback: voices.length > 0 };
}

const CHUNK_MAX = 220;

/** Split reading text into speakable blocks: blank-line paragraphs first,
 *  then sentence boundaries; anything still too long is cut at the limit. */
export function chunkText(text: string): string[] {
  const blocks = text
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const block of blocks) {
    if (block.length <= CHUNK_MAX) {
      out.push(block);
      continue;
    }
    const sentences = block.split(/(?<=[.!?。！？；;])\s+/);
    let cur = "";
    for (const sentence of sentences) {
      if (cur !== "" && cur.length + sentence.length + 1 > CHUNK_MAX) {
        out.push(cur.trim());
        cur = "";
      }
      if (sentence.length > CHUNK_MAX) {
        for (let i = 0; i < sentence.length; i += CHUNK_MAX) {
          out.push(sentence.slice(i, i + CHUNK_MAX));
        }
      } else {
        cur = cur === "" ? sentence : `${cur} ${sentence}`;
      }
    }
    if (cur.trim() !== "") out.push(cur.trim());
  }
  return out;
}

/** Map a scroll fraction (0 top → 1 bottom) onto a chunk index. Used to start
 *  playback from the currently visible position instead of the document head. */
export function chunkIndexForFraction(fraction: number, count: number): number {
  if (count <= 0) return 0;
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  return Math.min(count - 1, Math.floor(f * count));
}

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

export interface ReaderTtsSnapshot {
  status: TtsStatus;
  /** false when the host window exposes no speech synthesizer at all */
  supported: boolean;
  chunkCount: number;
  chunkIndex: number;
  rate: number;
  voices: TtsVoiceLike[];
  voiceURI: string | null;
  preferredLang: TtsLang;
  /** requested-language voice unavailable → speaking with the system default */
  fallback: boolean;
  /** last utterance error message, if any (cleared on the next play) */
  error: string | null;
}

function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(count - 1, Math.max(0, Math.floor(index)));
}

export class ReaderTtsController {
  private host: TtsHost | null;
  private chunks: string[] = [];
  private index = 0;
  private status: TtsStatus = "idle";
  private rate = TTS_RATE_DEFAULT;
  private voices: TtsVoiceLike[] = [];
  private voiceURI: string | null = null;
  private preferredLang: TtsLang = "en";
  private fallback = false;
  private error: string | null = null;
  private current: TtsUtterance | null = null;
  private listeners = new Set<() => void>();
  private detachVoices: (() => void) | null = null;
  private disposed = false;

  constructor(host: TtsHost | null) {
    this.host = host;
    if (host === null) return;
    // The voice list is often empty on first read and arrives later via the
    // `voiceschanged` event — keep a live subscription instead of a snapshot.
    this.voices = host.getVoices();
    this.detachVoices = host.onVoicesChanged(() => {
      if (this.disposed) return;
      this.voices = host.getVoices();
      this.reapplyVoice();
      this.emit();
    });
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot(): ReaderTtsSnapshot {
    return {
      status: this.status,
      supported: this.host !== null,
      chunkCount: this.chunks.length,
      chunkIndex: this.index,
      rate: this.rate,
      voices: this.voices,
      voiceURI: this.voiceURI,
      preferredLang: this.preferredLang,
      fallback: this.fallback,
      error: this.error,
    };
  }

  /** Replace the reading queue (and stop anything currently speaking). Called
   *  when the document changes or fresh DOM text is captured for playback. */
  setBlocks(blocks: string[]): void {
    this.stop();
    this.chunks = blocks.map((b) => b.trim()).filter((b) => b !== "");
    this.index = 0;
    this.preferredLang = detectLang(this.chunks.join("\n"));
    this.reapplyVoice();
    this.emit();
  }

  /** Start playback, optionally from a chunk index (e.g. the scroll-derived
   *  position). Resuming after a pause restarts from that index too, so a
   *  scroll or jump while paused is honored instead of replaying the head. */
  play(startIndex?: number): void {
    this.error = null;
    if (this.host === null || this.disposed) {
      this.status = "idle";
      this.emit();
      return;
    }
    if (this.chunks.length === 0) {
      this.status = "idle";
      this.emit();
      return;
    }
    if (this.status === "paused") {
      // Restart from the (possibly moved) position: cancel the paused queue
      // rather than resume the old utterance.
      this.host.cancel();
      this.current = null;
    }
    this.index = startIndex === undefined ? this.index : clampIndex(startIndex, this.chunks.length);
    this.speakCurrent();
  }

  pause(): void {
    if (this.status !== "speaking" || this.host === null) return;
    this.host.pause();
    this.status = "paused";
    this.emit();
  }

  /** Stop playback and return to the head of the queue. */
  stop(): void {
    if (this.host !== null) this.host.cancel();
    this.current = null;
    this.index = 0;
    this.status = "idle";
    this.emit();
  }

  setRate(rate: number): void {
    this.rate = clampRate(rate);
    this.emit();
  }

  selectVoice(voiceURI: string | null): void {
    this.voiceURI = voiceURI;
    this.reapplyVoice();
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.detachVoices?.();
    this.listeners.clear();
  }

  private speakCurrent(): void {
    const host = this.host;
    if (host === null || this.disposed) return;
    const text = this.chunks[this.index];
    if (text === undefined) {
      this.status = "ended";
      this.emit();
      return;
    }
    const picked = this.resolveVoice();
    this.fallback = picked.fallback;
    const utterance = host.createUtterance(text);
    utterance.lang = this.preferredLang === "zh" ? "zh-CN" : "en-US";
    utterance.rate = this.rate;
    utterance.voice = picked.voice;
    const self = this;
    // A cancelled utterance still fires an error event ("canceled" /
    // "interrupted") and may fire end late; only the utterance currently
    // tracked may advance or fail the queue, or stop() / pause→play would let
    // a stale callback clobber the new state.
    utterance.onend = () => {
      if (self.disposed || self.current !== utterance) return;
      self.current = null;
      if (self.index + 1 < self.chunks.length) {
        self.index += 1;
        // The synthesizer can still finish the current block after pause();
        // speaking the next one here would undo the pause.
        if (self.status === "paused") self.emit();
        else self.speakCurrent();
      } else {
        self.status = "ended";
        self.emit();
      }
    };
    utterance.onerror = (err: unknown) => {
      if (self.disposed || self.current !== utterance) return;
      self.current = null;
      self.error = err instanceof Error ? err.message : String(err);
      self.status = "idle";
      self.emit();
    };
    this.current = utterance;
    this.status = "speaking";
    host.speak(utterance);
    this.emit();
  }

  private resolveVoice(): { voice: TtsVoiceLike | null; fallback: boolean } {
    if (this.voiceURI !== null) {
      const chosen = this.voices.find((v) => v.voiceURI === this.voiceURI);
      if (chosen) return { voice: chosen, fallback: false };
    }
    return pickVoice(this.voices, this.preferredLang);
  }

  private reapplyVoice(): void {
    this.fallback = this.resolveVoice().fallback;
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }
}

/* -------------------------------------------------------------------------- */
/* Web Speech host adapter                                                    */
/* -------------------------------------------------------------------------- */

function toVoice(v: SpeechSynthesisVoice): TtsVoiceLike {
  return { voiceURI: v.voiceURI, name: v.name, lang: v.lang, default: v.default };
}

/** Build the host adapter around `window.speechSynthesis`. Returns null when
 *  the window exposes no synthesizer (the UI then shows an explicit message). */
export function createWebSpeechHost(): TtsHost | null {
  if (typeof window === "undefined" || window.speechSynthesis === undefined) {
    return null;
  }
  const synth = window.speechSynthesis;
  return {
    getVoices: () => synth.getVoices().map(toVoice),
    onVoicesChanged: (listener) => {
      synth.addEventListener("voiceschanged", listener);
      return () => synth.removeEventListener("voiceschanged", listener);
    },
    speak: (ut) => {
      const utterance = new SpeechSynthesisUtterance(ut.text);
      utterance.lang = ut.lang;
      utterance.rate = ut.rate;
      if (ut.voice !== null) {
        const real = synth.getVoices().find((v) => v.voiceURI === ut.voice?.voiceURI);
        utterance.voice = real ?? null;
      }
      utterance.onend = () => ut.onend?.();
      utterance.onerror = (event) => ut.onerror?.(event);
      synth.speak(utterance);
    },
    cancel: () => synth.cancel(),
    pause: () => synth.pause(),
    createUtterance: (text) => ({
      text,
      lang: "en-US",
      rate: TTS_RATE_DEFAULT,
      voice: null,
      onend: null,
      onerror: null,
    }),
  };
}
