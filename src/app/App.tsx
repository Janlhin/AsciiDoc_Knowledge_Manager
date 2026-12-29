import { useEffect, useMemo, useState } from "react";
import { useApp } from "./AppContext";
import { useStore } from "@core/store";
import {
  showRibbon, showStatusBar, setShowRibbon,
  defaultNewTabMode, setDefaultNewTabMode,
  showBacklinksInDocument, setShowBacklinksInDocument,
  quickFontZoom,
  deleteConfirm,
  attachmentDeleteMode,
} from "@core/appearance";
import type { NewTabMode } from "@core/appearance";
import { resolveAttachmentDeletion } from "@core/attachmentDeletion";
import { resolveNewNoteExtension } from "@core/newNote";
import { findTabLeaf } from "@core/workspace";
import { startSearchIndex } from "@core/indexer";
import { reportWindowReady } from "@core/windowReady";
import { workerPool } from "@core/workers/workerPool";
import { Icon } from "./icons";
import { resolveRightPanel, isPanelAvailable } from "./rightPanelRegistry";
import { Explorer } from "@features/explorer/Explorer";
import { resolveLeftPanel } from "@features/explorer/explorerPanel";
import { SearchPanel } from "@features/search/SearchPanel";
import { isGraphEnabled } from "@features/graph/graphEnabled";
import { AllPropertiesPanel } from "@features/allproperties/AllPropertiesPanel";
import { BacklinksPanel } from "@features/backlinks/BacklinksPanel";
import { BookmarksPanel } from "@features/bookmarks/BookmarksPanel";
import { OutlinePanel } from "@features/outline/OutlinePanel";
import { AiPanel } from "@features/ai/AiPanel";
import { OutgoingLinksPanel } from "@features/outgoinglinks";
import { FootnotesPanel } from "@features/footnotes";
import { FilePropertiesPanel } from "@features/editor/FilePropertiesPanel";
import { TagsPanel } from "@features/tags";
import { CalendarPanel } from "@features/calendar";
import { SyntaxGuidePanel } from "@features/syntaxGuide/SyntaxGuidePanel";
import { CommandPalette } from "@features/palette/CommandPalette";
import { QuickSwitcher } from "@features/palette/QuickSwitcher";
import { TemplateSelector } from "@features/palette/TemplateSelector";
import { SettingsModal, requestUpdateAutoCheck, APP_VERSION } from "@features/settings/SettingsModal";
import { buildDebugInfo } from "@core/debugInfo";
import { WorkspacesModal } from "@features/workspaces";
import { RecoveryModal } from "@features/recovery";
import { ConflictHost } from "@features/conflict";
import { CloudGuardBanner } from "@features/cloud-guard/CloudGuardBanner";
import { SlidesOverlay } from "@features/slides";
import { HoverPreview } from "@features/hover/HoverPreview";
import { isTauri, basename } from "@core/vault";
import { buildOpenUri } from "@core/obsidianUri";
import { confirmAction } from "@core/confirm";
import { updateSupported } from "@core/update";
import {
  backupSettings,
  checkBackupDir,
  pickBackupDir,
  resolveBackupDir,
  runBackup,
  saveBackupSettings,
  tauriBackupIO,
} from "@core/backup";
import { gitBackupSettings, REMOTE_KINDS } from "@core/backup/gitBackup";
import { requestBackupRunAll, requestSettingsSection } from "@core/settingsNav";
import { decideReapproveNotice, evaluateSchedule, type ReapproveNotice } from "@core/backup/backupSchedule";
import { useI18n, locale } from "@core/i18n";
import { pluginSafeMode } from "@core/pluginSafeMode";
import { loadObsidianPlugins } from "@compat/obsidian/loader";
import { TabDragContext, type TabDragState } from "./components/tabDrag";
import { SidebarResizer, PluginElementHost, SidebarPanelHost, SidebarPanelIcon, RibbonButton, SidebarToggle } from "./components/ShellChrome";
import { PaneTree } from "./components/PaneTree";
import { VaultPicker, VaultSwitcherModal, openVaultFlow } from "./components/VaultFlow";


/** R183 (G3): brief bottom toast for app-level command feedback (e.g. "copied").
 *  Mirrors the per-module local-notice convention (Explorer's showLinkUpdateNotice,
 *  blockRef's showBlockNotice) and reuses the shared `.link-update-notice` styling. */
function showCommandNotice(message: string): void {
  document.querySelector("[data-testid='command-notice']")?.remove();
  const el = document.createElement("div");
  // distinct class from Explorer's `.link-update-notice` (which it removes by
  // class) so the two toasts never clobber each other; shares styling via co-selector.
  el.className = "command-notice";
  el.textContent = message;
  el.setAttribute("data-testid", "command-notice");
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 3000);
}

