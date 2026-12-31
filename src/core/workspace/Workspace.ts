import type { SplitDirection, TabState, ViewMode, WorkspaceState } from "../types";
import { basename, stripExtension } from "../vault";
import { focusNewTab, resolveDefaultNewTabMode } from "../appearance";
import { isAttachmentPath } from "../attachments";
import { formatOfPath } from "../parsers/indexable";
import {
  clampIndex,
  directionalPaneTarget,
  fileViewType,
  findLeaf,
  findTabLeaf,
  flattenLeaves,
  isFilelessSingletonView,
  makeLeaf,
  mapLeaf,
  mapSplit,
  newTabId,
  normalize,
  normalizeSizes,
  paneId0,
  splitLeafInTree,
} from "./layout";
import type { FocusDirection } from "./layout";
import { WorkspaceBase } from "./WorkspaceBase";

const RECENTLY_CLOSED_MAX = 20;
const NAV_HISTORY_MAX = 50;

/** R81: which tab ids a "close others / right / all" action removes — pinned tabs
 *  are always kept (Obsidian behaviour). Pure — exported for the desktop probe. */
export function tabIdsToClose(
  tabs: readonly { id: string; pinned?: boolean }[],
  targetId: string,
  mode: "others" | "right" | "all",
): string[] {
  const idx = tabs.findIndex((t) => t.id === targetId);
  const out: string[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    if (tab.pinned) continue;
    if (mode === "all" || (mode === "others" && tab.id !== targetId) || (mode === "right" && idx >= 0 && i > idx)) {
      out.push(tab.id);
    }
  }
  return out;
}


/**
 * Workspace — pane tree of tab groups, sidebars, modals, theme. Persisted to
 * localStorage. Tab-level operations target the ACTIVE pane unless a paneId is
 * given. All mutations go through methods so persistence + events stay consistent.
 */
export class Workspace extends WorkspaceBase {

  /* ---------- tab management (active pane unless stated) ---------- */

  /** Open a file in a pane (default: active pane). Reuses that pane's tab for the same file unless newTab. */
  openFile(path: string, opts: { newTab?: boolean; paneId?: string; focus?: boolean } = {}) {
    const s0 = this.state.get();
    const targetPaneId = opts.paneId ? paneId0(s0, opts.paneId) : s0.activePaneId;
    this.recordNavigation(s0, targetPaneId, path, opts.newTab ?? false);
    // R233: "Always focus new tabs". A new tab steals focus unless the setting is OFF; explicit
    // working-tab commands (Cmd+T, reopen-closed-tab) pass focus:true to bypass it. Default true =
    // prior behaviour, so non-new-tab branches (reuse / replace-in-place) are untouched.
    let openedInBackground = false;
    this.update((s) => {
      const paneId = opts.paneId ? paneId0(s, opts.paneId) : s.activePaneId;
      const target = findLeaf(s.root, paneId) ?? flattenLeaves(s.root)[0];
      let root = s.root;

      // R102: route non-md attachments to the read-only viewer (viewType "attachment").
      const vt = fileViewType(path);
      const existing = target.tabs.find((t) => t.viewType === vt && t.filePath === path);
      if (existing && !opts.newTab) {
        root = mapLeaf(root, target.id, (l) => ({ ...l, activeTabId: existing.id }));
        return { ...s, root, activePaneId: target.id, modal: null };
      }
      const active = target.tabs.find((t) => t.id === target.activeTabId);
      // replace the active markdown tab's content (Obsidian default behaviour) —
      // UNLESS it is pinned (R39): a pinned tab is never replaced, so fall through
      // to the new-tab branch (open the file in a fresh tab). R102: only markdown→markdown
      // replaces in place; attachments always open in a fresh tab (they don't participate
      // in nav history / mode — like graph), so a binary never overwrites an editable tab.
      if (active && active.viewType === "markdown" && vt === "markdown" && !opts.newTab && !active.pinned) {
        // #452: the replaced tab keeps its view mode, but Markdown Live Preview is
        // never valid for .adoc — downgrade to source so an xref from a .md live
        // tab cannot inherit (and persist) the Markdown preview mode.
        const mode = formatOfPath(path) === "adoc" && active.mode === "live" ? "source" : active.mode;
        root = mapLeaf(root, target.id, (l) => ({
          ...l,
          tabs: l.tabs.map((t) =>
            t.id === active.id ? { ...t, filePath: path, title: stripExtension(basename(path)), mode } : t,
          ),
        }));
        return { ...s, root, activePaneId: target.id, modal: null };
      }
      const tab: TabState = {
        id: newTabId(),
        viewType: vt,
        filePath: path,
        // Out-of-box mode is format-aware: AsciiDoc starts in source mode and
        // never enters Markdown Live Preview; an explicit preference wins.
        mode: resolveDefaultNewTabMode(path),
        title: stripExtension(basename(path)),
      };
      if (opts.focus ?? focusNewTab.get()) {
        root = mapLeaf(root, target.id, (l) => ({ ...l, tabs: [...l.tabs, tab], activeTabId: tab.id }));
        return { ...s, root, activePaneId: target.id, modal: null };
      }
      // Background open: append the tab but keep the current active pane + tab focused.
      openedInBackground = true;
      root = mapLeaf(root, target.id, (l) => ({ ...l, tabs: [...l.tabs, tab] }));
      return { ...s, root, modal: null };
    });
    // The active file is unchanged when opening in the background — skip the re-emit so panels
    // (backlinks/outline) don't re-process the file still showing in the focused tab.
    if (!openedInBackground) this.emitActiveFile();
  }

