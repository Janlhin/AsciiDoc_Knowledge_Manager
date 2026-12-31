/**
 * Cross-view shared TTS session: one controller for the whole app, driven by
 * the active reading view's refs and surfaced through the right-sidebar panel.
 *
 * The reading view calls `attach()` with its scroller/content refs, docPath and
 * rendered-body key; `ReaderTtsBar` (in the sidebar panel) only renders the
 * session's controls. Leaving the reading view, switching documents or
 * disabling the plugin calls `detach()` / `setEnabled(false)`, which cancels
 * any in-flight utterance so no speech synthesis leaks.
 */
import {
  READ_SELECTION_EVENT,
  extractReadingBlocks,
  extractSelectionBlocks,
} from "./readerSelection";
import {
  ReaderTtsController,
  chunkIndexForFraction,
  createTtsEngine,
  type ReaderTtsSnapshot,
} from "./readerTts";
import {
  readerTtsSettings,
  setReaderTtsAutoVoiceByLang,
  setReaderTtsEngine,
  setReaderTtsPitch,
  setReaderTtsRate,
  setReaderTtsVoice,
  setReaderTtsVoiceLang,
  setReaderTtsVolume,
} from "./readerTtsSettings";

export interface TtsElementRef {
  current: HTMLDivElement | null;
}

export interface ReaderTtsContext {
  docPath: string;
  contentKey: string;
  contentRef: TtsElementRef;
  scrollerRef: TtsElementRef;
}

function scrollFraction(scroller: HTMLDivElement | null): number {
  if (scroller === null) return 0;
  const max = scroller.scrollHeight - scroller.clientHeight;
  if (max <= 0) return 0;
  return scroller.scrollTop / max;
}

function sameBlocks(a: string[], b: string[] | null): boolean {
  return b !== null && a.length === b.length && a.every((block, i) => block === b[i]);
}

export class ReaderTtsSession {
  private controller: ReaderTtsController | null = null;
  /** Cached snapshot: useSyncExternalStore requires a stable reference until
   *  something actually changes. */
  private snapshot: ReaderTtsSnapshot | null = null;
  private listeners = new Set<() => void>();
  private detachController: (() => void) | null = null;
  private detachSettings: (() => void) | null = null;
  private context: ReaderTtsContext | null = null;
  private enabled = true;
  private blocks: string[] | null = null;
  private selectionMode = false;
  private activeSelection: string[] | null = null;
  private detachDom: (() => void) | null = null;

  /** Lazily (re-)create the controller so a host stubbed after module import is
   *  still picked up, and a plugin re-enable gets a fresh engine binding. The
   *  host adapter is only looked up when a controller is missing or unsupported,
   *  not on every snapshot read. */
  private ensureController(): ReaderTtsController {
    if (
      this.controller === null ||
      this.controller.getSnapshot().supported === false
    ) {
      const settings = readerTtsSettings.get();
      const host = createTtsEngine(settings.engineId)?.host ?? null;
      if (this.controller === null || host !== null) {
        this.detachController?.();
        this.controller = new ReaderTtsController(host, settings);
        this.snapshot = this.controller.getSnapshot();
        this.detachController = this.controller.subscribe(() => this.emit());
      }
    }
    if (this.detachSettings === null) {
      this.detachSettings = readerTtsSettings.subscribe(() => {
        this.ensureController().applySettings(readerTtsSettings.get());
      });
    }
    return this.controller;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): ReaderTtsSnapshot => {
    this.ensureController();
    return this.snapshot as ReaderTtsSnapshot;
  };

  private emit(): void {
    if (this.controller !== null) this.snapshot = this.controller.getSnapshot();
    this.listeners.forEach((fn) => fn());
  }

  /** Attach the reading view's DOM refs. Changing docPath or contentKey
   *  re-captures the prose (AsciiDoc renders asynchronously) and stops any
   *  playback from the previous document. */
  attach(ctx: ReaderTtsContext): void {
    const prev = this.context;
    const sameDoc =
      prev !== null &&
      prev.docPath === ctx.docPath &&
      prev.contentKey === ctx.contentKey &&
      prev.contentRef === ctx.contentRef &&
      prev.scrollerRef === ctx.scrollerRef;
    if (sameDoc) return;

    this.detachDom?.();
    this.detachDom = null;
    if (prev === null || prev.docPath !== ctx.docPath) {
      this.ensureController().stop();
      this.blocks = null;
      this.selectionMode = false;
      this.activeSelection = null;
    }
    this.context = ctx;
    this.captureBlocks();
    this.bindDom();
  }

  /** Leaving the reading view / closing the tab: cancel speech and clear refs.
   *  When the pane's identity is supplied, only detach if that pane currently
   *  owns the shared session, so unmounting another reading pane is harmless. */
  detach(pane?: Pick<ReaderTtsContext, "docPath" | "contentRef" | "scrollerRef">): void {
    const current = this.context;
    if (
      pane !== undefined &&
      current !== null &&
      (current.docPath !== pane.docPath ||
        current.contentRef !== pane.contentRef ||
        current.scrollerRef !== pane.scrollerRef)
    ) {
      return;
    }
    this.detachDom?.();
    this.detachDom = null;
    this.context = null;
    this.blocks = null;
    this.selectionMode = false;
    this.activeSelection = null;
    const ctl = this.ensureController();
    ctl.stop();
    ctl.setBlocks([]);
  }

