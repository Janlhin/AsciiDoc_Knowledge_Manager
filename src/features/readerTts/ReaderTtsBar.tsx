import { useEffect, useSyncExternalStore, type ChangeEvent } from "react";
import { useI18n } from "@core/i18n";
import {
  TTS_ENGINES,
  groupVoicesByLang,
  type TtsEngineId,
} from "@core/tts/readerTts";
import { readerTtsSession } from "@core/tts/readerTtsSession";
import { Icon } from "@app/icons";
import "./readerTts.scss";

interface ReaderTtsBarProps {
  /** Optional reading-view refs: when supplied (e.g. standalone / tests) the
   *  bar attaches the shared session itself. The right-sidebar panel renders
   *  without props because EditorPane owns the attachment. */
  scrollerRef?: { current: HTMLDivElement | null };
  contentRef?: { current: HTMLDivElement | null };
  docPath?: string;
  contentKey?: string;
}

/**
 * Read-aloud controls backed by the shared `readerTtsSession`. Rendered inside
 * the right-sidebar TTS panel; never in the reading-view body.
 */
export function ReaderTtsBar({
  scrollerRef,
  contentRef,
  docPath,
  contentKey,
}: ReaderTtsBarProps) {
  const t = useI18n();
  const snap = useSyncExternalStore(
    readerTtsSession.subscribe,
    readerTtsSession.getSnapshot,
    readerTtsSession.getSnapshot,
  );

  useEffect(() => {
    if (!scrollerRef || !contentRef) return;
    readerTtsSession.attach({
      docPath: docPath ?? "",
      contentKey: contentKey ?? "",
      contentRef,
      scrollerRef,
    });
    return () => readerTtsSession.detach();
  }, [scrollerRef, contentRef, docPath, contentKey]);

  const groups = groupVoicesByLang(snap.voices);
  const visibleGroups =
    snap.voiceLang === null ? groups : groups.filter((g) => g.lang === snap.voiceLang);

  const handleRate = (event: ChangeEvent<HTMLInputElement>) => {
    readerTtsSession.setRate(Number(event.target.value));
  };
  const handleVolume = (event: ChangeEvent<HTMLInputElement>) => {
    readerTtsSession.setVolume(Number(event.target.value));
  };
  const handlePitch = (event: ChangeEvent<HTMLInputElement>) => {
    readerTtsSession.setPitch(Number(event.target.value));
  };
  const handleVoice = (event: ChangeEvent<HTMLSelectElement>) => {
    readerTtsSession.selectVoice(event.target.value || null);
  };
  const handleEngine = (event: ChangeEvent<HTMLSelectElement>) => {
    readerTtsSession.selectEngine(event.target.value as TtsEngineId);
  };
  const handleVoiceLang = (event: ChangeEvent<HTMLSelectElement>) => {
    const lang = event.target.value || null;
    // A voice hidden by the new language filter must not stay selected while
    // the controller still speaks with it; clear the explicit override.
    if (lang !== null && snap.voiceURI !== null) {
      const group = groups.find((g) => g.lang === lang);
      if (!group?.voices.some((v) => v.voiceURI === snap.voiceURI)) {
        readerTtsSession.selectVoice(null);
      }
    }
    readerTtsSession.selectVoiceLang(lang);
  };

  const statusLabel =
    snap.status === "speaking"
      ? t("readerTts.statusSpeaking", { current: snap.chunkIndex + 1, total: snap.chunkCount })
      : snap.status === "paused"
        ? t("readerTts.statusPaused")
        : snap.status === "ended"
          ? t("readerTts.statusEnded")
          : t("readerTts.statusIdle");

  const playLabel = snap.status === "speaking" ? t("readerTts.pause") : t("readerTts.play");

  return (
    <div className="reader-tts-bar" data-testid="reader-tts-bar">
      <button
        className="reader-tts-btn"
        type="button"
        data-testid="reader-tts-play"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => readerTtsSession.handlePlayPause()}
        disabled={!snap.supported}
        title={playLabel}
        aria-label={playLabel}
      >
        <Icon name={snap.status === "speaking" ? "pause" : "play"} size={14} />
      </button>
      <button
        className="reader-tts-btn"
        type="button"
        data-testid="reader-tts-stop"
        onClick={() => readerTtsSession.handleStop()}
        disabled={!snap.supported || snap.status === "idle"}
        title={t("readerTts.stop")}
        aria-label={t("readerTts.stop")}
      >
        <Icon name="stop" size={14} />
      </button>
      <span className="reader-tts-status" data-testid="reader-tts-status">
        {statusLabel}
      </span>

      <button
        className="reader-tts-action"
        type="button"
        data-testid="reader-tts-read-selection"
        onClick={() => readerTtsSession.requestReadSelection()}
        disabled={!snap.supported}
      >
        {t("readerTts.readSelection")}
      </button>

      <label className="reader-tts-field reader-tts-slider">
        <span>{t("readerTts.rate")}</span>
        <input
          type="range"
          min={0.5}
          max={2}
          step={0.1}
          value={snap.rate}
          onChange={handleRate}
          disabled={!snap.supported}
          aria-label={t("readerTts.rateAria")}
          data-testid="reader-tts-rate"
        />
        <span className="reader-tts-value">{snap.rate.toFixed(1)}</span>
      </label>

      <label className="reader-tts-field reader-tts-slider">
        <span>{t("readerTts.volume")}</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={snap.volume}
          onChange={handleVolume}
          disabled={!snap.supported}
          aria-label={t("readerTts.volumeAria")}
          data-testid="reader-tts-volume"
        />
        <span className="reader-tts-value">{Math.round(snap.volume * 100)}%</span>
      </label>

      <label className="reader-tts-field reader-tts-slider">
        <span>{t("readerTts.pitch")}</span>
        <input
          type="range"
          min={0.5}
          max={2}
          step={0.1}
          value={snap.pitch}
          onChange={handlePitch}
          disabled={!snap.supported}
          aria-label={t("readerTts.pitchAria")}
          data-testid="reader-tts-pitch"
        />
        <span className="reader-tts-value">{snap.pitch.toFixed(1)}</span>
      </label>

      <label className="reader-tts-field reader-tts-select-row">
        <span>{t("readerTts.engine")}</span>
        <select
          value={snap.engineId}
          onChange={handleEngine}
          disabled={!snap.supported}
          aria-label={t("readerTts.engine")}
          data-testid="reader-tts-engine"
        >
          {TTS_ENGINES.map((engine) => (
            <option key={engine.id} value={engine.id}>
              {t(engine.labelKey)}
            </option>
          ))}
        </select>
      </label>

      <label className="reader-tts-field reader-tts-select-row">
        <span>{t("readerTts.voiceLang")}</span>
        <select
          value={snap.voiceLang ?? ""}
          onChange={handleVoiceLang}
          disabled={!snap.supported || groups.length === 0}
          aria-label={t("readerTts.voiceLang")}
          data-testid="reader-tts-voice-lang"
        >
          <option value="">{t("readerTts.voiceLangAll")}</option>
          {groups.map((g) => (
            <option key={g.lang} value={g.lang}>
              {g.label}
            </option>
          ))}
        </select>
      </label>

      <label className="reader-tts-field reader-tts-select-row">
        <span>{t("readerTts.voice")}</span>
        <select
          value={snap.voiceURI ?? ""}
          onChange={handleVoice}
          disabled={!snap.supported || snap.voices.length === 0}
          aria-label={t("readerTts.voice")}
          data-testid="reader-tts-voice"
        >
          <option value="">{t("readerTts.voiceDefault")}</option>
          {visibleGroups.map((group) => (
            <optgroup key={group.lang} label={group.label}>
              {group.voices.map((voice) => (
                <option key={voice.voiceURI} value={voice.voiceURI}>
                  {voice.name} ({voice.lang})
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>

      <label className="reader-tts-checkbox">
        <input
          type="checkbox"
          checked={snap.autoVoiceByLang}
          onChange={(e) => readerTtsSession.setAutoVoiceByLang(e.target.checked)}
          disabled={!snap.supported}
          data-testid="reader-tts-auto-voice"
        />
        <span>{t("readerTts.autoVoice")}</span>
      </label>

      {!snap.supported && (
        <div className="reader-tts-warning" data-testid="reader-tts-warning">
          {t("readerTts.unsupported")}
        </div>
      )}
      {snap.supported && snap.fallback && snap.chunkCount > 0 && (
        <div className="reader-tts-warning" data-testid="reader-tts-warning">
          {t("readerTts.voiceFallback")}
        </div>
      )}
      {snap.supported && snap.chunkCount === 0 && snap.status === "idle" && (
        <div className="reader-tts-hint">{t("readerTts.empty")}</div>
      )}
    </div>
  );
}