  /** Request a one-shot scroll-to-span reveal (R14). Pure store set — no side
   *  effects; call AFTER openFile(path) so the target pane is already there. */
  requestReveal(path: string, from: number, to: number): void {
    this.revealTarget.set({ path, from, to });
  }

  /** R180 (G4-b): request the Explorer to reveal `path` (expand ancestors +
   *  select + scroll into view). Opens the left explorer panel so the tree is
   *  visible, then sets the one-shot store the Explorer consumes. */
  requestRevealInExplorer(path: string): void {
    this.setLeftPanel("explorer");
    this.revealInExplorer.set(path);
  }

  /** R184 (G3): request a file op (duplicate/rename/move/new-folder) on `path`
   *  (null for new-folder). Opens the explorer so its tree + inline inputs are
   *  visible, then sets the one-shot store the Explorer routes to vetted handlers. */
  requestExplorerFileAction(
    action: "duplicate" | "rename" | "move" | "new-folder",
    path: string | null,
  ): void {
    this.setLeftPanel("explorer");
    this.explorerFileAction.set({ action, path });
  }

  /** Open the left search panel seeded with `query` (e.g. `#tag` from the Tags pane). */
  requestSearch(query: string) {
    this.searchRequest.set(query);
    this.setLeftPanel("search");
  }

  /** R222: open the search panel and toggle `tag` within its current query (Obsidian's
   *  Cmd/Ctrl-click on a tag-pane row). SearchPanel owns the query and resolves the
   *  toggle against its live value (one-shot store, consumed then cleared). */
  toggleSearchTag(tag: string) {
    this.searchTagToggle.set(tag);
    this.setLeftPanel("search");
  }

