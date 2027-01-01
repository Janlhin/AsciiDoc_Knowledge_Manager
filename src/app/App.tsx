import { Fragment, createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MouseEvent as ReactMouseEvent } from "react";
import { useApp } from "./AppContext";
import { useStore } from "@core/store";
import {
  showRibbon, showStatusBar, showTabTitleBar, setShowRibbon,
  focusMode, focusAutoHideSidebars, toggleFocusMode, exitFocusMode,
  defaultNewTabMode, setDefaultNewTabMode,
  showBacklinksInDocument, setShowBacklinksInDocument,
  quickFontZoom,
  deleteConfirm,
  attachmentDeleteMode,
} from "@core/appearance";
import type { NewTabMode } from "@core/appearance";
import { resolveAttachmentDeletion } from "@core/attachmentDeletion";
import { pruneCursorInfos } from "@core/cursorStore";
import { isIndexable } from "@core/parsers/indexable";
import { resolveNewNoteExtension } from "@core/newNote";
import { isEditableTextPath } from "@core/attachments";
import { heavyLoadMode } from "@core/heavyLoad";
import { MIN_PANE_FRACTION, findTabLeaf, isFilelessSingletonView } from "@core/workspace";
import { getCommandName } from "@core/commands";
import { startSearchIndex } from "@core/indexer";
import { reportWindowReady } from "@core/windowReady";
import { workerPool } from "@core/workers/workerPool";
import type { PaneLeaf, PaneNode, PaneSplit, TabState } from "@core/types";
import type { SidebarPanelContribution } from "@core/plugins";
import { Icon } from "./icons";
import { Ribbon, RibbonButton } from "./Ribbon";
import { SidebarPanelIcon } from "./components/SidebarPanelIcon";
export { SidebarPanelIcon };
import { isUiMotionReduced, useFlipMotion } from "./useFlipMotion";
import { resolveRightPanel, isPanelAvailable } from "./rightPanelRegistry";
import { Explorer } from "@features/explorer/Explorer";
import { resolveLeftPanel } from "@features/explorer/explorerPanel";
import { SearchPanel } from "@features/search/SearchPanel";
import { TasksPanel } from "@features/tasks/TasksPanel";
import { registerTaskCommands } from "@features/tasks/taskCommands";
import { EditorPane } from "@features/editor/EditorPane";
import { LargeNoteGuard } from "@features/editor/LargeNoteGuard";
import { IndexProgressStatus } from "./components/IndexProgressStatus";
import { EditorDisabledPlaceholder } from "@features/editor/EditorDisabledPlaceholder";
import { isEditorEnabled } from "@features/editor/editorEnabled";
import { GraphView } from "@features/graph/GraphView";
import { GpuGraphView } from "@features/graph/gpu/GpuGraphView";
import { GraphDisabledPlaceholder } from "@features/graph/GraphDisabledPlaceholder";
import { isGraphEnabled } from "@features/graph/graphEnabled";
import { AttachmentView } from "@features/attachment/AttachmentView";
import { AttachmentDisabledPlaceholder } from "@features/attachment/AttachmentDisabledPlaceholder";
import { isAttachmentEnabled } from "@features/attachment/attachmentEnabled";
import { formatPreviewer } from "@features/attachment/formatPreview";
import {
  DOC_AUDIT_PLUGIN_ID,
  BILINGUAL_ALIGN_PLUGIN_ID,
  REF_CHECK_PLUGIN_ID,
  isToolEnabled,
} from "@features/doc-tools/gating";
import { DocToolDisabledPlaceholder } from "@features/doc-tools/DisabledPlaceholder";
import { AllPropertiesPanel } from "@features/allproperties/AllPropertiesPanel";
import { BacklinksPanel } from "@features/backlinks/BacklinksPanel";
import { DocAuditView } from "@features/docaudit/DocAuditView";
import { BilingualAlignView } from "@features/bilingualalign/BilingualAlignView";
import { RefCheckView } from "@features/refcheck/RefCheckView";
import { VaultHealthView } from "@features/vaulthealth/VaultHealthView";
import { registerVaultHealthCommands } from "@features/vaulthealth/vaultHealthCommands";
import { BookmarksPanel } from "@features/bookmarks/BookmarksPanel";
import { OutlinePanel } from "@features/outline/OutlinePanel";
import { AiPanel } from "@features/ai/AiPanel";
import { OutgoingLinksPanel } from "@features/outgoinglinks";
import { FootnotesPanel } from "@features/footnotes";
import { FilePropertiesPanel } from "@features/editor/FilePropertiesPanel";
import { TagsPanel } from "@features/tags";
import { SyntaxGuidePanel } from "@features/syntaxGuide/SyntaxGuidePanel";
import { DailyCalendarPanel } from "@features/dailyNotes/DailyCalendarPanel";
import { ReviewPanel } from "@features/review/ReviewPanel";
import { RecentFilesPanel } from "@features/recentFiles/RecentFilesPanel";
import { ReaderTtsPanel } from "@features/readerTts/ReaderTtsPanel";
import { READER_TTS_PLUGIN_ID } from "@features/readerTts/readerTtsEnabled";
import { readerTtsSession } from "@core/tts/readerTtsSession";
import { CommandPalette } from "@features/palette/CommandPalette";
import { QuickCaptureModal } from "@features/palette/QuickCapture";
import { registerQuickCaptureCommands } from "@features/palette/quickCaptureCommands";
import { QuickSwitcher } from "@features/palette/QuickSwitcher";
import { TemplateSelector } from "@features/palette/TemplateSelector";
import { SettingsModal, requestUpdateAutoCheck, APP_VERSION } from "@features/settings/SettingsModal";
import { buildDebugInfo } from "@core/debugInfo";
import { WorkspacesModal } from "@features/workspaces";
import { RecoveryModal } from "@features/recovery";
import { ConflictHost } from "@features/conflict";
import { ExportSiteDialog } from "@features/export/ExportSiteDialog";
import { CloudGuardBanner } from "@features/cloud-guard/CloudGuardBanner";
import { SlidesOverlay } from "@features/slides";
import { HoverPreview } from "@features/hover/HoverPreview";
import { isTauri, basename } from "@core/vault";
import { loadRecentVaults, pushRecentVault, removeRecentVault } from "@core/recentVaults";
import { buildAdkmOpenUri } from "@core/obsidianUri";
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
import { maybeShowStartupDigestHint, vaultHealthStartupHint } from "@core/vaultHealth";
import { decideReapproveNotice, evaluateSchedule, type ReapproveNotice } from "@core/backup/backupSchedule";
import { useI18n, locale } from "@core/i18n";
import { PRODUCT } from "@core/product";
import { pluginSafeMode } from "@core/pluginSafeMode";
import { loadObsidianPlugins } from "@compat/obsidian/loader";

