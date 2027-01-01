/**
 * Reading-breakpoint capture extension (issue #396).
 *
 * CAPTURE-ONLY ViewPlugin mirroring `foldPersistence.ts`: snapshots the main
 * cursor as `{ line, column, scrollTop }` to localStorage via `core/cursorStore`
 * so the reading position survives preview↔editor round-trips, tab switches and
 * app restarts. Restore happens in EditorPane (mount) and via the
 * `editor:jump-to-last-position` command using `applyCursorInfo`.
 *
 * Save is debounced (400ms) on selection/doc changes and scroll events, and
 * FLUSHED synchronously on destroy() — the critical flush for tab close and
 * preview↔editor rebuild. Gated on `rememberCursorPerFile` (off = no writes).
 */
import { rememberCursorPerFile } from "@core/appearance";
import { cursorInfoFromState, resolveCursorInfo, saveCursorInfo, type CursorInfo } from "@core/cursorStore";
import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

const DEBOUNCE_MS = 400;

/** Restore a saved breakpoint onto a live editor view (cursor + scrollTop). */
export function applyCursorInfo(view: EditorView, info: CursorInfo): void {
  const { pos, scrollTop } = resolveCursorInfo(view.state, info);
  view.dispatch({ selection: { anchor: pos } });
  view.scrollDOM.scrollTop = scrollTop;
}

export function cursorPersistence(getPath: () => string): Extension {
  return ViewPlugin.fromClass(
    class {
      private timer: number | null = null;
      private readonly onScroll = () => {
        this.schedule();
      };

      constructor(private readonly view: EditorView) {
        view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      }

      private schedule(): void {
        if (!rememberCursorPerFile.get()) return;
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => {
          this.timer = null;
          this.flush();
        }, DEBOUNCE_MS);
      }

      private flush(): void {
        if (!rememberCursorPerFile.get()) return;
        saveCursorInfo(getPath(), cursorInfoFromState(this.view.state, this.view.scrollDOM.scrollTop));
      }

      update(u: ViewUpdate) {
        if (u.transactions.some((tr) => tr.selection || tr.docChanged)) this.schedule();
      }

      destroy() {
        this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.flush();
      }
    },
  );
}
