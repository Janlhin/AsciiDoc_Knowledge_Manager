import type {
  LeftPanelKind,
  ModalKind,
  PaneLeaf,
  RightPanelKind,
  TabState,
  ThemeKind,
  ViewMode,
  WorkspaceState,
} from "../types";
import { EventBus } from "../events";
import { Store } from "../store";
import { isTauri } from "../vault";
import { LEGACY_WORKSPACE_KEY, workspaceStateKey } from "../workspaceKeys";
import { shouldPersistSession, shouldRestoreSession } from "../startup";
import { buildWorkspacePreset, isComparePresetLayout } from "../workspacePresets";
import { startupTemplate, startupTemplateMode } from "../workspaceStartup";
import {
  allTabs,
  defaultState,
  findActiveTab,
  findLeaf,
  flattenLeaves,
  hasAnyTab,
  mapAllLeaves,
  MAX_SIDEBAR_W,
  MIN_SIDEBAR_W,
  normalize,
  retargetFileTab,
} from "./layout";
import { isBenchSession, sanitizeState } from "./persistence";

/** R79: resolve a theme kind to the concrete value written to `dataset.theme`.
 *  "system" follows the OS color scheme; "dark"/"light" map to themselves.
 *  Pure — exported for the desktop probe truth-table. */
export function resolveTheme(kind: ThemeKind, systemPrefersDark: boolean): "dark" | "light" {
  if (kind === "system") return systemPrefersDark ? "dark" : "light";
  return kind;
}

/** Current OS color-scheme preference; true (dark) where matchMedia is absent. */
function systemPrefersDark(): boolean {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return true;
  }
}

/** T-059: mirror the theme kind where the pre-paint bootstrap in index.html can read
 *  it. The authoritative value lives in the workspace snapshot, but that is only
 *  reachable after the bundle runs — too late to avoid a wrong-coloured first frame. */
function mirrorThemeForBootstrap(kind: ThemeKind): void {
  try {
    localStorage.setItem("adkm.theme", kind);
  } catch {
    /* storage unavailable — the in-app theme still applies, only the pre-paint
       frame may be wrong (the pre-T-059 behaviour) */
  }
}

/** Match the NATIVE window chrome (title bar / border) to the in-app theme.
 *  Tauri-only: `data-theme` colours the webview alone, so without this the
 *  native title bar keeps following the OS and a light strip sits above a dark
 *  app. "system" → null lets the OS drive both, which is the same semantics as
 *  `resolveTheme`; concrete kinds force the frame to match the page. */
function syncNativeWindowTheme(kind: ThemeKind): void {
  if (!isTauri()) return;
  void import("@tauri-apps/api/window")
    .then(({ getCurrentWindow }) =>
      getCurrentWindow().setTheme(kind === "system" ? null : kind),
    )
    .catch(() => {
      /* Browser dev, or a platform where the window theme is unsupported. */
    });
}

/** R37: one entry in a tab's back/forward navigation history. */
export interface NavLocation {
  filePath: string;
  mode: ViewMode;
}
export interface NavHistory {
  back: NavLocation[];
  forward: NavLocation[];
}

/** A user-closed tab, captured for reopen (Mod+Shift+T). Session-only. */
export interface ClosedTab {
  viewType: TabState["viewType"];
  filePath: string | null;
  mode: ViewMode;
  /** the pane it was closed from — reopen prefers it if it still exists */
  paneId: string;
  /** R39: restore pin state on reopen (Obsidian restores a reopened tab's pin). */
  pinned?: boolean;
}