  /** R211/R212: open a fileless singleton main-area view (graph / backlinks /
   *  outgoing links / outline) — focus the existing one wherever it lives, else
   *  create it in the active pane. The aux panels have no file of their own and
   *  follow lastActiveFile. The persisted title is overridden by i18n at render. */
  private openSingletonView(viewType: TabState["viewType"], title: string) {
    this.update((s) => {
      const holder = flattenLeaves(s.root).find((l) => l.tabs.some((t) => t.viewType === viewType));
      if (holder) {
        const existing = holder.tabs.find((t) => t.viewType === viewType)!;
        const root = mapLeaf(s.root, holder.id, (l) => ({ ...l, activeTabId: existing.id }));
        return { ...s, root, activePaneId: holder.id, modal: null };
      }
      const tab: TabState = { id: newTabId(), viewType, filePath: null, mode: "preview", title };
      const pane = this.resolveActiveLeaf(s);
      const root = mapLeaf(s.root, pane.id, (l) => ({ ...l, tabs: [...l.tabs, tab], activeTabId: tab.id }));
      return { ...s, root, activePaneId: pane.id, modal: null };
    });
    this.emitActiveFile();
  }

  openGraph() {
    this.openSingletonView("graph", "Graph view");
  }
  /** T-063: standalone GPU-accelerated graph view as a main-area singleton tab. */
  openGpuGraph() {
    this.openSingletonView("graphgpu", "GPU graph");
  }
  /** R211: backlinks panel as a main-area tab (Obsidian "Open backlinks for the current file"). */
  openBacklinks() {
    this.openSingletonView("backlinks", "Backlinks");
  }
  /** R212: outgoing-links panel as a main-area tab. */
  openOutgoingLinks() {
    this.openSingletonView("outgoinglinks", "Outgoing links");
  }
  /** R212: outline panel as a main-area tab. */
  openOutline() {
    this.openSingletonView("outline", "Outline");
  }
  /** T-046: document lint report as a main-area singleton tab. */
  openDocAudit() {
    this.openSingletonView("docaudit", "Doc audit");
  }
  /** T-066: bilingual alignment report as a main-area singleton tab. */
  openBilingualAlign() {
    this.openSingletonView("bilingualalign", "Bilingual align");
  }
  /** T-070: three-state reference check report as a main-area singleton tab. */
  openReferenceCheck() {
    this.openSingletonView("refcheck", "Reference check");
  }
  /** #384: read-only vault health summary card as a main-area singleton tab. */
  openVaultHealth() {
    this.openSingletonView("vaulthealth", "Vault health digest");
  }

  closeTab(id: string) {
    // capture BEFORE the mutation so Mod+Shift+T can reopen it (LIFO). Only an
    // explicit user close feeds this stack — reactive cleanups purge instead.
    const s0 = this.state.get();
    const holder0 = findTabLeaf(s0.root, id);
    const closing = holder0?.tabs.find((t) => t.id === id);
    if (closing && holder0) {
      this.recentlyClosed.push({
        viewType: closing.viewType,
        filePath: closing.filePath,
        mode: closing.mode,
        paneId: holder0.id,
        pinned: closing.pinned,
      });
      if (this.recentlyClosed.length > RECENTLY_CLOSED_MAX) this.recentlyClosed.shift();
    }
    this.update((s) => {
      const holder = findTabLeaf(s.root, id);
      if (!holder) return s;
      const idx = holder.tabs.findIndex((t) => t.id === id);
      let root = mapLeaf(s.root, holder.id, (l) => {
        const tabs = l.tabs.filter((t) => t.id !== id);
        const activeTabId =
          l.activeTabId === id ? tabs[Math.min(idx, tabs.length - 1)]?.id ?? null : l.activeTabId;
        return { ...l, tabs, activeTabId };
      });
      root = normalize(root);
      const activePaneId = findLeaf(root, s.activePaneId)
        ? s.activePaneId
        : flattenLeaves(root)[0].id;
      return { ...s, root, activePaneId };
    });
    this.emitActiveFile();
    this.tabHistory.delete(id);
  }

