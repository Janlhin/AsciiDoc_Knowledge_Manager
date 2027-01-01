/**
 * Issue #397 — Quick Capture command contribution.
 *
 * `app:quick-capture` (`Mod+Shift+C`, no conflict with existing defaults) opens
 * the one-line input, pre-seeded with any DOM text selection so selected text
 * lands in Inbox with a single hotkey + Enter. `app:quick-capture-selection`
 * (`Mod+Shift+X`) reads the clipboard (copied selection) and APPENDS it to the
 * capture draft via `appendCaptureText`, never overwriting what is already there.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { appendCaptureText, quickCaptureDraft } from "@core/quickCapture";

export type QuickCaptureApp = Pick<GeodeApp, "vault" | "workspace" | "commands">;

function domSelection(): string {
  try {
    return typeof window === "undefined" ? "" : (window.getSelection()?.toString() ?? "");
  } catch {
    return "";
  }
}

export function registerQuickCaptureCommands(app: QuickCaptureApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:quick-capture",
      name: () => t("cmd.quickCapture"),
      hotkey: "Mod+Shift+C",
      callback: () => {
        quickCaptureDraft.set(domSelection().trim());
        app.workspace.openModal("quick-capture");
      },
    }),
    app.commands.register({
      id: "app:quick-capture-selection",
      name: () => t("cmd.quickCaptureSelection"),
      hotkey: "Mod+Shift+X",
      callback: () => {
        void (async () => {
          let text = "";
          try {
            text = await navigator.clipboard.readText();
          } catch (err) {
            console.warn("[quick-capture] clipboard read failed", err);
            text = domSelection();
          }
          if (text.trim() === "") return;
          quickCaptureDraft.set(appendCaptureText(quickCaptureDraft.get(), text));
          app.workspace.openModal("quick-capture");
        })();
      },
    }),
  ];
}