export class WorkspaceBase {
  readonly state = new Store<WorkspaceState>(defaultState());
  /** Most recent NON-NULL active file (survives switching to the graph tab / modals).
   *  Session-only — not persisted. Seeded from the active tab on load. */
  readonly lastActiveFile = new Store<string | null>(null);
  /** One-shot reveal request (R14): EditorPane consumes it (scroll + flash)
   *  then clears it back to null. Session-only — not persisted. Set AFTER
   *  openFile so the consuming pane already targets `path`. */
  readonly revealTarget = new Store<{ path: string; from: number; to: number } | null>(null);
  /** R180 (G4-b): one-shot "reveal file in the explorer tree" request — the
   *  "Reveal active file in navigation" command sets it; the Explorer consumes it
   *  (expand ancestors + select + scroll into view) then clears. Session-only. */
  readonly revealInExplorer = new Store<string | null>(null);
  /** R184 (G3 ui-only→done): one-shot "run a file op on the active file" request —
   *  the file-op commands (duplicate/rename/move/new-folder) set it; the Explorer
   *  consumes it by routing to its existing vetted handlers (makeCopy/startRename/
   *  setMovePath/newFolder) then clears. `path` is null for new-folder. Session-only. */
  readonly explorerFileAction = new Store<
    { action: "duplicate" | "rename" | "move" | "new-folder"; path: string | null } | null
  >(null);
  /** R41: one-shot search request — the Tags pane (or any caller) seeds a query
   *  and opens the search panel; SearchPanel consumes it then clears. Session-only. */
  readonly searchRequest = new Store<string | null>(null);
  /** R222: one-shot "toggle this tag within the current search term" request —
   *  the Tags pane sets it on a Cmd/Ctrl-click; SearchPanel toggles the `tag:…`
   *  token against its live query then clears. Mirrors Obsidian's modifier-click
   *  (accumulate filters) vs plain click (replace). Session-only. */
  readonly searchTagToggle = new Store<string | null>(null);
  /** R239: SearchPanel mirrors its live query here so the bookmarks:bookmark-search command
   *  (which lives in App.tsx with the bookmarks API + notice) can read it. Session-only;
   *  empty when no search has been typed. */
  readonly currentSearchQuery = new Store<string>("");
  /** Issue #474: 对照预设 sync-scroll gate — true while the applied layout IS the
   *  compare preset ("左右双栏 + 同步滚动"). Session-only (not persisted, not part of
   *  the opaque layout); re-evaluated on every `applyLayout` (workspace load /
   *  startup template) via `isComparePresetLayout`. EditorPane registers its scroll
   *  container with features/editor/scrollSync.ts while this is armed. */
  readonly syncScrollActive = new Store<boolean>(false);
  /** #400: one-shot "export these notes as an HTML site package" request — the
   *  Explorer folder menu and the SearchPanel "export results" action set it;
   *  the export feature's options dialog consumes it (confirm/cancel clears it).
   *  `title` names the index page and the suggested ZIP archive. Session-only. */
  readonly exportSiteRequest = new Store<{ title: string; paths: string[] } | null>(null);
  /** R240: one-shot "switch the graph to local mode" request — the graph:open-local command
   *  sets it (after openGraph); GraphView flips its prefs.mode to "local" then clears.
   *  Session-only. */
  readonly openLocalGraphRequest = new Store<boolean>(false);
  /** T-046: last document-audit report. Set by the tools:doc-audit command after
   *  scanning the vault; DocAuditView reads it. Session-only, recomputed on demand. */
  readonly docAuditReport = new Store<import("@core/audit/docAudit").AuditReport | null>(null);
  /** T-066: last bilingual-alignment report. Set by the tools:bilingual-align
   *  command after scanning the vault; BilingualAlignView reads it. Session-only,
   *  recomputed on demand. */
  readonly bilingualAlignReport = new Store<import("@core/audit/bilingualAlign").BilingualReport | null>(null);
  /** T-070: last three-state reference-check report. Set by the
   *  tools:reference-check command after scanning the vault; RefCheckView reads
   *  it. Session-only, recomputed on demand. */
  readonly referenceReport = new Store<import("../referenceReport").ReferenceReport | null>(null);
  private flushers = new Set<() => void | Promise<void>>();
  /** localStorage key holding THIS vault's layout (T-035). Starts on the
   *  pre-isolation key so the constructor-time restore still works, then
   *  adopts the per-vault key on the first `vault:changed`/load. */
  private storageKey: string = LEGACY_WORKSPACE_KEY;
  /** T-058: did THIS session boot into "fresh window" mode? A fresh boot must not
   *  write its empty shell over the snapshot it declined to restore (D-027). */
  private readonly bootedFresh = !shouldRestoreSession();
  /** Most-recent-LAST stack of user-closed tabs for Mod+Shift+T. Session-only —
   *  NOT persisted (avoids stale-path risk across restart). Only closeTab feeds
   *  it; reactive cleanups (delete/rename/missing) purge it. */
  protected recentlyClosed: ClosedTab[] = [];
  /** Per-tab back/forward navigation history (R37), keyed by TabState.id.
   *  Session-only (NOT persisted — same stale-path reasoning as recentlyClosed).
   *  Every mutation coincides with a workspace.state change, so canTabNavigate*
   *  read fresh under useStore(state) without a dedicated Store. */
  protected tabHistory = new Map<string, NavHistory>();

