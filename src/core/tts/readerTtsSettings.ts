/**
 * Persisted reading-view TTS settings (Store + localStorage pattern used across
 * core/appearance.ts, core/dailyNote.ts, ...). All values stay on-device: no
 * external model, no network request, no CSP change.
 */
import { Store } from "../store";
import {
  clampPitch,
  clampRate,
  clampVolume,
  TTS_PITCH_DEFAULT,
  TTS_RATE_DEFAULT,
  TTS_VOLUME_DEFAULT,
  type TtsEngineId,
} from "./readerTts";

export const READER_TTS_SETTINGS_KEY = "geode.readerTts.settings";

export interface ReaderTtsSettings {
  engineId: TtsEngineId;
  rate: number;
  volume: number;
  pitch: number;
  voiceURI: string | null;
  /** Primary language subtag to show in the voice list; null = all languages. */
  voiceLang: string | null;
  /** Pick a voice matching the current document's detected language. */
  autoVoiceByLang: boolean;
}

export function defaultReaderTtsSettings(): ReaderTtsSettings {
  return {
    engineId: "webspeech",
    rate: TTS_RATE_DEFAULT,
    volume: TTS_VOLUME_DEFAULT,
    pitch: TTS_PITCH_DEFAULT,
    voiceURI: null,
    voiceLang: null,
    autoVoiceByLang: true,
  };
}

export function loadReaderTtsSettings(): ReaderTtsSettings {
  const fallback = defaultReaderTtsSettings();
  try {
    const raw = localStorage.getItem(READER_TTS_SETTINGS_KEY);
    if (raw === null) return fallback;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      engineId: parsed.engineId === "webspeech" ? "webspeech" : fallback.engineId,
      rate: typeof parsed.rate === "number" ? clampRate(parsed.rate) : fallback.rate,
      volume: typeof parsed.volume === "number" ? clampVolume(parsed.volume) : fallback.volume,
      pitch: typeof parsed.pitch === "number" ? clampPitch(parsed.pitch) : fallback.pitch,
      voiceURI: typeof parsed.voiceURI === "string" ? parsed.voiceURI : null,
      voiceLang: typeof parsed.voiceLang === "string" ? parsed.voiceLang : null,
      autoVoiceByLang:
        typeof parsed.autoVoiceByLang === "boolean"
          ? parsed.autoVoiceByLang
          : fallback.autoVoiceByLang,
    };
  } catch {
    return fallback;
  }
}

function persist(settings: ReaderTtsSettings): void {
  try {
    localStorage.setItem(READER_TTS_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable — settings stay in memory for this session */
  }
}

export const readerTtsSettings = new Store<ReaderTtsSettings>(loadReaderTtsSettings());

function patch(values: Partial<ReaderTtsSettings>): void {
  const next = { ...readerTtsSettings.get(), ...values };
  readerTtsSettings.set(next);
  persist(next);
}

export function setReaderTtsRate(rate: number): void {
  patch({ rate: clampRate(rate) });
}

export function setReaderTtsVolume(volume: number): void {
  patch({ volume: clampVolume(volume) });
}

export function setReaderTtsPitch(pitch: number): void {
  patch({ pitch: clampPitch(pitch) });
}

export function setReaderTtsVoice(voiceURI: string | null): void {
  // Choosing an explicit voice disables language-driven auto selection.
  patch({ voiceURI, autoVoiceByLang: voiceURI === null ? readerTtsSettings.get().autoVoiceByLang : false });
}

export function setReaderTtsVoiceLang(lang: string | null): void {
  patch({ voiceLang: lang });
}

export function setReaderTtsAutoVoiceByLang(auto: boolean): void {
  patch({ autoVoiceByLang: auto, voiceURI: auto ? null : readerTtsSettings.get().voiceURI });
}

export function setReaderTtsEngine(engineId: TtsEngineId): void {
  patch({ engineId });
}