  /** Plugin disabled → stop playback immediately and hide the panel entry;
   *  re-enabling recaptures the active reading view on the next attach. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.detach();
      return;
    }
    if (this.context !== null) {
      this.captureBlocks();
      this.bindDom();
    }
  }

  private captureBlocks(): void {
    const ctx = this.context;
    if (ctx === null || !this.enabled) return;
    const next = extractReadingBlocks(ctx.contentRef.current);
    if (sameBlocks(next, this.blocks)) return;
    this.selectionMode = false;
    this.activeSelection = null;
    this.blocks = next;
    this.ensureController().setBlocks(next);
  }

  private currentSelectionBlocks(): string[] {
    const root = this.context?.contentRef.current;
    return extractSelectionBlocks(root ?? null, root?.ownerDocument.getSelection() ?? null);
  }

  private startSelection(blocks: string[]): boolean {
    if (blocks.length === 0) return false;
    const ctl = this.ensureController();
    const same = this.selectionMode && sameBlocks(blocks, this.activeSelection);
    if (same && ctl.getSnapshot().status === "paused") {
      ctl.play();
      return true;
    }
    this.selectionMode = true;
    this.activeSelection = blocks;
    ctl.setBlocks(blocks);
    ctl.play(0);
    return true;
  }

  /** Restore the full-document queue when the user clears the selection. */
  private onSelectionChange = (): void => {
    if (this.currentSelectionBlocks().length > 0) return;
    if (!this.selectionMode) return;
    this.selectionMode = false;
    this.activeSelection = null;
    this.ensureController().setBlocks(this.blocks ?? []);
  };

  /** Listener for the reading view's context menu ("Read selection aloud"). */
  private onReadSelection = (event: Event): void => {
    const detail = (event as CustomEvent<string[] | undefined>).detail;
    this.startSelection(
      Array.isArray(detail) && detail.length > 0 ? detail : this.currentSelectionBlocks(),
    );
  };

  private bindDom(): void {
    const ctx = this.context;
    if (ctx === null || !this.enabled) return;
    const root = ctx.contentRef.current;
    const doc = root?.ownerDocument;
    this.detachDom?.();
    this.detachDom = null;
    if (root === null || doc === undefined) return;
    doc.addEventListener("selectionchange", this.onSelectionChange);
    root.addEventListener(READ_SELECTION_EVENT, this.onReadSelection);
    this.detachDom = () => {
      doc.removeEventListener("selectionchange", this.onSelectionChange);
      root.removeEventListener(READ_SELECTION_EVENT, this.onReadSelection);
    };
  }

  /** Context-menu entry point (also callable from tests / commands). */
  requestReadSelection(blocks?: string[]): boolean {
    if (!this.enabled) return false;
    return this.startSelection(blocks ?? this.currentSelectionBlocks());
  }

  handlePlayPause(): void {
    const ctl = this.ensureController();
    if (!ctl.getSnapshot().supported || !this.enabled) return;
    const selected = this.currentSelectionBlocks();
    if (selected.length > 0 && !sameBlocks(selected, this.activeSelection)) {
      this.startSelection(selected);
      return;
    }
    if (ctl.getSnapshot().status === "speaking") {
      ctl.pause();
      return;
    }
    if (this.startSelection(selected)) return;
    this.selectionMode = false;
    this.activeSelection = null;
    this.captureBlocks();
    const fresh = ctl.getSnapshot();
    if (fresh.chunkCount === 0) return;
    // Resuming a pause keeps the controller's current chunk: the reading view
    // does not auto-scroll while speaking, so deriving the start index from
    // scrollFraction would send a long document back to the beginning.
    if (fresh.status === "paused") {
      ctl.play();
      return;
    }
    ctl.play(chunkIndexForFraction(scrollFraction(this.context?.scrollerRef.current ?? null), fresh.chunkCount));
  }

  handleStop(): void {
    this.ensureController().stop();
  }

  setRate(rate: number): void {
    setReaderTtsRate(rate);
  }

  setVolume(volume: number): void {
    setReaderTtsVolume(volume);
  }

  setPitch(pitch: number): void {
    setReaderTtsPitch(pitch);
  }

  selectVoice(voiceURI: string | null): void {
    setReaderTtsVoice(voiceURI);
  }

  selectVoiceLang(lang: string | null): void {
    setReaderTtsVoiceLang(lang);
  }

  setAutoVoiceByLang(auto: boolean): void {
    setReaderTtsAutoVoiceByLang(auto);
  }

  selectEngine(engineId: "webspeech"): void {
    setReaderTtsEngine(engineId);
    this.ensureController();
  }

  dispose(): void {
    this.detach();
    this.detachSettings?.();
    this.detachSettings = null;
    this.detachController?.();
    this.detachController = null;
    this.controller?.dispose();
    this.controller = null;
    this.listeners.clear();
  }
}

/** The single app-wide TTS session. */
export const readerTtsSession = new ReaderTtsSession();