  constructor(protected events: EventBus) {
    this.restore();
    this.lastActiveFile.set(this.getActiveFile());
    // when a file is deleted/renamed, fix tabs that point at it
    events.on("file:deleted", ({ path }) => this.handleDeleted(path));
    events.on("file:renamed", ({ oldPath, newPath }) => this.handleRenamed(oldPath, newPath));
    // a vault switch (reason "load") invalidates every old-vault relative path —
    // drop the reopen stack so Mod+Shift+T can't resurrect a SAME-NAMED file in
    // the new vault (closeMissingFileTabs' exists() guard would let such a stale
    // entry survive). Mirrors openVaultFlow's lastActiveFile reset + Document
    // manager's handle invalidation on the same event. (R36 review fix.)
    events.on("vault:changed", ({ reason, path }) => {
      if (reason === "load") {
        this.recentlyClosed = [];
        this.tabHistory.clear();
        this.currentSearchQuery.set(""); // R239: don't carry a query across a vault switch
        this.adoptVaultStorage(path ?? null);
      }
    });
  }

  /* ---------- selectors ---------- */

  getActivePane(): PaneLeaf {
    const s = this.state.get();
    return findLeaf(s.root, s.activePaneId) ?? flattenLeaves(s.root)[0];
  }

  getActiveTab(): TabState | null {
    return findActiveTab(this.state.get());
  }

  getActiveFile(): string | null {
    const tab = this.getActiveTab();
    return tab?.viewType === "markdown" ? tab.filePath : null;
  }

  getPanes(): PaneLeaf[] {
    return flattenLeaves(this.state.get().root);
  }

  /** Close every markdown tab whose filePath no longer exists. One batched state
   *  update (normalize once), preserves graph tabs and the active-pane invariants.
   *  Returns the number of tabs closed. */
  closeMissingFileTabs(exists: (path: string) => boolean): number {
    // collect outside the updater so the count is updater-call-count independent
    const stale = new Set<string>();
    for (const t of allTabs(this.state.get().root)) {
      // R102: any file-backed tab (markdown OR attachment) whose file is gone is stale;
      // graph tabs have filePath === null so are never touched.
      if (t.filePath !== null && !exists(t.filePath)) {
        stale.add(t.id);
      }
    }
    if (stale.size === 0) return 0;
    this.update((s) => {
      let root = mapAllLeaves(s.root, (l) => {
        const tabs = l.tabs.filter((t) => !stale.has(t.id));
        if (tabs.length === l.tabs.length) return l;
        let activeTabId = l.activeTabId;
        if (activeTabId !== null && !tabs.some((t) => t.id === activeTabId)) {
          // closeTab's neighbor rule generalized to batch removal: activate the
          // survivor at the removed active tab's original slot (i.e. the next
          // surviving tab to its right), clamped to the last survivor
          const idx = Math.max(0, l.tabs.findIndex((t) => t.id === activeTabId));
          const survivorsBefore = l.tabs.slice(0, idx).filter((t) => !stale.has(t.id)).length;
          activeTabId = tabs[Math.min(survivorsBefore, tabs.length - 1)]?.id ?? null;
        }
        return { ...l, tabs, activeTabId };
      });
      // normalize once: empty leaves collapse; an all-empty tree falls back to a
      // single empty leaf (normalize never returns a leafless tree)
      root = normalize(root);
      const activePaneId = findLeaf(root, s.activePaneId)
        ? s.activePaneId
        : flattenLeaves(root)[0].id;
      return { ...s, root, activePaneId };
    });
    // a missing file must not linger as the local graph's anchor (same rule as
    // handleDeleted); emitActiveFile re-seeds it from the new active file
    const last = this.lastActiveFile.get();
    if (last !== null && !exists(last)) this.lastActiveFile.set(null);
    console.info(`[workspace] closed ${stale.size} tab(s) pointing at missing files`);
    // a missing file can't be reopened either — purge it from the reopen stack
    this.recentlyClosed = this.recentlyClosed.filter((c) => c.filePath === null || exists(c.filePath));
    this.purgeNavLocations((loc) => exists(loc.filePath));
    this.pruneTabHistory();
    this.emitActiveFile();
    return stale.size;
  }

