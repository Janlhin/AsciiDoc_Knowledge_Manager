import type { PaneNode, TabState, ViewMode, WorkspaceState } from "../types";
import {
  defaultState,
  fileViewType,
  flattenLeaves,
  isFilelessSingletonView,
  makeLeaf,
  MAX_SIDEBAR_W,
  MIN_SIDEBAR_W,
  newPaneId,
  normalize,
  normalizeSizes,
} from "./layout";

/** synthetic ?bench=N vault sessions are ephemeral — same check as MemoryVaultAdapter */
export function isBenchSession(): boolean {
  try {
    return typeof location !== "undefined" && /[?&]bench=\d/.test(location.search);
  } catch {
    return false;
  }
}

/* ================= persisted-state sanitizing / migration ================= */

function sanitizeTab(raw: unknown): TabState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== "string" || typeof t.title !== "string") return null;
  if (t.viewType !== "markdown" && t.viewType !== "attachment" && !isFilelessSingletonView(t.viewType)) return null;
  // migrate pre-R2 "edit" mode to live preview
  const mode: ViewMode =
    t.mode === "preview" ? "preview" : t.mode === "source" ? "source" : "live";
  if (typeof t.filePath !== "string" && t.filePath !== null) return null;
  const filePath = t.filePath;
  // R102: RE-derive a file-backed tab's viewType from its path (not the persisted value),
  // so a pre-R102 blob that stored a .png as an editable "markdown" tab — or a file whose
  // type changed while the app was closed — can never restore into the editable/autosave
  // path (binary corruption on edit). The fileless singleton views keep their persisted
  // type (R211: omitting a singleton type here re-typed its tab to a phantom empty markdown
  // tab on restart — R212 routes both this site and the reject-gate above through
  // isFilelessSingletonView so adding a view can never miss only one of the two).
  const viewType: TabState["viewType"] = isFilelessSingletonView(t.viewType)
    ? t.viewType
    : filePath !== null
      ? fileViewType(filePath)
      : "markdown";
  const tab: TabState = { id: t.id, viewType, filePath, mode, title: t.title };
  if (t.pinned === true) tab.pinned = true; // R39: persist pin state (omit when false)
  return tab;
}

function sanitizeNode(
  raw: unknown,
  seenTabIds: Set<string>,
  seenPaneIds: Set<string>,
): PaneNode | null {
  if (typeof raw !== "object" || raw === null) return null;
  const n = raw as Record<string, unknown>;
  // duplicate pane ids would corrupt every id-targeted tree operation
  const paneId = (id: unknown): string => {
    const candidate = typeof id === "string" && !seenPaneIds.has(id) ? id : newPaneId();
    seenPaneIds.add(candidate);
    return candidate;
  };
  if (n.kind === "leaf") {
    if (!Array.isArray(n.tabs)) return null;
    const tabs: TabState[] = [];
    for (const t of n.tabs) {
      const tab = sanitizeTab(t);
      if (tab && !seenTabIds.has(tab.id)) {
        seenTabIds.add(tab.id);
        tabs.push(tab);
      }
    }
    const activeTabId = tabs.some((t) => t.id === n.activeTabId)
      ? (n.activeTabId as string)
      : tabs[0]?.id ?? null;
    // R254: stacked is an additive persisted leaf flag — must be read here (this
    // branch returns a fresh literal) or it round-trips to undefined on reload.
    return { kind: "leaf", id: paneId(n.id), tabs, activeTabId, stacked: n.stacked === true };
  }
  if (n.kind === "split") {
    if (!Array.isArray(n.children)) return null;
    if (n.direction !== "row" && n.direction !== "column") return null;
    const children: PaneNode[] = [];
    for (const c of n.children) {
      const node = sanitizeNode(c, seenTabIds, seenPaneIds);
      if (node) children.push(node);
    }
    if (children.length === 0) return null;
    if (children.length === 1) return children[0];
    const rawSizes = Array.isArray(n.sizes) ? n.sizes : [];
    const sizes = children.map((_, i) => {
      const v = rawSizes[i];
      return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 1 / children.length;
    });
    return {
      kind: "split",
      id: paneId(n.id),
      direction: n.direction,
      children,
      sizes: normalizeSizes(sizes),
    };
  }
  return null;
}

/** Validate a persisted (untrusted) state shape; migrates the v1 flat-tabs shape. */
export function sanitizeState(saved: unknown): WorkspaceState {
  const base = defaultState();
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return base;
  const s = saved as Record<string, unknown>;

  let root: PaneNode | null = null;
  if (s.root) {
    root = sanitizeNode(s.root, new Set(), new Set());
    if (root) root = normalize(root);
  } else if (Array.isArray(s.tabs)) {
    // v1 migration: flat tab list becomes a single leaf
    const tabs: TabState[] = [];
    const seen = new Set<string>();
    for (const raw of s.tabs) {
      const tab = sanitizeTab(raw);
      if (tab && !seen.has(tab.id)) {
        seen.add(tab.id);
        tabs.push(tab);
      }
    }
    const activeTabId = tabs.some((t) => t.id === s.activeTabId)
      ? (s.activeTabId as string)
      : tabs[0]?.id ?? null;
    root = makeLeaf(tabs, activeTabId);
  }
  if (!root) return base;

  const leaves = flattenLeaves(root);
  if (leaves.length === 0) return base;
  const activePaneId = leaves.some((l) => l.id === s.activePaneId)
    ? (s.activePaneId as string)
    : leaves[0].id;

  const fontSize =
    typeof s.fontSize === "number" && Number.isFinite(s.fontSize)
      ? Math.max(11, Math.min(28, Math.round(s.fontSize)))
      : base.fontSize;

  const width = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(MIN_SIDEBAR_W, Math.min(MAX_SIDEBAR_W, Math.round(v)))
      : fallback;

  return {
    root,
    activePaneId,
    // any non-empty string is a valid panel id (dynamic sidebar panels, R5);
    // unknown ids render the default panel in the shell WITHOUT mutating state
    leftPanel: typeof s.leftPanel === "string" && s.leftPanel !== "" ? s.leftPanel : base.leftPanel,
    rightPanel:
      typeof s.rightPanel === "string" && s.rightPanel !== "" ? s.rightPanel : base.rightPanel,
    leftSidebarOpen: Boolean(s.leftSidebarOpen ?? base.leftSidebarOpen),
    rightSidebarOpen: Boolean(s.rightSidebarOpen ?? base.rightSidebarOpen),
    leftWidth: width(s.leftWidth, base.leftWidth),
    rightWidth: width(s.rightWidth, base.rightWidth),
    modal: null,
    // R79 + ADKM: accept "system"; an explicit light/dark choice from the user
    // is still honoured, but an unknown/missing value now falls back to system.
    theme: s.theme === "light" || s.theme === "dark" || s.theme === "system" ? s.theme : "system",
    fontSize,
  };
}
