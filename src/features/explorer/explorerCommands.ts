/**
 * Issue #70 — file-explorer owns its command contributions.
 *
 * Every command id and hotkey is unchanged; only the owner moved from App.tsx's
 * shared core-command effect to this registrar, called by the `file-explorer`
 * builtin plugin's onload. The registrar is shared-shape: a full GeodeApp and
 * the PluginManager AppHandle both satisfy it, so the plugin can register the
 * commands without a cast.
 *
 * `workspace:copy-url` and `workspace:edit-file-title` deliberately stay in the
 * shell: they belong to the workspace / editor feature even though their labels
 * reuse the explorer i18n namespace.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { isTauri, toAbsolutePath } from "@core/vault";
import { resolveNewNoteExtension } from "@core/newNote";
import { revealInSystem, openInDefaultApp } from "@core/reveal";

export type ExplorerApp = Pick<GeodeApp, "vault" | "workspace" | "commands">;

/**
 * Transient command toast — mirrors the App-level `command-notice` pill. A
 * separate class keeps it distinct from Explorer's `.link-update-notice` so
 * the two toasts never clobber each other.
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

/**
 * Register the file-explorer command set. Returns disposers; the plugin's
 * AppHandle Proxy tracks them, so disable() unregisters every command and a
 * repeated enable() cannot duplicate an id.
 */
export function registerExplorerCommands(app: ExplorerApp): Array<() => void> {
  const { vault, workspace, commands } = app;
  return [
    commands.register({
      id: "app:show-file-explorer",
      name: () => t("cmd.showFileExplorer"),
      callback: () => workspace.setLeftPanel("explorer"),
    }),
    // R215 (G3 §4): Obsidian "Create new note in new pane" (⌘⇧N). Reuses the
    // uniquePath + create path; splitActivePane returns null for a fileless
    // singleton (can't be split) → fall back to a new tab.
    commands.register({
      id: "file-explorer:new-file-in-new-pane",
      name: () => t("cmd.newNoteInNewPane"),
      hotkey: "Mod+Shift+N",
      callback: () => {
        void (async () => {
          const path = vault.uniquePath("", "Untitled", resolveNewNoteExtension());
          await vault.create(path, "");
          const paneId = workspace.splitActivePane("row");
          workspace.openFile(path, paneId ? { paneId } : { newTab: true });
        })().catch((err: unknown) => {
          showCommandNotice(err instanceof Error ? err.message : String(err));
        });
      },
    }),
    // R180 (G4-b): Obsidian "Reveal active file in navigation".
    commands.register({
      id: "file-explorer:reveal-active-file",
      name: () => t("cmd.revealActiveFile"),
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        if (path) workspace.requestRevealInExplorer(path);
      },
    }),
    // R183 (G3 ui-only→done): copy the active file's vault-relative path.
    commands.register({
      id: "file-explorer:copy-path",
      name: () => t("explorer.copyPath"),
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        if (!path) return;
        void navigator.clipboard.writeText(path).catch(() => {});
        showCommandNotice(t("explorer.copiedPath"));
      },
    }),
    // R241: Obsidian "Copy file path" — the file's absolute OS path. Desktop-only
    // (the Memory adapter has no vault path), gated like reveal-in-system.
    commands.register({
      id: "file-explorer:copy-absolute-path",
      name: () => t("explorer.copyAbsolutePath"),
      available: () => workspace.getActiveFile() !== null && vault.getVaultPath() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        const vp = vault.getVaultPath();
        if (!path || vp === null) return;
        void navigator.clipboard.writeText(toAbsolutePath(vp, path)).catch(() => {});
        showCommandNotice(t("explorer.copiedAbsolutePath"));
      },
    }),
    // R274: open the active file as another tab or in a right split. These mirror
    // Explorer's vetted right-click handlers and carry no path parameter; the
    // active markdown file is read at click time.
    commands.register({
      id: "file-explorer:open-in-new-tab",
      name: () => t("explorer.openInNewTab"),
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        if (path) workspace.openFile(path, { newTab: true });
      },
    }),
    commands.register({
      id: "file-explorer:open-to-right",
      name: () => t("explorer.openToRight"),
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        if (!path) return;
        const paneId = workspace.splitActivePane("row");
        workspace.openFile(path, paneId ? { paneId } : { newTab: true });
      },
    }),
    // R218 (G3 §6): reveal / open the active file via the OS shell. Desktop-only
    // (isTauri gate hides them in browser mode). The webview passes the
    // vault-relative path; the Rust command safe_join's it. The OS window IS the
    // feedback, so no toast — fire-and-forget, swallow host errors.
    commands.register({
      id: "file-explorer:reveal-in-system",
      name: () => t("cmd.revealInSystem"),
      available: () => isTauri() && workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        const root = vault.adapter.getVaultPath();
        if (!path || !root) return;
        void revealInSystem(root, path).catch(() => {});
      },
    }),
    commands.register({
      id: "file-explorer:open-in-default-app",
      name: () => t("cmd.openInDefaultApp"),
      available: () => isTauri() && workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        const root = vault.adapter.getVaultPath();
        if (!path || !root) return;
        void openInDefaultApp(root, path).catch(() => {});
      },
    }),
    // R184 (G3 ui-only→done): file-op commands route the active file to the
    // Explorer's existing vetted handlers via a one-shot store (no new write path).
    commands.register({
      id: "file-explorer:duplicate-file",
      name: () => t("explorer.makeCopy"),
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        if (path) workspace.requestExplorerFileAction("duplicate", path);
      },
    }),
    commands.register({
      id: "file-explorer:move-file",
      name: () => t("explorer.moveTo"),
      available: () => workspace.getActiveFile() !== null,
      callback: () => {
        const path = workspace.getActiveFile();
        if (path) workspace.requestExplorerFileAction("move", path);
      },
    }),
    commands.register({
      id: "file-explorer:new-folder",
      name: () => t("explorer.newFolder"),
      callback: () => workspace.requestExplorerFileAction("new-folder", null),
    }),
  ];
}