  /** Remove every tab's history entries failing `keep` (delete/missing purge). */
  private purgeNavLocations(keep: (loc: NavLocation) => boolean) {
    for (const h of this.tabHistory.values()) {
      h.back = h.back.filter(keep);
      h.forward = h.forward.filter(keep);
    }
  }

  /** Drop history for tabs that no longer exist (after batch tab removal). */
  private pruneTabHistory() {
    const live = new Set(allTabs(this.state.get().root).map((t) => t.id));
    for (const id of this.tabHistory.keys()) {
      if (!live.has(id)) this.tabHistory.delete(id);
    }
  }

  /* ---------- panels / modals / theme ---------- */

  setLeftPanel(panel: LeftPanelKind) {
    this.update((s) => ({ ...s, leftPanel: panel, leftSidebarOpen: true }));
  }

  setRightPanel(panel: RightPanelKind) {
    this.update((s) => ({ ...s, rightPanel: panel, rightSidebarOpen: true }));
  }

  /** Resize a sidebar (clamped); used by the drag handles in the shell. */
  setSidebarWidth(side: "left" | "right", px: number) {
    const clamped = Math.max(MIN_SIDEBAR_W, Math.min(MAX_SIDEBAR_W, Math.round(px)));
    this.update((s) =>
      side === "left" ? { ...s, leftWidth: clamped } : { ...s, rightWidth: clamped },
    );
  }

  toggleLeftSidebar() {
    this.update((s) => ({ ...s, leftSidebarOpen: !s.leftSidebarOpen }));
  }

  toggleRightSidebar() {
    this.update((s) => ({ ...s, rightSidebarOpen: !s.rightSidebarOpen }));
  }

  openModal(modal: Exclude<ModalKind, null>) {
    this.update((s) => ({ ...s, modal }));
  }

  closeModal() {
    this.update((s) => ({ ...s, modal: null }));
  }

  /* ---------- named workspace layouts (R45) ---------- */

  /** A clean, alias-free JSON snapshot of the current layout (same shape that
   *  `persist()` serializes: `modal` forced null). Opaque to callers — fed back
   *  verbatim to `applyLayout`. Deep-copied so no Store internals are aliased. */
  captureLayout(): unknown {
    const snapshot = JSON.parse(
      JSON.stringify({ ...this.state.get(), modal: null }),
    ) as Record<string, unknown>;
    // appearance (theme/fontSize) is GLOBAL, not part of a workspace — never
    // store or restore it (R45 review; Obsidian workspaces save layout only).
    delete snapshot.theme;
    delete snapshot.fontSize;
    return snapshot;
  }

  /** Restore a previously captured layout. `raw` runs through the same
   *  `sanitizeState` used by `restore()`, so a malformed/foreign snapshot can
   *  never corrupt the workspace. Setting `state` drives EditorPane remounts
   *  (identical to `restore()`); then tabs pointing at now-missing files are
   *  pruned via `exists`, and the result is persisted — unless the caller passes
   *  `{ persist: false }` (issue #474: the startup-template apply must not
   *  overwrite the user's saved last layout). */
  applyLayout(
    raw: unknown,
    exists: (path: string) => boolean,
    options: { persist?: boolean } = {},
  ): void {
    const current = this.state.get();
    const next = sanitizeState(raw);
    // appearance stays global — a saved layout must never change theme/fontSize
    // (R45 review): keep the current values regardless of what the snapshot held.
    next.theme = current.theme;
    next.fontSize = current.fontSize;
    this.state.set(next);
    this.closeMissingFileTabs(exists);
    // a layout swap is a structural change like reconcile-with-vault: drop session
    // nav history for tabs not in the new tree, and re-seed lastActiveFile + the
    // derived panels (backlinks/outline) for the new active tab (R45 review).
    this.pruneTabHistory();
    this.emitActiveFile();
    // #474: arm/disarm the compare preset's sync-scroll runtime for this session —
    // a layout swap is the authoritative "which workspace am I in" signal.
    this.syncScrollActive.set(isComparePresetLayout(raw));
    if (options.persist !== false) this.persist();
  }

  /** Issue #474: apply the configured startup template on vault open. `hasSavedLayout`
   *  says whether this vault already has a persisted layout snapshot. "first" only
   *  seeds a vault that has none; "always" is the explicit opt-in that re-applies
   *  the template on every open — and persists NOTHING, so `applyLayout`'s own
   *  persist can never overwrite the user's saved last layout. */
  private applyStartupTemplate(hasSavedLayout: boolean): void {
    const template = startupTemplate.get();
    if (template === "") return;
    if (hasSavedLayout && startupTemplateMode.get() === "first") return;
    this.applyLayout(buildWorkspacePreset(template), () => true, { persist: !hasSavedLayout });
  }