  /** R81: batch-close helpers for the tab context menu. Each closes via the vetted
   *  `closeTab` path (preserves neighbor activation / recently-closed / flush), and
   *  never touches pinned tabs. The id list is snapshotted first; closeTab re-finds
   *  each (stable) id, so iterating it is safe as the tree shrinks. */
  closeOtherTabs(id: string) {
    this.closeTabBatch(id, "others");
  }
  closeTabsToRight(id: string) {
    this.closeTabBatch(id, "right");
  }
  closeAllTabs(id: string) {
    this.closeTabBatch(id, "all");
  }
  private closeTabBatch(id: string, mode: "others" | "right" | "all") {
    const leaf = findTabLeaf(this.state.get().root, id);
    if (!leaf) return;
    for (const tid of tabIdsToClose(leaf.tabs, id, mode)) this.closeTab(tid);
  }

  /** Activate a tab (and focus the pane that holds it). */
  setActiveTab(id: string) {
    this.update((s) => {
      const holder = findTabLeaf(s.root, id);
      if (!holder) return s;
      const root = mapLeaf(s.root, holder.id, (l) => ({ ...l, activeTabId: id }));
      return { ...s, root, activePaneId: holder.id };
    });
    this.emitActiveFile();
  }

  setTabMode(id: string, mode: ViewMode) {
    this.update((s) => {
      const holder = findTabLeaf(s.root, id);
      if (!holder) return s;
      const root = mapLeaf(s.root, holder.id, (l) => ({
        ...l,
        tabs: l.tabs.map((t) => (t.id === id ? { ...t, mode } : t)),
      }));
      return { ...s, root };
    });
  }

  /** Ctrl+E: toggle between editing (live) and reading view. */
  toggleActiveTabMode() {
    const tab = this.getActiveTab();
    if (tab?.viewType === "markdown") {
      this.setTabMode(tab.id, tab.mode === "preview" ? "live" : "preview");
    }
  }

  /** Toggle the active markdown tab between live preview and raw source. */
  toggleActiveSourceMode() {
    const tab = this.getActiveTab();
    if (tab?.viewType === "markdown") {
      this.setTabMode(tab.id, tab.mode === "source" ? "live" : "source");
    }
  }

  /** R39: toggle a tab's pinned flag. A pinned tab is not replaced by openFile
   *  (links/navigation open a new tab instead). Persisted via update(). */
  toggleTabPin(id: string) {
    this.update((s) => {
      const holder = findTabLeaf(s.root, id);
      if (!holder) return s;
      const root = mapLeaf(s.root, holder.id, (l) => ({
        ...l,
        tabs: l.tabs.map((t) => (t.id === id ? { ...t, pinned: !t.pinned } : t)),
      }));
      return { ...s, root };
    });
  }

  /* ---------- pane management ---------- */

  setActivePane(paneId: string) {
    this.update((s) => (findLeaf(s.root, paneId) ? { ...s, activePaneId: paneId } : s));
    this.emitActiveFile();
  }

  /** R254: toggle "Stack tabs" for a pane (tab group). Stacked renders ALL tabs as
   *  a horizontal cascade. Per-leaf flag, persisted via update() (mirrors
   *  toggleTabPin). No emitActiveFile — a view toggle doesn't change the active file. */
  toggleStacked(paneId: string) {
    this.update((s) => {
      if (!findLeaf(s.root, paneId)) return s;
      const root = mapLeaf(s.root, paneId, (l) => ({ ...l, stacked: !l.stacked }));
      return { ...s, root };
    });
  }

  /**
   * Split the active pane. The new sibling pane starts with a duplicate of the
   * active tab (Obsidian behaviour); if the pane is empty the split is a no-op.
   * Returns the new pane's id, or null.
   */
  splitActivePane(direction: SplitDirection): string | null {
    const source = this.getActivePane();
    const srcTab = source?.tabs.find((t) => t.id === source.activeTabId);
    // fileless singleton tabs (graph/backlinks/outgoing/outline) — duplicating one breaks its openX
    if (!source || !srcTab || isFilelessSingletonView(srcTab.viewType)) return null;
    // a split copy is a NEW tab instance → it does not inherit the source's pin
    // (R39 review; Obsidian pins are per-tab-instance, mirrors R37 "split doesn't
    // copy nav history").
    const dup: TabState = { ...srcTab, id: newTabId(), pinned: undefined };
    const fresh = makeLeaf([dup], dup.id);
    this.update((s) => {
      const root = splitLeafInTree(s.root, source.id, direction, fresh);
      return { ...s, root, activePaneId: fresh.id };
    });
    this.emitActiveFile();
    return fresh.id;
  }