const LAST_VAULT_KEY = "geode.lastVaultPath";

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

/* ---------------- tab drag & drop plumbing ---------------- */

/** MIME type used to mark tab drags so foreign drags (files, text) are ignored. */
const TAB_MIME = "application/geode-tab";

type DropZone = "left" | "right" | "top" | "bottom" | "center";

interface TabDragState {
  draggingTabId: string | null;
  setDraggingTabId: (id: string | null) => void;
}

const TabDragContext = createContext<TabDragState>({
  draggingTabId: null,
  setDraggingTabId: () => {},
});

function isTabDrag(e: React.DragEvent): boolean {
  return e.dataTransfer.types.includes(TAB_MIME);
}

/** Map a pointer position inside an element to one of the 5 drop zones (25% edge bands). */
function zoneFromEvent(e: React.DragEvent<HTMLElement>): DropZone {
  const r = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - r.left) / Math.max(r.width, 1);
  const y = (e.clientY - r.top) / Math.max(r.height, 1);
  if (x < 0.25) return "left";
  if (x > 0.75) return "right";
  if (y < 0.25) return "top";
  if (y > 0.75) return "bottom";
  return "center";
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
  /* #475: focus writing mode is an in-memory overlay — derive the effective chrome
     from it instead of mutating showRibbon / showStatusBar / the workspace's sidebar
     flags, so exiting (or a crash/restart) restores the exact prior layout. */
  const inFocus = useStore(focusMode);
  const focusAutoHide = useStore(focusAutoHideSidebars);
  const sidebarsHidden = inFocus && focusAutoHide;
  /* R94: Obsidian "Show ribbon" — hide the left primary nav (settings stay reachable
     via Ctrl+, / the command palette); #475 focus mode overlays it off */
  const ribbonVisible = useStore(showRibbon) && !inFocus;
  /* R100: Obsidian "Show status bar" — hide the bottom status bar; #475 focus overlays it off */
  const statusBarVisible = useStore(showStatusBar) && !inFocus;
  /* #384: optional gentle status-bar hint (no modal) */
  const vaultHealthHint = useStore(vaultHealthStartupHint);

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
  const reviewEnabled = app.plugins.isEnabled("review");
  // #221: a disabled bookmarks plugin must not mount the Bookmarks panel;
  // #470: likewise for the review queue panel — degrade the persisted id
  // before the shared left-panel resolver runs.
  const persistedLeft = ws.leftPanel === "bookmarks" && !bookmarksEnabled ? "search" : ws.leftPanel === "review" && !reviewEnabled ? "search" : ws.leftPanel;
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

  /* Disabling the read-aloud plugin stops any in-flight speech immediately. */
  const pluginRevision = useStore(app.plugins.revision);
  useEffect(() => {
    readerTtsSession.setEnabled(app.plugins.isEnabled(READER_TTS_PLUGIN_ID));
  }, [pluginRevision, app]);

  /* tab drag state shared by every TabBar / pane drop overlay */
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const tabDrag = useMemo<TabDragState>(() => ({ draggingTabId, setDraggingTabId }), [draggingTabId]);

  /* Compositor-only position transitions for tab/pane reorders and theme fade. */
  const mainRef = useRef<HTMLElement>(null);
  const appBodyRef = useRef<HTMLDivElement>(null);
  const previousThemeRef = useRef(ws.theme);
  /* PR #573: the extracted <Ribbon> takes no reviewEnabled prop; portal the
     plugin-gated review button into its <nav> so the ribbon stays componentized. */
  const ribbonReviewHost = useMemo(() => {
    const el = document.createElement("div");
    el.style.display = "contents";
    return el;
  }, []);
  useEffect(() => {
    const host = ribbonReviewHost;
    if (!host || !ribbonVisible || !reviewEnabled) return;
    const nav = appBodyRef.current?.querySelector("nav.ribbon");
    if (!nav) return;
    const anchor = nav.querySelector('[data-testid="ribbon-syntax-guide"]');
    if (host.parentNode !== nav) nav.insertBefore(host, anchor);
    return () => {
      if (host.parentNode === nav) nav.removeChild(host);
    };
  }, [ribbonReviewHost, ribbonVisible, reviewEnabled, effectiveLeft, ws.leftSidebarOpen]);
  useFlipMotion(mainRef);
  useEffect(() => {
    if (previousThemeRef.current === ws.theme) return;
    previousThemeRef.current = ws.theme;
    const el = appBodyRef.current;
    if (!el || isUiMotionReduced()) return;
    el.classList.remove("ui-theme-fade");
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        el.classList.add("ui-theme-fade");
        el.addEventListener("animationend", () => el.classList.remove("ui-theme-fade"), { once: true });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      el.classList.remove("ui-theme-fade");
    };
  }, [ws.theme]);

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

  /* #384: optional startup status-bar hint when > N days since last digest */
  useEffect(() => {
    maybeShowStartupDigestHint();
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
          // A long-running backup can still be in flight on the next 30s poll:
          // `busy` means the schedule is already being served, not a failure.
          if (!result.ok && result.reason !== "busy") {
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
        // #475: focus writing mode — in-memory overlay hiding ribbon / both
        // sidebars / tab bars / status bar and enforcing the readable column.
        // Never writes the persisted show* settings, so exit restores fully.
        // Stays unbound by default: Mod+Shift+F belongs to app:show-search
        // (searchCommands.ts) and duplicate keymaps would silently swallow one.
        id: "app:toggle-focus-mode",
        name: () => t("cmd.toggleFocusMode"),
        callback: () => toggleFocusMode(),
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
        name: () => t("explorer.copyAdkmUrl"),
        available: () => workspace.getActiveFile() !== null,
        callback: () => {
          const path = workspace.getActiveFile();
          if (!path) return;
          void navigator.clipboard.writeText(buildAdkmOpenUri(vault.vaultName, path)).catch(() => {});
          showCommandNotice(t("explorer.copiedAdkmUrl"));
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
                isIndexable(path) ? new Set([path]) : new Set(),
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
              showCommandNotice(result.reason === "busy" ? t("backup.running") : t("backup.failed", { reason: result.reason }));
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
      // Issue #397: global Quick Capture to `00 Inbox/YYYYMMDD-HHmmss.adoc`
      ...registerQuickCaptureCommands(app),
      ...registerVaultHealthCommands(app),
    );
    disposers.push(...registerTaskCommands(app));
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
      // #475: Esc leaves focus writing mode (after any open modal took its own Esc)
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented && focusMode.get()) {
        exitFocusMode();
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
      <div ref={appBodyRef} className="app-body workspace">
        {/* ribbon (R94: hidden when showRibbon is off) */}
        {ribbonVisible && (
          <>
            <Ribbon
              t={t}
              ws={ws}
              effectiveLeft={effectiveLeft}
              effectiveRight={effectiveRight}
              explorerEnabled={explorerEnabled}
              searchEnabled={searchEnabled}
              bookmarksEnabled={bookmarksEnabled}
              graphAvailable={graphAvailable}
              rightPanelAvailable={rightPanelAvailable}
              leftPanels={leftPanels}
              ribbonItems={ribbonItems}
              workspace={app.workspace}
            />
            {reviewEnabled &&
              createPortal(
                <RibbonButton
                  icon="calendar"
                  title={t("app.ribbonReview")}
                  testid="ribbon-review"
                  active={ws.leftSidebarOpen && effectiveLeft === "review"}
                  onClick={() =>
                    effectiveLeft === "review" && ws.leftSidebarOpen
                      ? app.workspace.toggleLeftSidebar()
                      : app.workspace.setLeftPanel("review")
                  }
                />,
                ribbonReviewHost,
              )}
          </>
        )}

        {/* left sidebar (#475: overlaid hidden in focus mode without touching ws state) */}
        {ws.leftSidebarOpen && !sidebarsHidden && (
          <aside
            className="sidebar sidebar-left workspace-split mod-horizontal mod-left-split"
            style={{ width: ws.leftWidth }}
            data-testid="left-sidebar"
          >
            {activeLeftPanel ? (
              <SidebarPanelHost key={activeLeftPanel.id} panel={activeLeftPanel} />
            ) : resolvedLeft === "bookmarks" ? (
              <BookmarksPanel />
            ) : resolvedLeft === "review" ? (
              <ReviewPanel />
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
        <main ref={mainRef} className="main workspace-split mod-vertical mod-root">
          <TabDragContext.Provider value={tabDrag}>
            <PaneTree node={ws.root} />
          </TabDragContext.Provider>
        </main>

        {/* right sidebar (#475: overlaid hidden in focus mode without touching ws state) */}
        {ws.rightSidebarOpen && !sidebarsHidden && (
          <aside
            className="sidebar sidebar-right workspace-split mod-horizontal mod-right-split"
            style={{ width: ws.rightWidth }}
            data-testid="right-sidebar"
          >
            <SidebarResizer side="right" />
            <div className="right-tabs" role="tablist" aria-label={t("app.rightPanelAria")}>
              {rightPanelAvailable("tts") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "tts"}
                  className={`right-tab${effectiveRight === "tts" ? " is-active" : ""}`}
                  title={t("app.tabTts")}
                  data-testid="right-tab-tts"
                  onClick={() => app.workspace.setRightPanel("tts")}
                >
                  <Icon name="volume" size={15} />
                </button>
              )}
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
              {rightPanelAvailable("recent") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "recent"}
                  className={`right-tab${effectiveRight === "recent" ? " is-active" : ""}`}
                  title={t("app.tabRecentFiles")}
                  data-testid="right-tab-recent"
                  onClick={() => app.workspace.setRightPanel("recent")}
                >
                  <Icon name="calendar" size={15} />
                </button>
              )}
              {rightPanelAvailable("tasks") && (
                <button
                  role="tab"
                  aria-selected={effectiveRight === "tasks"}
                  className={`right-tab${effectiveRight === "tasks" ? " is-active" : ""}`}
                  title={t("app.tabTasks")}
                  data-testid="right-tab-tasks"
                  onClick={() => app.workspace.setRightPanel("tasks")}
                >
                  <Icon name="check" size={15} />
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
              ) : effectiveRight === "ai" ? (
                <AiPanel />
              ) : effectiveRight === "tts" ? (
                <ReaderTtsPanel />
              ) : effectiveRight === "backlinks" ? (
                <BacklinksPanel />
              ) : effectiveRight === "syntax-guide" ? (
                <SyntaxGuidePanel />
              ) : effectiveRight === "calendar" ? (
                <DailyCalendarPanel />
              ) : effectiveRight === "recent" ? (
                <RecentFilesPanel />
              ) : effectiveRight === "tasks" ? (
                <TasksPanel />
              ) : (
                <div className="right-panel-disabled" data-testid="right-panel-disabled">
                  {t("app.rightPanelDisabled")}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* C5: visible sidebar collapse/expand toggles (commands stay unbound,
            matching Obsidian's default — users bind keys in Hotkeys settings).
            #475: hidden while focus mode overlays the sidebars away — clicking one
            would otherwise mutate the persisted workspace state mid-focus. */}
        {!sidebarsHidden && (
          <>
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
          </>
        )}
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
        {/* Issue #404: throttled search-index backfill progress + cancel */}
        <IndexProgressStatus />
        {vaultHealthHint !== null && (
          <button
            type="button"
            className="status-item status-vault"
            data-testid="status-vault-health-hint"
            title={t("cmd.vaultHealthDigest")}
            onClick={() => app.commands.execute("tools:vault-health-digest")}
          >
            {vaultHealthHint}
          </button>
        )}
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
      {ws.modal === "quick-capture" && <QuickCaptureModal />}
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

      {/* #400: batch HTML site export options dialog (event-driven one-shot) */}
      {app.workspace.exportSiteRequest && <ExportSiteDialog />}
    </div>
  );
}

/* ---------------- pieces ---------------- */

/** Drag handle on the inner edge of a sidebar. */
function SidebarResizer({ side }: { side: "left" | "right" }) {
  const app = useApp();
  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = side === "left" ? app.workspace.state.get().leftWidth : app.workspace.state.get().rightWidth;
    const onMove = (ev: MouseEvent) => {
      if (ev.buttons === 0) {
        // mouseup happened outside the window — treat as drag end
        cleanup();
        return;
      }
      const dx = ev.clientX - startX;
      app.workspace.setSidebarWidth(side, side === "left" ? startW + dx : startW - dx);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
  };
  return (
    <div
      className={`sidebar-resizer sidebar-resizer-${side}`}
      data-testid={`resizer-${side}`}
      onMouseDown={onMouseDown}
    />
  );
}

/**
 * Hosts plugin-owned DOM elements (compat ribbon icons / status bar items).
 * `display: contents` makes each el a direct flex item of the surrounding
 * ribbon/status-bar container, so they pick up the native layout. The els
 * carry their own event handlers — we only append/remove them.
 */
function PluginElementHost({
  items,
  elClassName,
  testid,
}: {
  items: ReadonlyArray<{ id: string; el: HTMLElement }>;
  elClassName: string;
  testid: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    for (const { el } of items) {
      el.classList.add(elClassName);
      host.appendChild(el);
    }
    return () => {
      for (const { el } of items) {
        if (el.parentNode === host) host.removeChild(el);
      }
    };
  }, [items, elClassName]);
  return <div ref={hostRef} style={{ display: "contents" }} data-testid={testid} />;
}

/**
 * Hosts a plugin-owned sidebar panel body (compat registerView custom views).
 * Same append/remove pattern as PluginElementHost; keyed by panel id so a
 * panel switch unmounts the old element before the new one is appended.
 */
function SidebarPanelHost({ panel }: { panel: SidebarPanelContribution }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.appendChild(panel.el);
    return () => {
      if (panel.el.parentNode === host) host.removeChild(panel.el);
    };
  }, [panel]);
  return (
    <div ref={hostRef} className="sidebar-panel-host" data-testid={`sidebar-panel-${panel.id}`} />
  );
}

/**
 * C5: dedicated collapse/expand affordance for a sidebar. Always rendered (an
 * overlay anchored to `.app-body`); `offset` is the live pixel distance of the
 * sidebar↔main border from the matching edge, so it tracks resize + collapse.
 * Chevron points inward to collapse when open, outward to expand when closed.
 */
function SidebarToggle(props: {
  side: "left" | "right";
  open: boolean;
  offset: number;
  label: string;
  onToggle: () => void;
}) {
  const inward = props.side === "left" ? "chevron-left" : "chevron-right";
  const outward = props.side === "left" ? "chevron-right" : "chevron-left";
  return (
    <button
      className={`sidebar-toggle sidebar-toggle-${props.side}`}
      style={props.side === "left" ? { left: props.offset } : { right: props.offset }}
      aria-label={props.label}
      title={props.label}
      data-testid={`sidebar-toggle-${props.side}`}
      onClick={props.onToggle}
    >
      <Icon name={props.open ? inward : outward} size={14} />
    </button>
  );
}

/** Recursive renderer for the workspace pane tree. */
function PaneTree({ node }: { node: PaneNode }) {
  if (node.kind === "leaf") return <PaneLeafView leaf={node} />;
  return <PaneSplitView split={node} />;
}

function PaneSplitView({ split }: { split: PaneSplit }) {
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={containerRef}
      className={`pane-split pane-split-${split.direction}`}
      data-testid={`pane-split-${split.id}`}
    >
      {split.children.map((child, i) => (
        <Fragment key={child.id}>
          {i > 0 && <PaneResizer split={split} index={i - 1} containerRef={containerRef} />}
          <div
            className="pane-split-child"
            data-flip-id={`pane:${child.id}`}
            style={{ flexGrow: split.sizes[i] ?? 1, flexBasis: 0 }}
          >
            <PaneTree node={child} />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/** Drag handle between two adjacent children of a split. `index` is the gap index (0..n-2). */
function PaneResizer({
  split,
  index,
  containerRef,
}: {
  split: PaneSplit;
  index: number;
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const app = useApp();
  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const total = split.direction === "row" ? rect.width : rect.height;
    if (total <= 0) return;
    const start = split.direction === "row" ? e.clientX : e.clientY;
    const startSizes = [...split.sizes];
    const sizeAt = (i: number) => startSizes[i] ?? 1;
    const onMove = (ev: MouseEvent) => {
      if (ev.buttons === 0) {
        // mouseup happened outside the window — treat as drag end
        cleanup();
        return;
      }
      const cur = split.direction === "row" ? ev.clientX : ev.clientY;
      const raw = (cur - start) / total;
      // clamp so both adjacent children stay >= MIN_PANE_FRACTION and their sum is
      // unchanged — untouched siblings are never squeezed
      const min = MIN_PANE_FRACTION - sizeAt(index);
      const max = sizeAt(index + 1) - MIN_PANE_FRACTION;
      const delta = Math.min(Math.max(raw, min), max);
      const sizes = [...startSizes];
      sizes[index] = sizeAt(index) + delta;
      sizes[index + 1] = sizeAt(index + 1) - delta;
      app.workspace.setSplitSizes(split.id, sizes);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
      document.body.style.cursor = "";
      delete document.body.dataset.motionDragging;
    };
    document.body.dataset.motionDragging = "true";
    document.body.style.cursor = split.direction === "row" ? "col-resize" : "row-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
  };
  return (
    <div
      className={`pane-resizer pane-resizer-${split.direction}`}
      data-testid={`pane-resizer-${split.id}-${index}`}
      onMouseDown={onMouseDown}
    />
  );
}

/**
 * #267 / #268: editable text formats with a structured preview (csv / tsv /
 * ass / ssa / srt / vtt) open in the editor by default (R105 denylist). In
 * reading mode we render their registered FORMAT_PREVIEWERS entry with an
 * explicit "Source / Preview" toggle so source editing stays intact with zero
 * regression, while `heavyLoadMode === "onDemand"` still gates the load.
 */
function StructuredTextPreviewView({ tab }: { tab: TabState }) {
  const app = useApp();
  const t = useI18n();
  const loadMode = useStore(heavyLoadMode);
  const [armed, setArmed] = useState(loadMode !== "onDemand");

  useEffect(() => {
    setArmed(loadMode !== "onDemand");
  }, [loadMode, tab.filePath]);

  const entry = tab.filePath ? formatPreviewer(tab.filePath) : null;
  if (entry === null || tab.filePath === null) return null;
  const Preview = entry.Component;

  return (
    <div
      className="structured-text-preview"
      data-testid="structured-text-preview"
      data-format={entry.label}
    >
      <div className="structured-text-preview-header">
        <span className="structured-text-preview-title">{tab.title}</span>
        <span className="structured-text-preview-label">{entry.label}</span>
        <button
          type="button"
          className="editor-mode-btn structured-text-source-btn"
          data-testid="structured-source-toggle"
          title={t("attachment.previewSource")}
          onClick={() => app.workspace.setTabMode(tab.id, "source")}
        >
          {t("attachment.previewSource")}
        </button>
      </div>
      <div className="structured-text-preview-body">
        {armed ? (
          <Preview path={tab.filePath} />
        ) : (
          <div className="attachment-placeholder" data-testid="attachment-pdf-gated">
            <span className="attachment-meta">{t("attachment.heavyOnDemand")}</span>
            <button
              type="button"
              className="attachment-pdf-load"
              data-testid="attachment-pdf-load"
              onClick={() => setArmed(true)}
            >
              {t("attachment.pdfLoad")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function PaneLeafView({ leaf }: { leaf: PaneLeaf }) {
  const app = useApp();
  const ws = useStore(app.workspace.state);
  useStore(app.plugins.revision); // mirror graph plugin enable/disable for the gate below
  const { draggingTabId, setDraggingTabId } = useContext(TabDragContext);
  const [dropZone, setDropZone] = useState<DropZone | null>(null);
  const isActive = ws.activePaneId === leaf.id;
  const activeTab = leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? null;
  const stacked = leaf.stacked === true && leaf.tabs.length > 0;
  // Issue #70: when the graph plugin is disabled, persisted/already-open graph
  // tabs render a placeholder instead of the real view, which unmounts it and
  // stops its rAF loop, simulation and GPU layout worker.
  const graphAvailable = isGraphEnabled(app.plugins);
  const docAuditAvailable = isToolEnabled(app.plugins, DOC_AUDIT_PLUGIN_ID);
  const bilingualAlignAvailable = isToolEnabled(app.plugins, BILINGUAL_ALIGN_PLUGIN_ID);
  const refCheckAvailable = isToolEnabled(app.plugins, REF_CHECK_PLUGIN_ID);
  const attachmentAvailable = isAttachmentEnabled(app.plugins);
  // Issue #70: the editor plugin owns the built-in CodeMirror pane. When it is
  // disabled, markdown tabs render a placeholder instead of the real editor,
  // which unmounts it and tears down its CM instance, decorations and listeners.
  const editorAvailable = isEditorEnabled(app.plugins);

  // R254: render one tab's content via the viewType dispatch. `autoFocus` gates
  // EditorPane's mount focus() so a stacked group (all tabs mounted at once)
  // doesn't fight over focus — only the leaf's active tab grabs it.
  const renderTab = (tab: TabState, autoFocus: boolean) =>
    tab.viewType === "graph" || tab.viewType === "graphgpu" ? (
      graphAvailable ? (
        tab.viewType === "graph" ? <GraphView /> : <GpuGraphView />
      ) : (
        <GraphDisabledPlaceholder />
      )
    ) : tab.viewType === "backlinks" ? (
      <div className="main-backlinks-view markdown-reading-view"><BacklinksPanel /></div>
    ) : tab.viewType === "outgoinglinks" ? (
      <div className="main-outgoinglinks-view markdown-reading-view"><OutgoingLinksPanel /></div>
    ) : tab.viewType === "outline" ? (
      <div className="main-outline-view markdown-reading-view"><OutlinePanel /></div>
    ) : tab.viewType === "docaudit" ? (
      docAuditAvailable ? (
        <DocAuditView />
      ) : (
        <DocToolDisabledPlaceholder
          icon="file-text"
          titleKey="doctools.docAuditDisabledTitle"
          testId="doc-audit-disabled-placeholder"
        />
      )
    ) : tab.viewType === "bilingualalign" ? (
      bilingualAlignAvailable ? (
        <BilingualAlignView />
      ) : (
        <DocToolDisabledPlaceholder
          icon="list-tree"
          titleKey="doctools.bilingualAlignDisabledTitle"
          testId="bilingual-align-disabled-placeholder"
        />
      )
    ) : tab.viewType === "refcheck" ? (
      refCheckAvailable ? (
        <RefCheckView />
      ) : (
        <DocToolDisabledPlaceholder
          icon="list"
          titleKey="doctools.refCheckDisabledTitle"
          testId="ref-check-disabled-placeholder"
        />
      )
    ) : tab.viewType === "vaulthealth" ? (
      <VaultHealthView />
    ) : tab.viewType === "attachment" ? (
      attachmentAvailable ? (
        <AttachmentView key={tab.id} tab={tab} />
      ) : (
        <AttachmentDisabledPlaceholder />
      )
    ) : tab.viewType === "markdown" && tab.mode === "preview" && tab.filePath !== null &&
      isEditableTextPath(tab.filePath) && formatPreviewer(tab.filePath) !== null ? (
      attachmentAvailable ? (
        <StructuredTextPreviewView key={tab.id} tab={tab} />
      ) : (
        <AttachmentDisabledPlaceholder />
      )
    ) : editorAvailable ? (
      // Issue #404: oversized text notes ask (read-only preview / edit anyway)
      // before the full editor mounts; attachments never reach this branch.
      <LargeNoteGuard key={tab.id} tab={tab}>
        <EditorPane key={tab.id} tab={tab} autoFocus={autoFocus} />
      </LargeNoteGuard>
    ) : (
      <EditorDisabledPlaceholder />
    );

  return (
    <section
      className={`pane${isActive ? " is-active" : ""}`}
      data-testid={`pane-${leaf.id}`}
      data-active={isActive || undefined}
      onMouseDownCapture={() => {
        if (!isActive) app.workspace.setActivePane(leaf.id);
      }}
    >
      <TabBar leaf={leaf} />
      <div className={`main-content${stacked ? " is-stacked" : ""}`}>
        {stacked ? (
          // R254 Stacked tabs: render EVERY tab as a horizontal-cascade column,
          // all mounted (autosave stays per-file). Clicking a column activates it
          // (setActiveTab re-keys leaf.activeTabId; EditorPane focuses on activation).
          leaf.tabs.map((tab) => (
            <div
              key={tab.id}
              className={`stacked-column${tab.id === leaf.activeTabId ? " is-active" : ""}`}
              data-testid={`stacked-column-${tab.id}`}
              onMouseDownCapture={() => {
                if (tab.id !== leaf.activeTabId) app.workspace.setActiveTab(tab.id);
              }}
            >
              <button
                type="button"
                className="stacked-column-header"
                data-testid={`stacked-column-header-${tab.id}`}
                title={tab.title}
                // don't let the button grab focus on mousedown — the column's
                // onMouseDownCapture already activates the tab, and EditorPane's
                // activation effect then focuses the editor; without this the button
                // would steal that focus back on mouseup (R255 review).
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => app.workspace.setActiveTab(tab.id)}
              >
                <span className="stacked-column-title">{tab.title}</span>
              </button>
              <div className="stacked-column-body">{renderTab(tab, tab.id === leaf.activeTabId)}</div>
            </div>
          ))
        ) : activeTab ? (
          renderTab(activeTab, true)
        ) : (
          <EmptyState />
        )}
        {/* five-zone drop overlay, mounted only while a tab drag is in flight so it
            sits above the editor and owns the dragover/drop events */}
        {draggingTabId !== null && (
          <div
            className="pane-drop-overlay"
            data-testid="pane-drop-overlay"
            onDragOver={(e) => {
              if (!isTabDrag(e)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              const zone = zoneFromEvent(e);
              setDropZone((prev) => (prev === zone ? prev : zone));
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDropZone(null);
            }}
            onDrop={(e) => {
              if (!isTabDrag(e)) return;
              e.preventDefault();
              e.stopPropagation();
              const tabId = e.dataTransfer.getData(TAB_MIME);
              const zone = zoneFromEvent(e);
              setDropZone(null);
              setDraggingTabId(null);
              if (!tabId) return;
              if (zone === "center") {
                // dropping a tab onto its own pane's center is a no-op (would
                // otherwise silently reorder it to the end)
                if (findTabLeaf(ws.root, tabId)?.id === leaf.id) return;
                app.workspace.moveTab(tabId, leaf.id);
              } else {
                app.workspace.moveTabToEdge(tabId, leaf.id, zone);
              }
            }}
          >
            {dropZone && <div className={`pane-drop-zone pane-drop-zone-${dropZone}`} />}
          </div>
        )}
      </div>
    </section>
  );
}

export function TabBar({ leaf }: { leaf: PaneLeaf }) {
  const app = useApp();
  const t = useI18n();
  const tabBarVisible = useStore(showTabTitleBar); // R100: hide each pane's tab strip when off
  const inFocus = useStore(focusMode); // #475: focus writing mode overlays the tab strip off
  const { setDraggingTabId } = useContext(TabDragContext);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  // R81: tab right-click context menu (TagsPanel inline pattern). R256: `kind`
  // discriminates the tab right-click menu ("tab") from the view-header "…"
  // more-options menu ("viewopts"), which share the dismiss/runMenu machinery.
  const [menu, setMenu] = useState<{ x: number; y: number; tabId: string; kind: "tab" | "viewopts" } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /* #454: clamp menu top against its measured height (view-options can exceed 550px),
     not a fixed pixel guess, so bottom items stay reachable in short windows. */
  const [menuTop, setMenuTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!menu) return;
    const clamp = () => {
      const height = menuRef.current?.offsetHeight ?? 0;
      setMenuTop(Math.max(0, Math.min(menu.y, window.innerHeight - height - 8)));
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);
  const menuTab = menu ? leaf.tabs.find((tb) => tb.id === menu.tabId) ?? null : null;
  const runMenu = (fn: () => void) => {
    fn();
    setMenu(null);
  };
  // R256: render a view-options menu item that delegates to an existing vetted
  // command (mirrors R252 editorMenu's addFileActionItems, but as React JSX — the
  // shell can't import compat). Hidden when the command is missing or its
  // available() gate is false (desktop-only reveal/open hide in the browser).
  const cmdMenuItem = (id: string, testid: string, danger = false) => {
    const cmd = app.commands.list().find((c) => c.id === id);
    if (!cmd || cmd.available?.() === false) return null;
    return (
      <button
        key={id}
        role="menuitem"
        data-testid={testid}
        className={danger ? "is-danger" : undefined}
        onClick={() => runMenu(() => void app.commands.execute(id))}
      >
        {getCommandName(cmd)}
      </button>
    );
  };

  /** Insert index from the pointer x relative to each tab's midpoint. */
  const indexFromEvent = (e: React.DragEvent<HTMLElement>): number => {
    const tabEls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(":scope > .tab"));
    for (let i = 0; i < tabEls.length; i++) {
      const r = tabEls[i]!.getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) return i;
    }
    return tabEls.length;
  };

  // R100: tabs stay reachable via Ctrl+Tab / the command palette when hidden
  // #475: focus writing mode overlays every tab strip off (preference untouched)
  if (!tabBarVisible || inFocus) return null;

  return (
    <div
      className="tab-bar"
      role="tablist"
      data-testid={`tab-bar-${leaf.id}`}
      onDragOver={(e) => {
        if (!isTabDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const idx = indexFromEvent(e);
        setDropIndex((prev) => (prev === idx ? prev : idx));
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDropIndex(null);
      }}
      onDrop={(e) => {
        if (!isTabDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const tabId = e.dataTransfer.getData(TAB_MIME);
        const idx = indexFromEvent(e);
        setDropIndex(null);
        setDraggingTabId(null);
        if (tabId) app.workspace.moveTab(tabId, leaf.id, idx);
      }}
    >
      <div className="tab-nav">
        <button
          className="tab-nav-btn"
          aria-label={t("app.navigateBack")}
          disabled={!leaf.activeTabId || !app.workspace.canTabNavigateBack(leaf.activeTabId)}
          onClick={() => app.workspace.navigateBack()}
        >
          <Icon name="arrow-left" size={16} />
        </button>
        <button
          className="tab-nav-btn"
          aria-label={t("app.navigateForward")}
          disabled={!leaf.activeTabId || !app.workspace.canTabNavigateForward(leaf.activeTabId)}
          onClick={() => app.workspace.navigateForward()}
        >
          <Icon name="arrow-right" size={16} />
        </button>
      </div>
      {leaf.tabs.map((tab, i) => {
        /* the graph tab's stored title is persisted in workspace state —
           ignore it at render time so the label follows the UI locale;
           file tabs keep the basename verbatim */
        const title =
          tab.viewType === "graph" ? t("app.graphTab")
          : tab.viewType === "graphgpu" ? t("app.gpuGraphTab")
          : tab.viewType === "backlinks" ? t("app.backlinksTab")
          : tab.viewType === "outgoinglinks" ? t("app.outgoingLinksTab")
          : tab.viewType === "outline" ? t("app.outlineTab")
          : tab.viewType === "docaudit" ? t("app.docAuditTab")
          : tab.viewType === "bilingualalign" ? t("app.bilingualAlignTab")
          : tab.viewType === "refcheck" ? t("app.refcheckTab")
          : tab.viewType === "vaulthealth" ? t("app.vaultHealthTab")
          : tab.title;
        return (
        <div
          key={tab.id}
          role="tab"
          data-flip-id={`tab:${tab.id}`}
          aria-selected={tab.id === leaf.activeTabId}
          className={`tab${tab.id === leaf.activeTabId ? " is-active" : ""}${
            tab.pinned ? " is-pinned" : ""
          }${dropIndex === i ? " tab-drop-before" : ""}${
            dropIndex === leaf.tabs.length && i === leaf.tabs.length - 1 ? " tab-drop-after" : ""
          }`}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(TAB_MIME, tab.id);
            e.dataTransfer.effectAllowed = "move";
            // defer so the DOM is not mutated inside dragstart (Chromium cancels the drag)
            window.setTimeout(() => setDraggingTabId(tab.id), 0);
          }}
          onDragEnd={() => setDraggingTabId(null)}
          onClick={() => app.workspace.setActiveTab(tab.id)}
          onDoubleClick={() => app.workspace.toggleTabPin(tab.id)}
          onAuxClick={(e) => e.button === 1 && app.workspace.closeTab(tab.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, tabId: tab.id, kind: "tab" });
          }}
          title={tab.filePath ?? title}
        >
          {tab.viewType === "graph" && <Icon name="graph" size={14} />}
          {tab.viewType === "graphgpu" && <Icon name="graph" size={14} />}
          {tab.viewType === "backlinks" && <Icon name="link" size={14} />}
          {tab.viewType === "outgoinglinks" && <Icon name="external-link" size={14} />}
          {tab.viewType === "outline" && <Icon name="list" size={14} />}
          {tab.viewType === "docaudit" && <Icon name="file-text" size={14} />}
          {tab.viewType === "bilingualalign" && <Icon name="list-tree" size={14} />}
          {tab.viewType === "refcheck" && <Icon name="list" size={14} />}
          {tab.viewType === "vaulthealth" && <Icon name="list" size={14} />}
          {tab.viewType === "attachment" && <Icon name="file-text" size={14} />}
          {tab.pinned && (
            <span className="tab-pin" aria-label={t("app.pinnedTab")} title={t("app.pinnedTab")}>
              <Icon name="pin" size={12} />
            </span>
          )}
          <span className="tab-title">{title}</span>
          <button
            className="tab-close"
            aria-label={t("app.closeTab", { title })}
            onClick={(e) => {
              e.stopPropagation();
              app.workspace.closeTab(tab.id);
            }}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
        );
      })}
      <button
        className="tab-new"
        title={t("app.newNoteTitle")}
        aria-label={t("app.newNote")}
        onClick={() => app.commands.execute("app:new-note")}
      >
        <Icon name="plus" size={16} />
      </button>
      {/* R256: view-header "…" more-options menu (Obsidian native·tab/view 顶部「更多选项」)
          — opens an aggregate menu of view-mode + file actions + tab/pane ops for the
          active tab. The "…" button activates its own pane via the pane's mousedown
          capture, so the wired commands target this leaf's active file. */}
      <button
        className="tab-more-options"
        data-testid={`view-header-more-${leaf.id}`}
        title={t("app.moreOptions")}
        aria-label={t("app.moreOptions")}
        disabled={!leaf.activeTabId}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          if (leaf.activeTabId) setMenu({ x: r.left, y: r.bottom, tabId: leaf.activeTabId, kind: "viewopts" });
        }}
      >
        <Icon name="more-vertical" size={16} />
      </button>
      {menu && menuTab && menu.kind === "tab" && (
        <div
          ref={menuRef}
          className="tab-context-menu"
          data-testid="tab-context-menu"
          role="menu"
          style={{
            left: Math.max(0, Math.min(menu.x, window.innerWidth - 200)),
            top: menuTop ?? Math.max(0, menu.y),
          }}
        >
          <button role="menuitem" data-testid="tabctx-close" onClick={() => runMenu(() => app.workspace.closeTab(menu.tabId))}>
            {t("app.tabClose")}
          </button>
          <button role="menuitem" data-testid="tabctx-close-others" onClick={() => runMenu(() => app.workspace.closeOtherTabs(menu.tabId))}>
            {t("app.tabCloseOthers")}
          </button>
          <button role="menuitem" data-testid="tabctx-close-right" onClick={() => runMenu(() => app.workspace.closeTabsToRight(menu.tabId))}>
            {t("app.tabCloseRight")}
          </button>
          <button role="menuitem" data-testid="tabctx-close-all" onClick={() => runMenu(() => app.workspace.closeAllTabs(menu.tabId))}>
            {t("app.tabCloseAll")}
          </button>
          <div className="tab-context-sep" />
          <button role="menuitem" data-testid="tabctx-pin" onClick={() => runMenu(() => app.workspace.toggleTabPin(menu.tabId))}>
            {t(menuTab.pinned ? "app.tabUnpin" : "app.tabPin")}
          </button>
          <button
            role="menuitem"
            data-testid="tabctx-split-right"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("row"); })}
          >
            {t("app.tabSplitRight")}
          </button>
          <button
            role="menuitem"
            data-testid="tabctx-split-down"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("column"); })}
          >
            {t("app.tabSplitDown")}
          </button>
          <div className="tab-context-sep" />
          {/* R254: Stack/Unstack the whole tab group (Obsidian "Stack tabs") */}
          <button role="menuitem" data-testid="tabctx-toggle-stacked" onClick={() => runMenu(() => app.workspace.toggleStacked(leaf.id))}>
            {t(leaf.stacked ? "app.tabUnstack" : "app.tabStack")}
          </button>
        </div>
      )}
      {menu && menuTab && menu.kind === "viewopts" && (
        <div
          ref={menuRef}
          className="tab-context-menu"
          data-testid="view-options-menu"
          role="menu"
          style={{
            left: Math.max(0, Math.min(menu.x, window.innerWidth - 220)),
            top: menuTop ?? Math.max(0, menu.y),
          }}
        >
          {/* view mode (markdown only) */}
          {menuTab.viewType === "markdown" && cmdMenuItem("app:toggle-mode", "viewopt-toggle-mode")}
          {menuTab.viewType === "markdown" && <div className="tab-context-sep" />}
          {/* file actions (file-bearing tabs; markdown-only ones gated separately) */}
          {menuTab.filePath !== null && cmdMenuItem("bookmarks:bookmark-file", "viewopt-bookmark")}
          {menuTab.viewType === "markdown" && cmdMenuItem("editor:add-property", "viewopt-add-property")}
          {menuTab.viewType === "markdown" && cmdMenuItem("app:export-pdf", "viewopt-export-pdf")}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:copy-path", "viewopt-copy-path")}
          {menuTab.filePath !== null && cmdMenuItem("workspace:copy-url", "viewopt-copy-url")}
          {/* R256 review: in-app "Reveal file in navigation" — cross-platform, so the only
              reveal option in the browser (both desktop reveals below hide via available()) */}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:reveal-active-file", "viewopt-reveal-nav")}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:reveal-in-system", "viewopt-reveal")}
          {menuTab.filePath !== null && cmdMenuItem("file-explorer:open-in-default-app", "viewopt-open-default")}
          {menuTab.filePath !== null && cmdMenuItem("workspace:edit-file-title", "viewopt-rename")}
          {menuTab.filePath !== null && cmdMenuItem("app:delete-file", "viewopt-delete", true)}
          {(menuTab.viewType === "markdown" || menuTab.filePath !== null) && <div className="tab-context-sep" />}
          {/* tab / pane ops (always available) */}
          <button role="menuitem" data-testid="viewopt-pin" onClick={() => runMenu(() => app.workspace.toggleTabPin(menu.tabId))}>
            {t(menuTab.pinned ? "app.tabUnpin" : "app.tabPin")}
          </button>
          <button
            role="menuitem"
            data-testid="viewopt-split-right"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("row"); })}
          >
            {t("app.tabSplitRight")}
          </button>
          <button
            role="menuitem"
            data-testid="viewopt-split-down"
            disabled={isFilelessSingletonView(menuTab.viewType)}
            onClick={() => runMenu(() => { app.workspace.setActiveTab(menu.tabId); app.workspace.splitActivePane("column"); })}
          >
            {t("app.tabSplitDown")}
          </button>
          <button role="menuitem" data-testid="viewopt-close" onClick={() => runMenu(() => app.workspace.closeTab(menu.tabId))}>
            {t("app.tabClose")}
          </button>
          <button role="menuitem" data-testid="viewopt-close-others" onClick={() => runMenu(() => app.workspace.closeOtherTabs(menu.tabId))}>
            {t("app.tabCloseOthers")}
          </button>
        </div>
      )}
    </div>
  );
}