  /* ---------- properties-in-document display preference (R22) ---------- */

  /** "visible" = structured panel, "hidden" = nothing, "source" = raw YAML.
   *  localStorage-persisted, NOT part of the persisted WorkspaceState tree. */
  readonly propertiesInDocument = new Store<"visible" | "hidden" | "source">(
    ((): "visible" | "hidden" | "source" => {
      try {
        const v = localStorage.getItem("geode.propertiesInDocument");
        return v === "hidden" || v === "source" ? v : "visible";
      } catch {
        return "visible";
      }
    })(),
  );

  setPropertiesInDocument(v: "visible" | "hidden" | "source") {
    this.propertiesInDocument.set(v);
    try {
      localStorage.setItem("geode.propertiesInDocument", v);
    } catch {
      /* storage unavailable — session-only */
    }
  }

  /** One-shot "add file property" request (R22) — same consume-once shape as
   *  revealTarget (R14). The command sets it; the matching tab's
   *  PropertiesPanel consumes it once it is mounted and connected (a
   *  synchronous window event would fire before the panel exists when the
   *  command flips source → live). Carries the file path so a request left
   *  hanging while the tab navigates elsewhere is DISCARDED instead of
   *  writing an empty frontmatter block into a file the user never touched
   *  (R22 review fix INT-2/SEC-03). */
  readonly addPropertyRequest = new Store<{ tabId: string; filePath: string; key?: string } | null>(null);

  /** R196: `key` pre-fills the property name (editor:add-alias / add-tag); undefined keeps
   *  the original add-property behaviour (empty add row, focus the name input). */
  requestAddProperty(tabId: string, filePath: string, key?: string) {
    this.addPropertyRequest.set({ tabId, filePath, key });
  }

  setTheme(theme: ThemeKind) {
    this.update((s) => ({ ...s, theme }));
    // R79: state.theme holds the kind (may be "system"); the event + dataset
    // always carry the RESOLVED concrete theme so consumers stay dark/light.
    const resolved = resolveTheme(theme, systemPrefersDark());
    document.documentElement.dataset.theme = resolved;
    mirrorThemeForBootstrap(theme);
    this.events.emit("theme:changed", { theme: resolved });
    syncNativeWindowTheme(theme);
  }

  toggleTheme() {
    const resolved = resolveTheme(this.state.get().theme, systemPrefersDark());
    this.setTheme(resolved === "dark" ? "light" : "dark");
  }