  /**
   * Move a tab into another pane at an index (drag & drop). Source pane
   * collapses if it becomes empty. Keeps the moved tab active in the target.
   */
  moveTab(tabId: string, targetPaneId: string, index?: number) {
    this.update((s) => {
      const sourceLeaf = findTabLeaf(s.root, tabId);
      const targetLeaf = findLeaf(s.root, targetPaneId);
      if (!sourceLeaf || !targetLeaf) return s;
      const tab = sourceLeaf.tabs.find((t) => t.id === tabId)!;

      if (sourceLeaf.id === targetLeaf.id) {
        // reorder within the same pane — callers compute `index` against the
        // ORIGINAL tab list (the dragged tab is still in the DOM), so shift
        // left when the source slot precedes the insertion point
        const srcIdx = sourceLeaf.tabs.findIndex((t) => t.id === tabId);
        const others = sourceLeaf.tabs.filter((t) => t.id !== tabId);
        let at = clampIndex(index, sourceLeaf.tabs.length);
        if (srcIdx < at) at -= 1;
        const tabs = [...others.slice(0, at), tab, ...others.slice(at)];
        const root = mapLeaf(s.root, sourceLeaf.id, (l) => ({ ...l, tabs, activeTabId: tabId }));
        return { ...s, root, activePaneId: sourceLeaf.id };
      }

      let root = mapLeaf(s.root, sourceLeaf.id, (l) => {
        const idx = l.tabs.findIndex((t) => t.id === tabId);
        const tabs = l.tabs.filter((t) => t.id !== tabId);
        const activeTabId =
          l.activeTabId === tabId ? tabs[Math.min(idx, tabs.length - 1)]?.id ?? null : l.activeTabId;
        return { ...l, tabs, activeTabId };
      });
      root = mapLeaf(root, targetLeaf.id, (l) => {
        const at = clampIndex(index, l.tabs.length);
        return {
          ...l,
          tabs: [...l.tabs.slice(0, at), tab, ...l.tabs.slice(at)],
          activeTabId: tabId,
        };
      });
      root = normalize(root);
      const activePaneId = findLeaf(root, targetLeaf.id) ? targetLeaf.id : flattenLeaves(root)[0].id;
      return { ...s, root, activePaneId };
    });
    this.emitActiveFile();
  }

  /**
   * Move a tab to the edge of a pane, creating a new split (drop on pane edge).
   * `edge` is relative to the target pane: left/right → row split, top/bottom → column.
   */
  moveTabToEdge(tabId: string, targetPaneId: string, edge: "left" | "right" | "top" | "bottom") {
    this.update((s) => {
      const sourceLeaf = findTabLeaf(s.root, tabId);
      const targetLeaf = findLeaf(s.root, targetPaneId);
      if (!sourceLeaf || !targetLeaf) return s;
      // moving a pane's only tab onto its own edge is a no-op
      if (sourceLeaf.id === targetLeaf.id && sourceLeaf.tabs.length === 1) return s;
      const tab = sourceLeaf.tabs.find((t) => t.id === tabId)!;

      let root = mapLeaf(s.root, sourceLeaf.id, (l) => {
        const idx = l.tabs.findIndex((t) => t.id === tabId);
        const tabs = l.tabs.filter((t) => t.id !== tabId);
        const activeTabId =
          l.activeTabId === tabId ? tabs[Math.min(idx, tabs.length - 1)]?.id ?? null : l.activeTabId;
        return { ...l, tabs, activeTabId };
      });
      const fresh = makeLeaf([tab], tab.id);
      const direction: SplitDirection = edge === "left" || edge === "right" ? "row" : "column";
      const before = edge === "left" || edge === "top";
      root = splitLeafInTree(root, targetLeaf.id, direction, fresh, before);
      root = normalize(root);
      const activePaneId = findLeaf(root, fresh.id) ? fresh.id : flattenLeaves(root)[0].id;
      return { ...s, root, activePaneId };
    });
    this.emitActiveFile();
  }