function EmptyState() {
  const app = useApp();
  const t = useI18n();
  useStore(app.plugins.revision);
  const graphAvailable = isGraphEnabled(app.plugins);
  return (
    <div className="empty-state" data-testid="empty-state">
      <div className="empty-state-card">
        <h2>{t("app.emptyTitle")}</h2>
        <div className="empty-actions">
          <button onClick={() => app.commands.execute("app:new-note")}>{t("app.emptyNewNote")}</button>
          <button onClick={() => app.workspace.openModal("switcher")}>{t("app.emptySwitcher")}</button>
          {graphAvailable && (
            <>
              <button onClick={() => app.workspace.openGraph()}>{t("app.emptyGraph")}</button>
              <button onClick={() => app.workspace.openGpuGraph()}>{t("app.emptyGpuGraph")}</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function VaultPicker() {
  const app = useApp();
  const t = useI18n();
  return (
    <div className="vault-picker" data-testid="vault-picker">
      <div className="vault-picker-card">
        {/* ADKM: identity strings from the single placeholder source */}
        <h1>{PRODUCT.logo} {PRODUCT.name}</h1>
        <p>{PRODUCT.tagline}</p>
        <button className="btn-accent" onClick={() => void openVaultFlow(app)}>
          {t("app.openVaultButton")}
        </button>
      </div>
    </div>
  );
}

/**
 * R203 (G C1): the vault switcher modal — lists recently-opened vaults; click to reopen one,
 * or open another folder. Local `useState` reflects the recents list (it has no reactive store);
 * removing a row, or a failed switch (a recent path that no longer exists), prunes it from the list.
 * Mirrors the shared modal shell (overlay-click close); Escape→closeModal is global.
 */
function VaultSwitcherModal() {
  const app = useApp();
  const t = useI18n();
  const [vaults, setVaults] = useState<string[]>(() => loadRecentVaults());
  const close = () => app.workspace.closeModal();
  const onOverlayMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) close();
  };
  const open = (path: string) => {
    close();
    void switchToVault(app, path).catch((err) => {
      console.error("[vault] switch failed; forgetting", path, err);
      removeRecentVault(path);
    });
  };
  const forget = (path: string) => {
    removeRecentVault(path);
    setVaults(loadRecentVaults());
  };
  return (
    <div className="modal-overlay" onMouseDown={onOverlayMouseDown} data-testid="vaultswitcher-modal-overlay">
      <div className="modal-panel" role="dialog" aria-label={t("vaultSwitcher.title")} data-testid="vaultswitcher-modal">
        <div className="vaultswitcher-header">{t("vaultSwitcher.title")}</div>
        {vaults.length === 0 ? (
          <p className="vaultswitcher-empty" data-testid="vaultswitcher-empty">
            {t("vaultSwitcher.empty")}
          </p>
        ) : (
          <ul className="vaultswitcher-list">
            {vaults.map((path) => (
              <li key={path} className="vaultswitcher-item" data-testid="vaultswitcher-item">
                <button className="vaultswitcher-open" onClick={() => open(path)} title={path}>
                  <span className="vaultswitcher-name">{basename(path)}</span>
                  <span className="vaultswitcher-path">{path}</span>
                </button>
                <button
                  className="vaultswitcher-remove"
                  data-testid="vaultswitcher-remove"
                  aria-label={t("vaultSwitcher.remove")}
                  onClick={() => forget(path)}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
        <button className="btn-accent vaultswitcher-open-other" data-testid="vaultswitcher-open-other" onClick={() => { close(); void openVaultFlow(app); }}>
          {t("vaultSwitcher.openOther")}
        </button>
      </div>
    </div>
  );
}

async function openVaultFlow(app: ReturnType<typeof useApp>) {
  // #39: the native dialog result is recorded by Rust as the only trusted
  // vault root; the renderer can no longer choose an arbitrary IPC root.
  const picked = await app.vault.adapter.openVaultDialog();
  if (!picked) return;
  await switchToVault(app, picked);
}

/**
 * R203: switch the active vault to an already-known absolute path (no folder dialog) — the body of
 * openVaultFlow, reused by the vault switcher to reopen a recent vault. The exact sequence is
 * load-bearing for data safety; do NOT reorder or drop a step.
 */
async function switchToVault(app: ReturnType<typeof useApp>, picked: string) {
  // Flush pending edits into the OLD vault BEFORE re-pointing the adapter:
  // afterwards relative paths resolve into the new root, and a late save
  // would silently overwrite the new vault's file with old-vault content.
  // (DocumentManager additionally invalidates all handles on vault:changed
  // reason "load" — see DocumentHandle.handleVaultLoad.)
  await app.workspace.flushAll();
  // relative paths from the OLD vault must never anchor the local graph in the
  // new one (same-named files would silently collide)
  app.workspace.lastActiveFile.set(null);
  let root = picked;
  if (app.vault.adapter.kind === "tauri") {
    root = await app.vault.adapter.openVaultRecent(picked);
  }
  app.vault.adapter.setVaultPath(root);
  try {
    localStorage.setItem(LAST_VAULT_KEY, root);
  } catch {
    /* ignore */
  }
  await app.vault.load();
  pushRecentVault(root); // only after a successful load (a bad path throws above)
  // tabs persisted from the previous vault point at files the new vault does
  // not have — close them before plugins reload against the new vault
  app.workspace.closeMissingFileTabs((p) => app.vault.fileExists(p));
  // #396: drop reading breakpoints for files that no longer exist in the new
  // vault (keys are path-based, shared across vaults like geode.fold.*).
  pruneCursorInfos(new Set(app.vault.getFiles().map((f) => f.path)));
  // A10 safe mode: skip both community sources at vault open; builtins still load.
  if (!pluginSafeMode.get()) {
    try {
      await app.plugins.loadExternal(app.vault);
    } catch (err) {
      console.error("[vault] external plugin load failed", err);
    }
    try {
      await loadObsidianPlugins(app, app.vault);
    } catch (err) {
      console.error("[vault] obsidian plugin load failed", err);
    }
  }
}

export { LAST_VAULT_KEY };
