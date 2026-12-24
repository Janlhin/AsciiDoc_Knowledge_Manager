/**
 * Issue #70 — AI owns its command contributions.
 *
 * `app:show-ai` (open the assistant panel) and `ai:proofread-note` (compose a
 * T-047 convention-check turn for the active note) keep their ids; only the
 * owner moved from App.tsx's shared core-command effect into this registrar,
 * called by the `ai` builtin plugin. The AiPanel itself remains shell-hosted.
 *
 * The proofread runner publishes the one-shot turn through the shared LLM
 * request store; the panel consumes it. This registrar only composes the turn
 * and surfaces the no-note / empty / too-large notices.
 */
import type { GeodeApp } from "@app/AppContext";
import { t, locale } from "@core/i18n";
import { startProofread } from "@core/llm/proofreadRunner";

export type AiApp = Pick<GeodeApp, "vault" | "metadata" | "workspace" | "commands">;

/**
 * Transient command toast — mirrors the App-level `command-notice` pill. A
 * separate class keeps it distinct from other feature toasts so they never
 * clobber each other.
 */
function showCommandNotice(message: string): void {
  document.querySelector("[data-testid='command-notice']")?.remove();
  const el = document.createElement("div");
  el.className = "command-notice";
  el.textContent = message;
  el.setAttribute("data-testid", "command-notice");
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 3000);
}

export function registerAiCommands(app: AiApp): Array<() => void> {
  const { vault, metadata, workspace, commands } = app;
  return [
    commands.register({
      // ADKM AI: reveal the AI chat panel (sidebar tab + command entry point).
      id: "app:show-ai",
      name: () => t("cmd.showAi"),
      callback: () => workspace.setRightPanel("ai"),
    }),
    commands.register({
      // T-047: send the active note + the T-046 rule set to the configured
      // model and render jumpable findings in the AI panel. The panel owns
      // the streaming; this only composes the turn.
      id: "ai:proofread-note",
      name: () => t("cmd.aiProofread"),
      callback: () => {
        void startProofread({
          vault,
          metadata,
          workspace,
          locale: locale.get(),
        }).then((result) => {
          const notice =
            result.status === "no-note" ? t("ai.proofreadNoNote")
            : result.status === "empty-note" ? t("ai.proofreadEmpty")
            : result.status === "too-large" ? t("ai.proofreadTooLarge")
            : null;
          if (notice !== null) showCommandNotice(notice);
        });
      },
    }),
  ];
}