  /** Resize children of a split (drag handle). Sizes are clamped + renormalized. */
  setSplitSizes(splitId: string, sizes: number[]) {
    this.update((s) => {
      const root = mapSplit(s.root, splitId, (split) => {
        if (sizes.length !== split.children.length) return split;
        return { ...split, sizes: normalizeSizes(sizes) };
      });
      return root === s.root ? s : { ...s, root };
    });
  }

  /** Cycle focus to the next/previous pane in layout order. */
  focusAdjacentPane(delta: 1 | -1) {
    const s = this.state.get();
    const leaves = flattenLeaves(s.root);
    if (leaves.length < 2) return;
    const idx = leaves.findIndex((l) => l.id === s.activePaneId);
    const next = leaves[(idx + delta + leaves.length) % leaves.length];
    this.setActivePane(next.id);
  }

  /** R187: focus the nearest pane in a spatial direction (Obsidian
   *  focus-{left,right,top,bottom}-tab-group). No-op when no pane lies that way. */
  focusDirectionalPane(direction: FocusDirection) {
    const s = this.state.get();
    const target = directionalPaneTarget(s.root, s.activePaneId, direction);
    if (target) this.setActivePane(target);
  }

  /* ---------- tab navigation (R36) ---------- */

  /** Cycle the ACTIVE pane's active tab by delta (+1 next / -1 prev), wrapping.
   *  No-op when the active pane has < 2 tabs. (Obsidian Ctrl+Tab cycles within
   *  the current tab group.) */
  cycleActiveTab(delta: 1 | -1) {
    const leaf = this.getActivePane();
    if (leaf.tabs.length < 2) return;
    const idx = leaf.tabs.findIndex((t) => t.id === leaf.activeTabId);
    const base = idx < 0 ? 0 : idx;
    const next = leaf.tabs[(base + delta + leaf.tabs.length) % leaf.tabs.length];
    this.setActiveTab(next.id);
  }

  /** Activate the tab at 0-based `index` in the active pane; out-of-range = no-op
   *  (Obsidian: Cmd+5 with 3 tabs does nothing). (Mod+1..8 → index 0..7.) */
  activateTabAt(index: number) {
    const tab = this.getActivePane().tabs[index];
    if (tab) this.setActiveTab(tab.id);
  }

  /** Activate the LAST tab in the active pane; no-op when empty. (Mod+9.) */
  activateLastTab() {
    const tabs = this.getActivePane().tabs;
    if (tabs.length === 0) return;
    this.setActiveTab(tabs[tabs.length - 1].id);
  }

  /** Reopen the most-recently user-closed tab (LIFO), restoring its view mode, in
   *  a NEW tab — preferring its original pane if it still exists, else the active
   *  pane (openFile's paneId fallback). Returns whether one was reopened. (Mod+
   *  Shift+T.) */
  reopenClosedTab(): boolean {
    const entry = this.recentlyClosed.pop();
    if (!entry) return false;
    // R212: route every fileless singleton through the one helper (same source of truth as
    // the sanitizeTab gate/re-derivation, duplicate guard and split) so a future singleton
    // can never silently no-op its reopen here. Title is cosmetic — the TabBar derives these
    // views' labels from viewType via i18n (App.tsx), never from tab.title.
    if (isFilelessSingletonView(entry.viewType)) {
      this.openSingletonView(entry.viewType, entry.viewType);
      return true;
    }
    if (entry.filePath === null) return false;
    // R233: reopening a closed tab is an explicit "bring it back" action that must focus —
    // the mode/pin restoration below reads getActiveTab() and assumes the reopened tab is active.
    this.openFile(entry.filePath, { newTab: true, paneId: entry.paneId, focus: true });
    const tab = this.getActiveTab();
    if (tab && tab.filePath === entry.filePath && tab.mode !== entry.mode) {
      this.setTabMode(tab.id, entry.mode);
    }
    // R39: restore pin state (Obsidian reopens a closed tab with its pin intact)
    if (entry.pinned && tab && tab.filePath === entry.filePath && !tab.pinned) {
      this.toggleTabPin(tab.id);
    }
    return true;
  }