  /** R79: re-resolve "system" theme when the OS color scheme flips. Call once at
   *  boot. No-op where matchMedia is unavailable. */
  watchSystemTheme() {
    try {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", () => {
        if (this.state.get().theme !== "system") return;
        const resolved = resolveTheme("system", mq.matches);
        document.documentElement.dataset.theme = resolved;
        this.events.emit("theme:changed", { theme: resolved });
        syncNativeWindowTheme("system");
      });
    } catch {
      /* no matchMedia (non-browser context) */
    }
  }

  setFontSize(px: number) {
    const clamped = Math.max(11, Math.min(28, Math.round(px)));
    this.update((s) => ({ ...s, fontSize: clamped }));
    document.documentElement.style.setProperty("--editor-font-size", `${clamped}px`);
  }

  /* ---------- flushers ---------- */

  /** Register a flush callback (e.g. pending editor saves); returns a disposer. */
  registerFlusher(fn: () => void | Promise<void>): () => void {
    this.flushers.add(fn);
    return () => {
      this.flushers.delete(fn);
    };
  }

  /** Run every registered flusher and await them all. Never throws. */
  async flushAll(): Promise<void> {
    await Promise.all(
      [...this.flushers].map(async (fn) => {
        try {
          await fn();
        } catch (err) {
          console.error("[workspace] flusher threw", err);
        }
      }),
    );
  }

  /** apply theme/font side effects on startup */
  applyDocumentEffects() {
    const s = this.state.get();
    document.documentElement.dataset.theme = resolveTheme(s.theme, systemPrefersDark());
    mirrorThemeForBootstrap(s.theme);
    syncNativeWindowTheme(s.theme);
    document.documentElement.style.setProperty("--editor-font-size", `${s.fontSize}px`);
  }

  /* ---------- internals ---------- */

  protected resolveActiveLeaf(s: WorkspaceState): PaneLeaf {
    return findLeaf(s.root, s.activePaneId) ?? flattenLeaves(s.root)[0];
  }

  private handleDeleted(path: string) {
    this.update((s) => {
      let root = mapAllLeaves(s.root, (l) => {
        const tabs = l.tabs.filter(
          // R102: close any file-backed tab (markdown OR attachment) under the deleted
          // path; graph tabs have filePath === null so are never matched.
          (t) => !(t.filePath && (t.filePath === path || t.filePath.startsWith(path + "/"))),
        );
        if (tabs.length === l.tabs.length) return l;
        const activeTabId = tabs.some((t) => t.id === l.activeTabId)
          ? l.activeTabId
          : tabs[tabs.length - 1]?.id ?? null;
        return { ...l, tabs, activeTabId };
      });
      root = normalize(root);
      const activePaneId = findLeaf(root, s.activePaneId)
        ? s.activePaneId
        : flattenLeaves(root)[0].id;
      return { ...s, root, activePaneId };
    });
    // a deleted file must not linger as the local graph's anchor; emitActiveFile
    // below re-seeds it from the new active file when there is one
    const last = this.lastActiveFile.get();
    if (last !== null && (last === path || last.startsWith(path + "/"))) {
      this.lastActiveFile.set(null);
    }
    // a deleted file can never be reopened — drop it from the reopen stack
    this.recentlyClosed = this.recentlyClosed.filter(
      (c) => !(c.filePath !== null && (c.filePath === path || c.filePath.startsWith(path + "/"))),
    );
    // purge deleted-file locations from every tab's nav history, drop dead tabs' history (R37)
    this.purgeNavLocations((loc) => loc.filePath !== path && !loc.filePath.startsWith(path + "/"));
    this.pruneTabHistory();
    this.emitActiveFile();
  }

  private handleRenamed(oldPath: string, newPath: string) {
    this.update((s) => ({
      ...s,
      root: mapAllLeaves(s.root, (l) => ({
        ...l,
        tabs: l.tabs.map((t) => {
          // R102: retarget any file-backed tab (markdown OR attachment) on rename;
          // graph tabs have filePath === null so are skipped. The viewType is RE-DERIVED
          // from the new path (review fix) — a cross-type rename (note.md → note.png) must
          // flip an editable tab to the read-only attachment view, never leave a binary in
          // the editable/autosave path (the dirty buffer follows the handle's retarget, so
          // EditorPane's deferred-drop flush still writes it to the new path — no loss).
          if (!t.filePath) return t;
          if (t.filePath === oldPath) {
            return retargetFileTab(t, newPath);
          }
          if (t.filePath.startsWith(oldPath + "/")) {
            return retargetFileTab(t, newPath + t.filePath.slice(oldPath.length));
          }
          return t;
        }),
      })),
    }));
    // remap directly: the choke point can't see this rename when a non-markdown
    // tab (graph) is active — getActiveFile() is null and the guard keeps the
    // stale old path, breaking the local graph's anchor
    const last = this.lastActiveFile.get();
    if (last === oldPath) {
      this.lastActiveFile.set(newPath);
    } else if (last !== null && last.startsWith(oldPath + "/")) {
      this.lastActiveFile.set(newPath + last.slice(oldPath.length));
    }
    // keep the reopen stack pointing at the renamed path (same rule as tabs)
    this.recentlyClosed = this.recentlyClosed.map((c) => {
      if (c.filePath === null) return c;
      if (c.filePath === oldPath) return { ...c, filePath: newPath };
      if (c.filePath.startsWith(oldPath + "/")) {
        return { ...c, filePath: newPath + c.filePath.slice(oldPath.length) };
      }
      return c;
    });
    // keep nav-history locations pointing at the renamed path (R37)
    const remapLoc = (loc: NavLocation): NavLocation =>
      loc.filePath === oldPath
        ? { ...loc, filePath: newPath }
        : loc.filePath.startsWith(oldPath + "/")
          ? { ...loc, filePath: newPath + loc.filePath.slice(oldPath.length) }
          : loc;
    for (const h of this.tabHistory.values()) {
      h.back = h.back.map(remapLoc);
      h.forward = h.forward.map(remapLoc);
    }
    this.emitActiveFile();
  }

  protected emitActiveFile() {
    const path = this.getActiveFile();
    // single choke point for active-file changes — keep the last non-null file
    if (path !== null) this.lastActiveFile.set(path);
    this.events.emit("active-file:changed", { path });
  }

  protected update(fn: (s: WorkspaceState) => WorkspaceState) {
    const prevModal = this.state.get().modal;
    this.state.update(fn);
    this.persist();
    if (prevModal !== null && this.state.get().modal === null) {
      this.events.emit("modal:closed", {});
    }
  }

  private persist() {
    if (isBenchSession()) return; // bench vaults must not leak tabs into the real workspace
    // T-058: in "fresh window" mode the snapshot is left untouched — otherwise the
    // first state change of a fresh session would erase the session the user asked
    // to keep restoring later (D-027).
    if (!shouldPersistSession()) return;
    // ...and a session that BOOTED fresh must not clobber an existing snapshot while
    // it is still an empty shell. The failure this prevents: the user starts fresh,
    // opens Settings to switch back to "continue where you left off" — the modal
    // open alone is a state change, which used to write `tabs: []` over the real
    // session, so the promise "switching back restores it" broke. Once the session
    // has a real tab, persisting is legitimate again.
    if (this.bootedFresh && !hasAnyTab(this.state.get())) {
      if (this.readPersisted(this.storageKey) !== null) return;
    }
    try {
      const s = this.state.get();
      localStorage.setItem(
        this.storageKey,
        JSON.stringify({ ...s, modal: null }),
      );
    } catch {
      /* storage unavailable — fine */
    }
  }

  private restore() {
    if (isBenchSession()) return;
    // T-058: "fresh window" ignores the replay (but does not delete it — D-027).
    if (!shouldRestoreSession()) return;
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return;
      this.state.set(sanitizeState(JSON.parse(raw)));
    } catch {
      /* corrupted state — start fresh */
    }
  }

  /**
   * T-035: point persistence at the snapshot belonging to `vaultPath`.
   *
   * Two vaults used to share one global snapshot: opening the second one pruned
   * the first one's tabs (their paths are gone there) and wrote the pruned
   * result back, so the first vault came back empty. Each vault now owns a key.
   * The pre-isolation snapshot cannot be attributed to any vault, so the first
   * vault loaded after the upgrade adopts it once and the global key is dropped.
   */
  private adoptVaultStorage(vaultPath: string | null): void {
    const nextKey = workspaceStateKey(vaultPath);
    if (nextKey === this.storageKey) {
      // Same storage slot (memory vault / no path, or a reload of the same
      // vault): keep the live state, but still honour a configured startup
      // template on this open (#474).
      this.applyStartupTemplate(this.readPersisted(this.storageKey) !== null);
      return;
    }
    this.storageKey = nextKey;

    let raw = this.readPersisted(nextKey);
    if (raw === null) {
      const legacy = this.readPersisted(LEGACY_WORKSPACE_KEY);
      if (legacy !== null) {
        raw = legacy;
        this.writePersisted(nextKey, legacy);
        this.removePersisted(LEGACY_WORKSPACE_KEY);
      }
    }
    if (raw === null || !shouldRestoreSession()) {
      // Nothing stored for this vault yet: start clean rather than inheriting
      // the previous vault's tabs. T-058: "fresh window" mode also starts clean
      // when switching vaults — the setting promises no replay at all, and the
      // stored snapshot is left untouched for a later "restore" boot.
      this.state.set(defaultState());
    } else {
      try {
        this.state.set(sanitizeState(JSON.parse(raw)));
      } catch {
        this.state.set(defaultState());
      }
    }
    this.lastActiveFile.set(this.getActiveFile());
    this.emitActiveFile();
    // #474: startup template, gated so it can never replace a saved last layout
    // in "first" mode (and never persists over it in "always" mode).
    this.applyStartupTemplate(raw !== null);
  }

  private readPersisted(key: string): string | null {
    if (isBenchSession()) return null;
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  private writePersisted(key: string, value: string): void {
    if (isBenchSession()) return;
    try {
      localStorage.setItem(key, value);
    } catch {
      /* storage unavailable — fine */
    }
  }

  private removePersisted(key: string): void {
    if (isBenchSession()) return;
    try {
      localStorage.removeItem(key);
    } catch {
      /* storage unavailable — fine */
    }
  }
}