export function App() {
  const app = useApp();
  const t = useI18n();
  const ws = useStore(app.workspace.state);
  const tree = useStore(app.vault.tree);
  const statusItems = useStore(app.plugins.statusBarItems);
  const statusBarElements = useStore(app.plugins.statusBarElements);
  const ribbonItems = useStore(app.plugins.ribbonItems);
  const sidebarPanels = useStore(app.plugins.sidebarPanels);
  /* #70: re-render the right-sidebar tabs/body and ribbon/empty-state graph
     entries when a plugin is toggled. */
  useStore(app.plugins.revision);
  const graphAvailable = isGraphEnabled(app.plugins);
  /* R94: Obsidian "Show ribbon" — hide the left primary nav (settings stay reachable
     via Ctrl+, / the command palette) */
  const ribbonVisible = useStore(showRibbon);
  /* R100: Obsidian "Show status bar" — hide the bottom status bar */
  const statusBarVisible = useStore(showStatusBar);

  useStore(app.plugins.revision); // re-render when a builtin plugin is enabled/disabled
  /* plugin-contributed sidebar panels (compat registerView custom views) */
  const leftPanels = sidebarPanels.filter((p) => p.side === "left");
  const rightPanels = sidebarPanels.filter((p) => p.side === "right");
  /* an unknown persisted id (e.g. the panel unregistered) falls back to the
     default panel WITHOUT mutating workspace state, so a panel that registers
     later wins again */
  const activeLeftPanel = leftPanels.find((p) => p.id === ws.leftPanel) ?? null;
  const activeRightPanel = rightPanels.find((p) => p.id === ws.rightPanel) ?? null;
  /* Issue #70: the Explorer, Search and Bookmarks panels are owned by builtin
     plugins. When a plugin is disabled, a persisted/stale id degrades to the
     next available panel (see resolveLeftPanel). */
  const explorerEnabled = app.plugins.isEnabled("file-explorer");
  const searchEnabled = app.plugins.isEnabled("search");
  const bookmarksEnabled = app.plugins.isEnabled("bookmarks");
  // #221: a disabled bookmarks plugin must not mount the Bookmarks panel;
  // degrade its persisted id before the shared left-panel resolver runs.
  const persistedLeft = ws.leftPanel === "bookmarks" && !bookmarksEnabled ? "search" : ws.leftPanel;
  const resolvedLeft = resolveLeftPanel(
    persistedLeft,
    activeLeftPanel?.id ?? null,
    explorerEnabled,
    searchEnabled,
  );
  /* effective panel ids AFTER fallback — selection highlights must agree with
     what is actually rendered, even when the persisted id is stale */
  const effectiveLeft = activeLeftPanel ? activeLeftPanel.id : resolvedLeft;
  /* #70: a pluginified panel whose plugin is disabled hides its tab and degrades
     to the next available panel; the resolver stays pure (see rightPanelRegistry). */
  const rightPanelAvailable = (panelId: string) =>
    isPanelAvailable(panelId, (pid) => app.plugins.isEnabled(pid));
  const effectiveRight = resolveRightPanel(
    ws.rightPanel,
    rightPanels,
    (id) => app.plugins.isEnabled(id),
  );

  /* tab drag state shared by every TabBar / pane drop overlay */
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const tabDrag = useMemo<TabDragState>(() => ({ draggingTabId, setDraggingTabId }), [draggingTabId]);

  /* if the dragged tab vanishes mid-drag (e.g. its file was deleted), dragend never
     fires on the removed element — clear the state so the drop overlay unmounts */
  useEffect(() => {
    if (draggingTabId !== null && findTabLeaf(ws.root, draggingTabId) === null) {
      setDraggingTabId(null);
    }
  }, [draggingTabId, ws.root]);

  /* first frame mounted: tell the backend it may reveal the hidden window */
  useEffect(() => {
    void reportWindowReady();
  }, []);

  /* ---- keep the derived search index in step with the vault (T-039) ---- */
  useEffect(() => {
    startSearchIndex(app);
  }, [app]);

  /* ---- scheduled backup: poll while the app is open (no OS service / cron) ---- */
  useEffect(() => {
    const SCHEDULE_POLL_MS = 30_000;
    let missedReported = false;
    let reapproveNotice: ReapproveNotice = { reported: false };
    const poll = () => {
      const settings = backupSettings.get();
      const decision = evaluateSchedule(settings.schedule, Date.now(), settings.lastAt);
      if (decision.state === "due" && settings.dir !== null && app.vault.isOpen) {
        missedReported = false;
        void (async () => {
          const grant = await resolveBackupDir(settings.dir!);
          const notice = decideReapproveNotice(reapproveNotice, grant);
          reapproveNotice = notice.next;
          if (grant === null) {
            // The persisted folder's session token is no longer valid. Re-grant
            // later (e.g. the user picks the folder again from Settings); the
            // notice fires once per dead-token lifetime so the 30s poll does
            // not spam the user with repeated toasts.
            if (notice.report) {
              showCommandNotice(t("backup.dirReapprove"));
              console.warn("[backup] scheduled run skipped: persisted backup folder token is no longer valid, re-approve required", settings.dir);
            }
            return;
          }
          saveBackupSettings({ ...settings, dir: grant.dir, dirToken: grant.token });
          const result = await runBackup(app.vault, tauriBackupIO(), {
            dir: grant.dir,
            dirToken: grant.token,
            keep: settings.keep,
            now: Date.now(),
          });
          if (!result.ok) {
            showCommandNotice(t("backup.failed", { reason: result.reason }));
            if (result.message) console.error("[backup] scheduled run failed", result.message);
          }
        })();
      } else if (decision.missed && !missedReported) {
        missedReported = true;
        const time = settings.lastAt !== null ? new Date(settings.lastAt).toLocaleString() : "";
        showCommandNotice(t("backup.missed", { time }));
      }
    };
    poll();
    const timer = window.setInterval(poll, SCHEDULE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [app, t]);

  /* ---- register core commands once ---- */
  useEffect(() => {
    const { workspace, vault, commands } = app;
    const disposers = [
      commands.register({
        id: "app:new-note",
        name: () => t("cmd.newNote"),
        hotkey: "Mod+N",
        callback: () => {
          void (async () => {
            const path = vault.uniquePath("", "Untitled", resolveNewNoteExtension());
            await vault.create(path, "");
            workspace.openFile(path);
          })();
        },
      }),
      commands.register({
        id: "app:toggle-mode",
        name: () => t("cmd.toggleMode"),
        hotkey: "Mod+E",
        callback: () => workspace.toggleActiveTabMode(),
      }),
      commands.register({
        id: "app:toggle-source",
        name: () => t("cmd.toggleSource"),
        hotkey: "Mod+Shift+E",
        callback: () => workspace.toggleActiveSourceMode(),
      }),
      // T-042: direct view-mode selection. The two toggles above only cycle a
      // pair of states, so "reading view" / "live preview" / "source" were not
      // addressable from the palette or rebindable as named commands.
      commands.register({
        id: "app:set-reading-view",
        name: () => t("cmd.setReadingView"),
        available: () => workspace.getActiveTab()?.viewType === "markdown",
        callback: () => {
          const tab = workspace.getActiveTab();
          if (tab?.viewType === "markdown") workspace.setTabMode(tab.id, "preview");
        },
      }),
      commands.register({
        id: "app:set-live-preview",
        name: () => t("cmd.setLivePreview"),
        available: () => workspace.getActiveTab()?.viewType === "markdown",
        callback: () => {
          const tab = workspace.getActiveTab();
          if (tab?.viewType === "markdown") workspace.setTabMode(tab.id, "live");
        },
      }),
      commands.register({
        id: "app:set-source-mode",
        name: () => t("cmd.setSourceMode"),
        available: () => workspace.getActiveTab()?.viewType === "markdown",
        callback: () => {
          const tab = workspace.getActiveTab();
          if (tab?.viewType === "markdown") workspace.setTabMode(tab.id, "source");
        },
      }),
      commands.register({
        id: "app:toggle-default-new-pane-mode",
        name: () => t("cmd.toggleDefaultNewPaneMode"),
        callback: () => {
          const order: NewTabMode[] = ["source", "live", "preview"];
          const next = order[(order.indexOf(defaultNewTabMode.get()) + 1) % order.length];
          setDefaultNewTabMode(next);
        },
      }),
      commands.register({
        // R254: Obsidian "Toggle stacked tabs" — stack/unstack the active tab group
        id: "workspace:toggle-stacked-tabs",
        name: () => t("cmd.toggleStackedTabs"),
        callback: () => workspace.toggleStacked(workspace.getActivePane().id),
      }),
      commands.register({
        id: "app:reload-plugins",
        name: () => t("cmd.reloadPlugins"),
        callback: () =>
          void (async () => {
            // sequential: external first, then the Obsidian compat layer.
            // A10 safe mode blocks both community sources; builtins are untouched.
            if (pluginSafeMode.get()) return;
            await app.plugins.loadExternal(vault);
            await loadObsidianPlugins(app, vault);
          })(),
      }),
      commands.register({
        id: "app:toggle-theme",
        name: () => t("cmd.toggleTheme"),
        callback: () => workspace.toggleTheme(),
      }),
      commands.register({
        id: "app:toggle-ribbon",
        name: () => t("cmd.toggleRibbon"),
        callback: () => setShowRibbon(!showRibbon.get()),
      }),
      commands.register({
        // R219: Obsidian backlink:toggle-backlinks-in-document — flips R154's
        // "Backlink in document" appearance setting (linked mentions at the note
        // bottom). Reuses the vetted store+setter; pure appearance toggle.
        id: "backlink:toggle-backlinks-in-document",
        name: () => t("cmd.toggleBacklinksInDocument"),
        callback: () => setShowBacklinksInDocument(!showBacklinksInDocument.get()),
      }),
      commands.register({
        // R195: Obsidian app:toggle-default-new-tab-view. Geode merges Obsidian's
        // view + editing-mode settings into one NewTabMode tri-state, so the single
        // command cycles all three (live → source → preview). Pure appearance setting.
        id: "app:toggle-default-new-tab-view",
        name: () => t("cmd.toggleDefaultNewTabView"),
        callback: () => {
          const order: NewTabMode[] = ["live", "source", "preview"];
          setDefaultNewTabMode(order[(order.indexOf(defaultNewTabMode.get()) + 1) % order.length]);
        },
      }),
      // R50 zoom — adjust the editor/preview font size (workspace.setFontSize
      // clamps + drives --editor-font-size). Mod+= / Mod+- / Mod+0 mirror the
      // Obsidian-canonical zoom keys; reset returns to the 16px default.
      commands.register({
        id: "app:zoom-in",
        name: () => t("cmd.zoomIn"),
        hotkey: "Mod+=",
        callback: () => workspace.setFontSize(workspace.state.get().fontSize + 1),
      }),
      commands.register({
        id: "app:zoom-out",
        name: () => t("cmd.zoomOut"),
        hotkey: "Mod+-",
        callback: () => workspace.setFontSize(workspace.state.get().fontSize - 1),
      }),
      commands.register({
        id: "app:zoom-reset",
        name: () => t("cmd.zoomReset"),
        hotkey: "Mod+0",
        callback: () => workspace.setFontSize(16),
      }),
      // R228: Obsidian "Rebuild vault cache" (Files & Links → Advanced). Re-walks the
      // vault and rebuilds the in-memory metadata parse cache via the vetted rebuildAll
      // (read-only — no .md writes; same engine the vault-load path runs).
      commands.register({
        id: "app:rebuild-cache",
        name: () => t("cmd.rebuildCache"),
        callback: () => void app.metadata.rebuildAll().then(() => showCommandNotice(t("cmd.rebuildCacheDone"))),
      }),
      commands.register({
        id: "app:open-settings",
        name: () => t("cmd.openSettings"),
        hotkey: "Mod+,",
        callback: () => workspace.openModal("settings"),
      }),
      commands.register({
        id: "app:toggle-left-sidebar",
        name: () => t("cmd.toggleLeftSidebar"),
        callback: () => workspace.toggleLeftSidebar(),
      }),
      commands.register({
        id: "app:toggle-right-sidebar",
        name: () => t("cmd.toggleRightSidebar"),
        callback: () => workspace.toggleRightSidebar(),
      }),
      // R181 (G3): per-view "Show X" commands — open/focus an existing sidebar
      // panel (setLeft/RightPanel also opens the sidebar). Real handlers, no empty
      // rows; mirrors Obsidian's "Backlinks: Show backlinks" / "Outline: Show outline" etc.
      // R217 (G3 §0): Obsidian "Show debug info" — copy version/platform/locale/plugins to
      // the clipboard for bug reports. buildDebugInfo is pure; the gathered values are live.
      commands.register({
        id: "app:show-debug-info",
        name: () => t("cmd.showDebugInfo"),
        callback: () => {
          const plugins = app.plugins.list().map((e) => ({
            name: typeof e.plugin.name === "function" ? e.plugin.name() : e.plugin.name,
            id: e.plugin.id,
            enabled: e.enabled,
          }));
          const text = buildDebugInfo({
            version: APP_VERSION,
            platform: navigator.platform || navigator.userAgent || "unknown",
            locale: locale.get(),
            plugins,
            // Filled by perfMark() during boot (metadata index, search scan, graph).
            perf: (globalThis as unknown as { __geodePerf?: Record<string, number> })
              .__geodePerf,
          });
          void navigator.clipboard.writeText(text).catch(() => {});
          showCommandNotice(t("debugInfo.copied"));
        },
      }),
      // R183 (G3 ui-only→done): "copy Obsidian URL" command on the active file
      // (reuse buildOpenUri; pure read + clipboard, no vault write). The explorer
      // copy-path commands live in the file-explorer plugin (Issue #70).
      commands.register({
        id: "workspace:copy-url",
        name: () => t("explorer.copyObsidianUrl"),
        available: () => workspace.getActiveFile() !== null,
        callback: () => {
          const path = workspace.getActiveFile();
          if (!path) return;
          void navigator.clipboard.writeText(buildOpenUri(vault.vaultName, path)).catch(() => {});
          showCommandNotice(t("explorer.copiedUrl"));
        },
      }),
      commands.register({
        id: "workspace:edit-file-title",
        name: () => t("explorer.rename"),
        available: () => workspace.getActiveFile() !== null,
        callback: () => {
          const path = workspace.getActiveFile();
          if (path) workspace.requestExplorerFileAction("rename", path);
        },
      }),
      commands.register({
        id: "app:close-tab",
        name: () => t("cmd.closeTab"),
        hotkey: "Mod+W",
        callback: () => {
          const tab = workspace.getActiveTab();
          if (tab) workspace.closeTab(tab.id);
        },
      }),
      commands.register({
        // R190: Obsidian workspace:close-others — close every other tab in the active
        // group. Reuses the vetted closeTab path (flush + recently-closed + skip pinned).
        id: "app:close-others",
        name: () => t("cmd.closeOthers"),
        callback: () => {
          const tab = workspace.getActiveTab();
          if (tab) workspace.closeOtherTabs(tab.id);
        },
      }),
      commands.register({
        // R190: Obsidian workspace:close-tab-group — close all tabs in the active group.
        id: "app:close-tab-group",
        name: () => t("cmd.closeTabGroup"),
        callback: () => {
          const tab = workspace.getActiveTab();
          if (tab) workspace.closeAllTabs(tab.id);
        },
      }),
      commands.register({
        // R161: Obsidian's real id is "app:delete-file"; no default hotkey
        // (matches Obsidian — users bind it in Hotkeys). Reuses the Explorer's
        // vetted flush-before-trash path → recoverable .trash, reactive cleanup.
        id: "app:delete-file",
        name: () => t("cmd.deleteFile"),
        available: () => workspace.getActiveFile() !== null,
        callback: () => {
          void (async () => {
            const path = workspace.getActiveFile();
            if (!path) return;
            // R242: confirm only when "Confirm file deletion" is on (delete still → recoverable .trash).
            if (deleteConfirm.get() && !(await confirmAction(t("explorer.deleteConfirmFile", { name: basename(path) }), t("explorer.delete"))))
              return;
            try {
              // R244: resolve orphaned attachments (body + frontmatter refs) BEFORE flush/trash —
              // the live index still holds this note's references; the "ask" prompt runs pre-flush.
              const orphans = await resolveAttachmentDeletion(
                app.metadata,
                path.endsWith(".md") ? new Set([path]) : new Set(),
                [path],
                attachmentDeleteMode.get(),
              );
              await workspace.flushAll();
              await vault.trash(path);
              // R244: trash orphans AFTER the note, via the same vetted recoverable .trash path.
              // Per-attachment try/catch (mirrors bulkDelete) — one failing orphan must not abort
              // the rest, and the note is already safely trashed.
              for (const att of orphans) {
                try {
                  await vault.trash(att);
                } catch (e) {
                  console.error("[app] delete-file: orphan attachment trash failed", att, e);
                }
              }
            } catch (err) {
              console.error("[app] delete-file failed", err);
            }
          })();
        },
      }),
      commands.register({
        id: "app:split-right",
        name: () => t("cmd.splitRight"),
        hotkey: "Mod+\\",
        callback: () => void workspace.splitActivePane("row"),
      }),
      commands.register({
        id: "app:split-down",
        name: () => t("cmd.splitDown"),
        hotkey: "Mod+Shift+\\",
        callback: () => void workspace.splitActivePane("column"),
      }),
      commands.register({
        id: "app:focus-next-pane",
        name: () => t("cmd.focusNextPane"),
        callback: () => workspace.focusAdjacentPane(1),
      }),
      commands.register({
        id: "app:focus-previous-pane",
        name: () => t("cmd.focusPreviousPane"),
        callback: () => workspace.focusAdjacentPane(-1),
      }),
      commands.register({
        id: "app:focus-left-pane",
        name: () => t("cmd.focusLeftPane"),
        callback: () => workspace.focusDirectionalPane("left"),
      }),
      commands.register({
        id: "app:focus-right-pane",
        name: () => t("cmd.focusRightPane"),
        callback: () => workspace.focusDirectionalPane("right"),
      }),
      commands.register({
        id: "app:focus-top-pane",
        name: () => t("cmd.focusTopPane"),
        callback: () => workspace.focusDirectionalPane("top"),
      }),
      commands.register({
        id: "app:focus-bottom-pane",
        name: () => t("cmd.focusBottomPane"),
        callback: () => workspace.focusDirectionalPane("bottom"),
      }),
      commands.register({
        id: "app:check-updates",
        name: () => t("cmd.checkUpdates"),
        available: () => updateSupported(),
        callback: () => {
          // flag first: the settings modal reads it on mount to land on the
          // About section and run one update check automatically
          requestUpdateAutoCheck();
          workspace.openModal("settings");
        },
      }),
    ];
    // Issue #70: the editor command set (format / block-ref / motion / edit /
    // link / table / search registrars plus the inline fold/metadata/date/merge
    // commands) is owned by the `editor` builtin plugin, registered at boot by
    // PluginManager — NOT by this effect. note-composer commands are owned by the
    // note-composer plugin the same way; registering both would replace/duplicate
    // the same ids.
    // R36 tab keyboard shortcuts. next/prev use LITERAL Ctrl on every platform
    // (Cmd+Tab is the macOS app switcher); go-to-N / new / reopen use Mod (Cmd on
    // mac, Ctrl elsewhere). All operate on the ACTIVE pane (Obsidian cycles within
    // the current tab group). Ctrl+Tab in the editor is intercepted by the R33
    // Prec.highest keydown handler before CM treats Tab as indentation.
    disposers.push(
      commands.register({
        id: "app:next-tab",
        name: () => t("cmd.nextTab"),
        hotkey: "Ctrl+Tab",
        callback: () => workspace.cycleActiveTab(1),
      }),
      commands.register({
        id: "app:previous-tab",
        name: () => t("cmd.previousTab"),
        hotkey: "Ctrl+Shift+Tab",
        callback: () => workspace.cycleActiveTab(-1),
      }),
      ...Array.from({ length: 8 }, (_, i) => {
        const n = i + 1;
        return commands.register({
          id: `app:go-to-tab-${n}`,
          name: () => t("cmd.goToTab", { n }),
          hotkey: `Mod+${n}`,
          callback: () => workspace.activateTabAt(n - 1),
        });
      }),
      commands.register({
        id: "app:go-to-last-tab",
        name: () => t("cmd.goToLastTab"),
        hotkey: "Mod+9",
        callback: () => workspace.activateLastTab(),
      }),
      commands.register({
        id: "app:new-tab",
        name: () => t("cmd.newTab"),
        hotkey: "Mod+T",
        callback: () => {
          void (async () => {
            const path = vault.uniquePath("", "Untitled", resolveNewNoteExtension());
            await vault.create(path, "");
            // R233: an explicit new working tab always focuses (Always focus new tabs setting
            // governs file-opens from links/panels, not the Cmd+T new-tab command).
            workspace.openFile(path, { newTab: true, focus: true });
          })();
        },
      }),
      commands.register({
        id: "app:reopen-closed-tab",
        name: () => t("cmd.reopenClosedTab"),
        hotkey: "Mod+Shift+T",
        callback: () => workspace.reopenClosedTab(),
      }),
    );
    // R37 back/forward navigation history (per-tab). Mod+Alt+Arrow are the
    // Obsidian-canonical keys (focus-pane lost them above).
    disposers.push(
      commands.register({
        id: "app:navigate-back",
        name: () => t("cmd.navigateBack"),
        hotkey: "Mod+Alt+ArrowLeft",
        callback: () => workspace.navigateBack(),
      }),
      commands.register({
        id: "app:navigate-forward",
        name: () => t("cmd.navigateForward"),
        hotkey: "Mod+Alt+ArrowRight",
        callback: () => workspace.navigateForward(),
      }),
    );
    // R39 pin active tab (no default key — Obsidian has none; also via tab double-click)
    disposers.push(
      commands.register({
        id: "app:toggle-pin",
        name: () => t("cmd.togglePin"),
        available: () => workspace.getActiveTab() != null,
        callback: () => {
          const tab = workspace.getActiveTab();
          if (tab) workspace.toggleTabPin(tab.id);
        },
      }),
    );
    // Issue #70: the R45 workspaces and R49 file-recovery commands live in
    // their own builtin plugins; the backup commands stay in the shell.
    disposers.push(
      // T-057 / D-026: optional off-disk backup. The target is picked once by the
      // user (another disk, a network share, or a cloud-sync folder) and every run
      // writes one timestamped archive there. No silent writes, no sync engine.
      commands.register({
        id: "backup:choose-folder",
        name: () => t("cmd.backupChooseFolder"),
        callback: () => {
          void (async () => {
            const picked = await pickBackupDir(backupSettings.get().dir);
            if (picked === null) return;
            const check = checkBackupDir(picked.dir, app.vault.getVaultPath());
            if (!check.ok) {
              showCommandNotice(t("backup.badDir"));
              return;
            }
            saveBackupSettings({ ...backupSettings.get(), dir: picked.dir, dirToken: picked.token });
            showCommandNotice(t("backup.dirSet", { dir: picked.dir }));
          })();
        },
      }),
      commands.register({
        id: "backup:run",
        name: () => t("cmd.backupRun"),
        callback: () => {
          const settings = backupSettings.get();
          if (settings.dir === null) {
            showCommandNotice(t("backup.noDir"));
            return;
          }
          void (async () => {
            // Tokens are session-scoped: re-grant the persisted folder through
            // the backend allowlist. A folder never approved by a native dialog
            // must be picked again before it can be written to.
            const grant = await resolveBackupDir(settings.dir!);
            if (grant === null) {
              showCommandNotice(t("backup.dirReapprove"));
              return;
            }
            saveBackupSettings({ ...settings, dir: grant.dir, dirToken: grant.token });
            showCommandNotice(t("backup.running"));
            const result = await runBackup(app.vault, tauriBackupIO(), {
              dir: grant.dir,
              dirToken: grant.token,
              keep: settings.keep,
              now: Date.now(),
            });
            if (!result.ok) {
              showCommandNotice(t("backup.failed", { reason: result.reason }));
              if (result.message) console.error("[backup] failed", result.message);
              return;
            }
            showCommandNotice(t("backup.done", { name: result.name, n: result.documents }));
          })();
        },
      }),
      // T-064: the remote-repository channel never runs headless from the
      // palette — a push needs the per-remote progress and failure reasons, so
      // both commands land on Settings → Backup (and "all" asks for one run).
      commands.register({
        id: "backup:remote-settings",
        name: () => t("cmd.backupRemoteSettings"),
        callback: () => {
          requestSettingsSection("backup");
          workspace.openModal("settings");
        },
      }),
      commands.register({
        id: "backup:remote-all",
        name: () => t("cmd.backupRemoteAll"),
        available: () => REMOTE_KINDS.some((kind) => gitBackupSettings.get().remotes[kind].enabled),
        callback: () => {
          requestBackupRunAll();
          requestSettingsSection("backup");
          workspace.openModal("settings");
        },
      }),
      // R203: vault switcher — NOT isTauri-gated (the recents list + modal are pure frontend;
      // reopening a recent path needs no native dialog). "Open another vault" inside it still
      // routes to openVaultFlow's native picker (desktop).
      commands.register({
        id: "app:switch-vault",
        name: () => t("cmd.switchVault"),
        callback: () => workspace.openModal("vaultswitcher"),
      }),
    );
    if (isTauri()) {
      disposers.push(
        commands.register({
          id: "app:open-vault",
          name: () => t("cmd.openVault"),
          callback: () => void openVaultFlow(app),
        }),
      );
    }
    return () => disposers.forEach((d) => d());
  }, [app]);

  /* ---- flush pending editor saves on close ---- */
  useEffect(() => {
    const flush = () => {
      void app.workspace.flushAll();
      // T-063: release every pooled worker when the app goes away; in-flight
      // tasks are rejected so no message listener is left orphaned.
      workerPool.terminateAll();
    };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);

    let disposed = false;
    let unlistenClose: (() => void) | null = null;
    if (isTauri()) {
      // dynamic import so the browser build never loads the Tauri module
      void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        // Tauri v2 close semantics: `api.prevent_close()` is called by the
        // framework whenever the frontend has a close-requested listener, so
        // the window never closes by itself — the JS side owns it. We proved
        // that the JS `destroy()` path is inert here, so the Rust side
        // (src-tauri/src/main.rs on_window_event) is the real backstop that
        // tears the window down; it waits ~600ms for us to flush.
        //
        // Therefore this handler's only job is to flush unsaved edits, and it
        // must NEVER throw: a rejected handler makes the @tauri-apps wrapper
        // skip its own window.destroy(). Guard every call (optional chaining +
        // .catch) and cap the wait so a missing or stalling workspace can
        // never block the close.
        const unlisten = await win.onCloseRequested(async () => {
          try {
            await Promise.race([
              Promise.resolve(app?.workspace?.flushAll?.()).catch(() => {}),
              new Promise<void>((r) => setTimeout(r, 300)),
            ]).catch(() => {});
          } catch {
            /* never block the close */
          }
        });
        if (disposed) unlisten();
        else unlistenClose = unlisten;
      }).catch((err) => {
        // Never fail silently: a registration failure here is what leaves the
        // title-bar X dead, so it must be visible in the console.
        console.error("[geode] failed to register the close handler", err);
      });
    }

    return () => {
      disposed = true;
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
      unlistenClose?.();
    };
  }, [app]);

  /* ---- default context menu guard ---- */
  // WebView2's browser menu (Refresh / Save as / Print / Inspect) has no place
  // in a desktop app. The editor / explorer / preview menus preventDefault
  // themselves; this only covers the remaining chrome. Text fields keep the
  // native menu so paste stays available.
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      if (!e.defaultPrevented) e.preventDefault();
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, []);

  /* ---- global hotkeys ---- */
  useEffect(() => {
    const onKeydown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && app.workspace.state.get().modal) {
        app.workspace.closeModal();
        return;
      }
      app.commands.handleKeydown(e);
    };
    window.addEventListener("keydown", onKeydown);
    return () => window.removeEventListener("keydown", onKeydown);
  }, [app]);

  /* ---- R227: Ctrl/Cmd + wheel adjusts the font size (Obsidian "Quick font size adjustment").
     Gated on the toggle so the default (OFF) path keeps the browser's passive-scroll fast path —
     the non-passive listener only exists while the feature is on. ---- */
  const quickZoom = useStore(quickFontZoom);
  useEffect(() => {
    if (!quickZoom) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.deltaY === 0) return;
      e.preventDefault(); // intercept the webview's pinch/page zoom and change the font size instead
      app.workspace.setFontSize(app.workspace.state.get().fontSize + (e.deltaY < 0 ? 1 : -1));
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [app, quickZoom]);

  /* ---- no vault yet (desktop only) ---- */
  if (!tree) {
    return (
      <div className="app" data-testid="app-root">
        <VaultPicker />
      </div>
    );
  }

  return (
    <div className="app" data-testid="app-root">
      <CloudGuardBanner />
      {/* R20: appended "workspace*" classes mirror Obsidian's DOM so community
          theme CSS can target them — resident, additive only (contract) */}
      <div className="app-body workspace">
        {/* ribbon (R94: hidden when showRibbon is off) */}
        {ribbonVisible && (
        <nav className="ribbon workspace-ribbon side-dock-ribbon mod-left" aria-label={t("app.ribbonAria")}>
          {explorerEnabled && (
            <RibbonButton
              icon="files"
              title={t("app.ribbonExplorer")}
              active={ws.leftSidebarOpen && effectiveLeft === "explorer"}
              onClick={() =>
                effectiveLeft === "explorer" && ws.leftSidebarOpen
                  ? app.workspace.toggleLeftSidebar()
                  : app.workspace.setLeftPanel("explorer")
              }
            />
          )}
          {searchEnabled && (
            <RibbonButton
              icon="search"
              title={t("app.ribbonSearch")}
              active={ws.leftSidebarOpen && effectiveLeft === "search"}
              onClick={() =>
                effectiveLeft === "search" && ws.leftSidebarOpen
                  ? app.workspace.toggleLeftSidebar()
                  : app.workspace.setLeftPanel("search")
              }
            />
          )}
          {bookmarksEnabled && (
            <RibbonButton
              icon="bookmark"
              title={t("app.ribbonBookmarks")}
              active={ws.leftSidebarOpen && effectiveLeft === "bookmarks"}
              onClick={() =>
                effectiveLeft === "bookmarks" && ws.leftSidebarOpen
                  ? app.workspace.toggleLeftSidebar()
                  : app.workspace.setLeftPanel("bookmarks")
              }
            />
          )}
          {graphAvailable && (
            <>
              <RibbonButton icon="graph" title={t("app.ribbonGraph")} onClick={() => app.workspace.openGraph()} />
              <RibbonButton icon="graph" title={t("app.ribbonGpuGraph")} onClick={() => app.workspace.openGpuGraph()} />
            </>
          )}
          <RibbonButton
            icon="command"
            title={t("app.ribbonPalette")}
            onClick={() => app.workspace.openModal("palette")}
          />
          {rightPanelAvailable("syntax-guide") && (
            <RibbonButton
              icon="help-circle"
              title={t("app.ribbonSyntaxGuide")}
              testid="ribbon-syntax-guide"
              active={ws.rightSidebarOpen && effectiveRight === "syntax-guide"}
              onClick={() => app.workspace.setRightPanel("syntax-guide")}
            />
          )}
          {/* plugin-contributed sidebar panels (compat registerView): one selector button each */}
          {leftPanels.map((p) => (
            <button
              key={p.id}
              className={`ribbon-btn${ws.leftSidebarOpen && effectiveLeft === p.id ? " is-active" : ""}`}
              title={p.title}
              aria-label={p.title}
              data-testid={`sidebar-panel-btn-${p.id}`}
              onClick={() =>
                effectiveLeft === p.id && ws.leftSidebarOpen
                  ? app.workspace.toggleLeftSidebar()
                  : app.workspace.setLeftPanel(p.id)
              }
            >
              <SidebarPanelIcon panel={p} />
            </button>
          ))}
          {/* plugin-contributed ribbon icons (compat addRibbonIcon); els own their handlers */}
          <PluginElementHost
            items={ribbonItems}
            elClassName="ribbon-btn"
            testid="plugin-ribbon-items"
          />
          <div className="ribbon-spacer" />
          <RibbonButton
            icon={ws.theme === "dark" ? "sun" : "moon"}
            title={t("app.ribbonTheme")}
            onClick={() => app.workspace.toggleTheme()}
          />
          <RibbonButton icon="settings" title={t("app.ribbonSettings")} onClick={() => app.workspace.openModal("settings")} />
        </nav>
        )}

        {/* left sidebar */}
        {ws.leftSidebarOpen && (
          <aside
            className="sidebar sidebar-left workspace-split mod-horizontal mod-left-split"
            style={{ width: ws.leftWidth }}
            data-testid="left-sidebar"
          >
            {activeLeftPanel ? (
              <SidebarPanelHost key={activeLeftPanel.id} panel={activeLeftPanel} />
            ) : resolvedLeft === "bookmarks" ? (
              <BookmarksPanel />
            ) : resolvedLeft === "explorer" ? (
              <Explorer />
            ) : resolvedLeft === "search" ? (
              <SearchPanel />
            ) : (
              <div className="left-panel-disabled" data-testid="left-panel-unavailable">
                {t("app.leftPanelUnavailable")}
              </div>
            )}
            <SidebarResizer side="left" />
          </aside>
        )}

        {/* main area: recursive pane tree */}
        <main className="main workspace-split mod-vertical mod-root">
          <TabDragContext.Provider value={tabDrag}>
            <PaneTree node={ws.root} />
          </TabDragContext.Provider>
        </main>

        {/* right sidebar */}
        {ws.rightSidebarOpen && (
          <aside
            className="sidebar sidebar-right workspace-split mod-horizontal mod-right-split"
            style={{ width: ws.rightWidth }}
            data-testid="right-sidebar"
          >
            <SidebarResizer side="right" />
            <div className="right-tabs" role="tablist" aria-label={t("app.rightPanelAria")}>
              {rightPanelAvailable("backlinks") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "backlinks"}
                  className={`right-tab${effectiveRight === "backlinks" ? " is-active" : ""}`}
                  title={t("app.tabBacklinks")}
                  data-testid="right-tab-backlinks"
                  onClick={() => app.workspace.setRightPanel("backlinks")}
                >
                  <Icon name="link" size={15} />
                </button>
              )}
              {rightPanelAvailable("outgoinglinks") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "outgoinglinks"}
                  className={`right-tab${effectiveRight === "outgoinglinks" ? " is-active" : ""}`}
                  title={t("app.tabOutgoingLinks")}
                  data-testid="right-tab-outgoinglinks"
                  onClick={() => app.workspace.setRightPanel("outgoinglinks")}
                >
                  <Icon name="external-link" size={15} />
                </button>
              )}
              {rightPanelAvailable("footnotes") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "footnotes"}
                  className={`right-tab${effectiveRight === "footnotes" ? " is-active" : ""}`}
                  title={t("app.tabFootnotes")}
                  data-testid="right-tab-footnotes"
                  onClick={() => app.workspace.setRightPanel("footnotes")}
                >
                  <Icon name="footnote" size={15} />
                </button>
              )}
              {rightPanelAvailable("outline") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "outline"}
                  className={`right-tab${effectiveRight === "outline" ? " is-active" : ""}`}
                  title={t("app.tabOutline")}
                  data-testid="right-tab-outline"
                  onClick={() => app.workspace.setRightPanel("outline")}
                >
                  <Icon name="list" size={15} />
                </button>
              )}
              {rightPanelAvailable("allproperties") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "allproperties"}
                  className={`right-tab${effectiveRight === "allproperties" ? " is-active" : ""}`}
                  title={t("app.tabAllProperties")}
                  data-testid="right-tab-allproperties"
                  onClick={() => app.workspace.setRightPanel("allproperties")}
                >
                  <Icon name="book-open" size={15} />
                </button>
              )}
              {rightPanelAvailable("fileproperties") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "fileproperties"}
                  className={`right-tab${effectiveRight === "fileproperties" ? " is-active" : ""}`}
                  title={t("app.tabFileProperties")}
                  data-testid="right-tab-fileproperties"
                  onClick={() => app.workspace.setRightPanel("fileproperties")}
                >
                  <Icon name="file-text" size={15} />
                </button>
              )}
              {rightPanelAvailable("tags") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "tags"}
                  className={`right-tab${effectiveRight === "tags" ? " is-active" : ""}`}
                  title={t("app.tabTags")}
                  data-testid="right-tab-tags"
                  onClick={() => app.workspace.setRightPanel("tags")}
                >
                  <Icon name="hash" size={15} />
                </button>
              )}
              {rightPanelAvailable("calendar") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "calendar"}
                  className={`right-tab${effectiveRight === "calendar" ? " is-active" : ""}`}
                  title={t("app.tabCalendar")}
                  data-testid="right-tab-calendar"
                  onClick={() => app.workspace.setRightPanel("calendar")}
                >
                  <Icon name="calendar" size={15} />
                </button>
              )}
              {rightPanelAvailable("ai") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "ai"}
                  className={`right-tab${effectiveRight === "ai" ? " is-active" : ""}`}
                  title={t("app.tabAi")}
                  data-testid="right-tab-ai"
                  onClick={() => app.workspace.setRightPanel("ai")}
                >
                  <Icon name="sparkles" size={15} />
                </button>
              )}
              {rightPanelAvailable("syntax-guide") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "syntax-guide"}
                  className={`right-tab${effectiveRight === "syntax-guide" ? " is-active" : ""}`}
                  title={t("app.tabSyntaxGuide")}
                  data-testid="right-tab-syntax-guide"
                  onClick={() => app.workspace.setRightPanel("syntax-guide")}
                >
                  <Icon name="help-circle" size={15} />
                </button>
              )}
              {/* plugin-contributed sidebar panels (compat registerView): one tab each */}
              {rightPanels.map((p) => (
                <button
                  key={p.id}
                  role="tab"
                  aria-selected={effectiveRight === p.id}
                  className={`right-tab${effectiveRight === p.id ? " is-active" : ""}`}
                  title={p.title}
                  data-testid={`sidebar-panel-tab-${p.id}`}
                  onClick={() => app.workspace.setRightPanel(p.id)}
                >
                  <SidebarPanelIcon panel={p} />
                </button>
              ))}
            </div>
            <div className="right-panel-body">
              {activeRightPanel ? (
                <SidebarPanelHost key={activeRightPanel.id} panel={activeRightPanel} />
              ) : effectiveRight === "outline" ? (
                <OutlinePanel />
              ) : effectiveRight === "outgoinglinks" ? (
                <OutgoingLinksPanel />
              ) : effectiveRight === "footnotes" ? (
                <FootnotesPanel />
              ) : effectiveRight === "allproperties" ? (
                <AllPropertiesPanel />
              ) : effectiveRight === "fileproperties" ? (
                <FilePropertiesPanel />
              ) : effectiveRight === "tags" ? (
                <TagsPanel />
              ) : effectiveRight === "calendar" ? (
                <CalendarPanel />
              ) : effectiveRight === "ai" ? (
                <AiPanel />
              ) : effectiveRight === "backlinks" ? (
                <BacklinksPanel />
              ) : effectiveRight === "syntax-guide" ? (
                <SyntaxGuidePanel />
              ) : (
                <div className="right-panel-disabled" data-testid="right-panel-disabled">
                  {t("app.rightPanelDisabled")}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* C5: visible sidebar collapse/expand toggles (commands stay unbound,
            matching Obsidian's default — users bind keys in Hotkeys settings) */}
        <SidebarToggle
          side="left"
          open={ws.leftSidebarOpen}
          offset={(ribbonVisible ? 44 : 0) + (ws.leftSidebarOpen ? ws.leftWidth : 0)}
          label={t("cmd.toggleLeftSidebar")}
          onToggle={() => app.workspace.toggleLeftSidebar()}
        />
        <SidebarToggle
          side="right"
          open={ws.rightSidebarOpen}
          offset={ws.rightSidebarOpen ? ws.rightWidth : 0}
          label={t("cmd.toggleRightSidebar")}
          onToggle={() => app.workspace.toggleRightSidebar()}
        />
      </div>

      {/* status bar (R100: hidden when showStatusBar is off) */}
      {statusBarVisible && (
      <footer className="status-bar" data-testid="status-bar">
        {/* R237: the vault name is a persistent entry to the vault switcher (app:switch-vault) */}
        <button
          type="button"
          className="status-item status-vault"
          data-testid="status-vault"
          title={t("cmd.switchVault")}
          onClick={() => app.commands.execute("app:switch-vault")}
        >
          {app.vault.vaultName}
        </button>
        <span className="status-spacer" />
        {[...statusItems.entries()].map(([id, text]) => (
          <span key={id} className="status-item">
            {text}
          </span>
        ))}
        {/* element-based status bar items (compat addStatusBarItem) */}
        <PluginElementHost
          items={statusBarElements}
          elClassName="status-item"
          testid="plugin-status-bar-items"
        />
      </footer>
      )}

      {/* modals */}
      {ws.modal === "palette" && <CommandPalette />}
      {ws.modal === "switcher" && <QuickSwitcher />}
      {ws.modal === "templates" && <TemplateSelector />}
      {ws.modal === "settings" && <SettingsModal />}
      {/* Issue #70: both modals belong to builtin plugins; the shell mounts them
          only while the owning plugin is enabled. onunload closes an open modal
          before the disable lands, so a disabled plugin can never keep one up. */}
      {ws.modal === "workspaces" && app.plugins.isEnabled("workspaces") && <WorkspacesModal />}
      {ws.modal === "recovery" && app.plugins.isEnabled("file-recovery") && <RecoveryModal />}
      {ws.modal === "slides" && <SlidesOverlay />}
      {ws.modal === "vaultswitcher" && <VaultSwitcherModal />}

      {/* hover preview card (R25) — mounts the document-level hover controller */}
      <HoverPreview />

      {/* A3: blocked save-conflict resolution dialog (event-driven, one per path) */}
      <ConflictHost />
    </div>
  );
}

export { LAST_VAULT_KEY } from "./components/VaultFlow";