  /* ---------- navigation history (R37) ---------- */

  /** Record the active tab's CURRENT location before openFile replaces it (A→B).
   *  Mirrors openFile's branch decision: skip new-tab (fresh tab) and skip reuse
   *  (switching to an already-open file = tab switch, not navigation). */
  private recordNavigation(s: WorkspaceState, targetPaneId: string, path: string, newTab: boolean) {
    if (newTab) return;
    // R102: attachments open in a fresh tab (no in-place replace) → they never
    // overwrite the active markdown tab, so there is no navigation to record.
    if (isAttachmentPath(path)) return;
    const target = findLeaf(s.root, targetPaneId) ?? flattenLeaves(s.root)[0];
    if (!target) return;
    if (target.tabs.some((t) => t.viewType === "markdown" && t.filePath === path)) return; // reuse → tab switch
    const active = target.tabs.find((t) => t.id === target.activeTabId);
    // a pinned tab is not replaced (R39) → its content doesn't change → don't
    // record a phantom navigation on it (openFile will spawn a new tab instead).
    if (active && active.viewType === "markdown" && active.filePath && active.filePath !== path && !active.pinned) {
      const h = this.tabHistory.get(active.id) ?? { back: [], forward: [] };
      h.back.push({ filePath: active.filePath, mode: active.mode });
      if (h.back.length > NAV_HISTORY_MAX) h.back.shift();
      h.forward = [];
      this.tabHistory.set(active.id, h);
    }
  }

  /** Cmd/Ctrl+Alt+Left: step the active tab back through its history. */
  navigateBack() {
    this.navigate("back");
  }

  /** Cmd/Ctrl+Alt+Right: step the active tab forward. */
  navigateForward() {
    this.navigate("forward");
  }

  private navigate(dir: "back" | "forward") {
    const tab = this.getActiveTab();
    if (!tab || tab.viewType !== "markdown" || tab.filePath === null) return;
    const h = this.tabHistory.get(tab.id);
    if (!h) return;
    const src = dir === "back" ? h.back : h.forward;
    const dst = dir === "back" ? h.forward : h.back;
    const target = src.pop();
    if (!target) return;
    dst.push({ filePath: tab.filePath, mode: tab.mode });
    this.tabHistory.set(tab.id, h);
    this.setTabLocation(tab.id, target.filePath, target.mode);
  }

  canTabNavigateBack(tabId: string): boolean {
    return (this.tabHistory.get(tabId)?.back.length ?? 0) > 0;
  }

  canTabNavigateForward(tabId: string): boolean {
    return (this.tabHistory.get(tabId)?.forward.length ?? 0) > 0;
  }

  /** Set a tab's location WITHOUT recording navigation (back/forward use this). */
  private setTabLocation(tabId: string, filePath: string, mode: ViewMode) {
    this.update((s) => {
      const holder = findTabLeaf(s.root, tabId);
      if (!holder) return s;
      const root = mapLeaf(s.root, holder.id, (l) => ({
        ...l,
        tabs: l.tabs.map((t) =>
          t.id === tabId ? { ...t, filePath, title: stripExtension(basename(filePath)), mode } : t,
        ),
        activeTabId: tabId,
      }));
      return { ...s, root, activePaneId: holder.id };
    });
    this.emitActiveFile();
  }
}
