import { useEffect, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { useI18n } from "@core/i18n";
import {
  ReaderTtsController,
  chunkIndexForFraction,
  createWebSpeechHost,
  type ReaderTtsSnapshot,
} from "@core/tts/readerTts";
import {
  READ_SELECTION_EVENT,
  extractReadingBlocks,
  extractSelectionBlocks,
} from "@core/tts/readerSelection";
import { Icon } from "@app/icons";
import "./readerTts.scss";

/** Scroll position as a 0→1 fraction of the scrollable range. */
function scrollFraction(scroller: HTMLElement | null): number {
  if (scroller === null) return 0;
  const max = scroller.scrollHeight - scroller.clientHeight;
  if (max <= 0) return 0;
  return scroller.scrollTop / max;
}

function sameBlocks(a: string[], b: string[] | null): boolean {
  return b !== null && a.length === b.length && a.every((block, i) => block === b[i]);
}

interface ReaderTtsBarProps {
  scrollerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  /** Current document path — playback stops and resets when it changes. */
  docPath: string;
  /** Rendered-body identity (the preview HTML string). Changes when the
   *  reading view re-renders its content — e.g. AsciiDoc renders
   *  asynchronously, so the first commit is only the "rendering" placeholder
   *  and the real prose arrives later; the bar re-captures blocks then. */
  contentKey: string;
}

/**
 * Reading-view read-aloud toolbar: play/pause/stop, speech rate and voice
 * picker. The controller lives for the bar's lifetime; leaving the reading
 * view or switching documents tears it down and cancels playback.
 */
export function ReaderTtsBar({ scrollerRef, contentRef, docPath, contentKey }: ReaderTtsBarProps) {
  const t = useI18n();
  const controllerRef = useRef<ReaderTtsController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new ReaderTtsController(createWebSpeechHost());
  }
  const [snap, setSnap] = useState<ReaderTtsSnapshot>(() =>
    controllerRef.current!.getSnapshot(),
  );
  /** Last captured prose — compared so an unrelated preview re-render that
   *  leaves the prose identical does not reset a running read. */
  const blocksRef = useRef<string[] | null>(null);
  /** True while the active queue came from a selection instead of the document. */
  const selectionModeRef = useRef(false);
  /** Selection blocks behind the active queue, used to distinguish a pause
   *  resume from a fresh selection made while paused. */
  const activeSelectionRef = useRef<string[] | null>(null);

  useEffect(() => {
    const ctl = controllerRef.current!;
    return ctl.subscribe(() => setSnap(ctl.getSnapshot()));
  }, []);

  /* Stop when the document changes or the bar unmounts (leaving the reading
     view / closing the tab). */
  useEffect(() => {
    blocksRef.current = null;
    selectionModeRef.current = false;
    activeSelectionRef.current = null;
    return () => controllerRef.current!.stop();
  }, [docPath]);

  /* Capture the document's prose after every rendered-body update (see
     contentKey): the first commit of an AsciiDoc preview has no prose yet,
     and a one-shot read on mount left the bar stuck on "nothing to read". */
  useEffect(() => {
    const ctl = controllerRef.current!;
    const next = extractReadingBlocks(contentRef.current);
    const prev = blocksRef.current;
    const same =
      prev !== null && prev.length === next.length && next.every((b, i) => b === prev[i]);
    if (same) return;
    selectionModeRef.current = false;
    activeSelectionRef.current = null;
    blocksRef.current = next;
    ctl.setBlocks(next);
  }, [docPath, contentKey, contentRef]);

  /** Replace the queue with the selection and start reading it from the head.
   *  setBlocks() cancels any in-flight full-document or older selection queue. */
  const startSelection = (blocks: string[]): boolean => {
    if (blocks.length === 0) return false;
    const ctl = controllerRef.current!;
    const same = selectionModeRef.current && sameBlocks(blocks, activeSelectionRef.current);
    if (same && ctl.getSnapshot().status === "paused") {
      ctl.play();
      return true;
    }
    selectionModeRef.current = true;
    activeSelectionRef.current = blocks;
    ctl.setBlocks(blocks);
    ctl.play(0);
    return true;
  };

  const currentSelectionBlocks = () =>
    extractSelectionBlocks(
      contentRef.current,
      contentRef.current?.ownerDocument.getSelection() ?? null,
    );

  /* Reading a selection is tied to the selection's lifetime: collapsing or
     clearing it stops playback and restores the full-document queue. */
  useEffect(() => {
    const doc = contentRef.current?.ownerDocument;
    if (doc === undefined) return;
    const onSelectionChange = () => {
      if (currentSelectionBlocks().length > 0) return;
      if (!selectionModeRef.current) return;
      selectionModeRef.current = false;
      activeSelectionRef.current = null;
      controllerRef.current!.setBlocks(blocksRef.current ?? []);
    };
    doc.addEventListener("selectionchange", onSelectionChange);
    return () => doc.removeEventListener("selectionchange", onSelectionChange);
  }, [contentRef, docPath]);

  /* Reading-view context menu ("Read selection") delegates to the bar. */
  useEffect(() => {
    const root = contentRef.current;
    if (root === null) return;
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<string[] | undefined>).detail;
      startSelection(Array.isArray(detail) && detail.length > 0 ? detail : currentSelectionBlocks());
    };
    root.addEventListener(READ_SELECTION_EVENT, onRequest);
    return () => root.removeEventListener(READ_SELECTION_EVENT, onRequest);
  }, [contentRef, docPath, contentKey]);

  useEffect(() => {
    const ctl = controllerRef.current!;
    return () => ctl.dispose();
  }, []);

  const reloadBlocks = () => {
    controllerRef.current!.setBlocks(extractReadingBlocks(contentRef.current));
  };

  const handlePlayPause = () => {
    const ctl = controllerRef.current!;
    if (!ctl.getSnapshot().supported) return;
    const selected = currentSelectionBlocks();
    // A newly drawn selection while reading (full document or an older
    // selection) cancels the active queue and starts from the new selection.
    if (selected.length > 0 && !sameBlocks(selected, activeSelectionRef.current)) {
      startSelection(selected);
      return;
    }
    if (ctl.getSnapshot().status === "speaking") {
      ctl.pause();
      return;
    }
    if (startSelection(selected)) return;
    selectionModeRef.current = false;
    activeSelectionRef.current = null;
    reloadBlocks();
    const fresh = ctl.getSnapshot();
    if (fresh.chunkCount === 0) return;
    const fraction = scrollFraction(scrollerRef.current);
    ctl.play(chunkIndexForFraction(fraction, fresh.chunkCount));
  };

  const handleStop = () => controllerRef.current!.stop();

  const handleRate = (event: ChangeEvent<HTMLInputElement>) => {
    controllerRef.current!.setRate(Number(event.target.value));
  };

  const handleVoice = (event: ChangeEvent<HTMLSelectElement>) => {
    controllerRef.current!.selectVoice(event.target.value || null);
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
        onClick={handlePlayPause}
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
        onClick={handleStop}
        disabled={!snap.supported || snap.status === "idle"}
        title={t("readerTts.stop")}
        aria-label={t("readerTts.stop")}
      >
        <Icon name="stop" size={14} />
      </button>
      {/* #206: status sits next to the play/stop controls, not at the far right. */}
      <span className="reader-tts-status" data-testid="reader-tts-status">
        {statusLabel}
      </span>

      <label className="reader-tts-field">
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
        />
      </label>

      <label className="reader-tts-field">
        <Icon name="volume" size={14} aria-hidden="true" />
        <select
          value={snap.voiceURI ?? ""}
          onChange={handleVoice}
          disabled={!snap.supported || snap.voices.length === 0}
          aria-label={t("readerTts.voice")}
          data-testid="reader-tts-voice"
        >
          <option value="">{t("readerTts.voiceDefault")}</option>
          {snap.voices.map((voice) => (
            <option key={voice.voiceURI} value={voice.voiceURI}>
              {voice.name} ({voice.lang})
            </option>
          ))}
        </select>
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
