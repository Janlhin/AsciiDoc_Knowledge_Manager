import type {
  PaneLeaf,
  PaneNode,
  PaneSplit,
  SplitDirection,
  TabState,
  WorkspaceState,
} from "../types";
import { basename, stripExtension } from "../vault";
import { isAttachmentPath } from "../attachments";

export let tabCounter = 0;
export let paneCounter = 0;
export const newTabId = () => `tab-${++tabCounter}-${Math.random().toString(36).slice(2, 7)}`;
export const newPaneId = () => `pane-${++paneCounter}-${Math.random().toString(36).slice(2, 7)}`;

export const MIN_SIDEBAR_W = 170;
export const MAX_SIDEBAR_W = 560;


/** a split child can't be dragged below this fraction of its parent */
export const MIN_PANE_FRACTION = 0.12;

/* ================= pane tree helpers (pure, exported for UI/features) ================= */

/**
 * R211/R212: a "fileless singleton view" — a main-area tab with no backing file
 * (filePath null), of which there is at most one (graph / backlinks / outgoing
 * links / outline). The single source of truth for the touch-points that treat
 * these views uniformly: the sanitizeTab reject-gate AND viewType re-derivation
 * (so a persisted such tab restores AS its type, not a phantom markdown editor —
 * R211 root cause was missing the re-derivation), the duplicate guard, and split.
 * Adding a new such view = add it here (+ openX / render / title / icon / command).
 */
export function isFilelessSingletonView(vt: unknown): vt is "graph" | "graphgpu" | "backlinks" | "outgoinglinks" | "outline" | "docaudit" | "bilingualalign" | "refcheck" | "vaulthealth" {
  return vt === "graph" || vt === "graphgpu" || vt === "backlinks" || vt === "outgoinglinks" || vt === "outline" || vt === "docaudit" || vt === "bilingualalign" || vt === "refcheck" || vt === "vaulthealth";
}

export function makeLeaf(tabs: TabState[] = [], activeTabId: string | null = null): PaneLeaf {
  return { kind: "leaf", id: newPaneId(), tabs, activeTabId };
}

/** All leaves in layout order (depth-first). */
export function flattenLeaves(node: PaneNode): PaneLeaf[] {
  if (node.kind === "leaf") return [node];
  return node.children.flatMap(flattenLeaves);
}

export function findLeaf(node: PaneNode, paneId: string): PaneLeaf | null {
  return flattenLeaves(node).find((l) => l.id === paneId) ?? null;
}

/** T-058: does this layout hold at least one open tab (file or virtual view)?
 *  Used to tell a "fresh boot that nobody has used yet" apart from a real session. */
export function hasAnyTab(state: WorkspaceState): boolean {
  return flattenLeaves(state.root).some((leaf) => leaf.tabs.length > 0);
}

/** The leaf that holds a given tab, or null. */
export function findTabLeaf(node: PaneNode, tabId: string): PaneLeaf | null {
  return flattenLeaves(node).find((l) => l.tabs.some((t) => t.id === tabId)) ?? null;
}

/** Every tab across all panes, in layout order. */
export function allTabs(node: PaneNode): TabState[] {
  return flattenLeaves(node).flatMap((l) => l.tabs);
}

/** The focused leaf's active tab — the single most common selector. */
export function findActiveTab(state: WorkspaceState): TabState | null {
  const leaf = findLeaf(state.root, state.activePaneId) ?? flattenLeaves(state.root)[0];
  if (!leaf) return null;
  return leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? null;
}

/* ---------- R187: directional pane focus (Obsidian focus-{left,right,top,bottom}-tab-group) ---------- */

/** A spatial neighbour direction — mirrors `moveTabToEdge`'s edge vocabulary. */
export type FocusDirection = "left" | "right" | "top" | "bottom";

/** A leaf's normalized geometry within the split tree, each coordinate in [0,1]. */
export interface LeafRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Compute every leaf's normalized rect by recursively subdividing `rect` along each
 *  split's axis ("row" → side by side on x, "column" → stacked on y) by its `sizes`
 *  fractions. Pure — exported for the e2e/probe truth-table. */
export function leafRects(node: PaneNode, rect: { x: number; y: number; w: number; h: number } = { x: 0, y: 0, w: 1, h: 1 }): LeafRect[] {
  if (node.kind === "leaf") return [{ id: node.id, ...rect }];
  const out: LeafRect[] = [];
  let off = 0;
  node.children.forEach((c, i) => {
    const frac = node.sizes[i] ?? 1 / node.children.length;
    const childRect =
      node.direction === "row"
        ? { x: rect.x + off * rect.w, y: rect.y, w: frac * rect.w, h: rect.h }
        : { x: rect.x, y: rect.y + off * rect.h, w: rect.w, h: frac * rect.h };
    out.push(...leafRects(c, childRect));
    off += frac;
  });
  return out;
}

/** The nearest pane in a spatial `direction` from the active pane, or null when none lies
 *  that way. Candidates must sit on the requested side (by edge) AND overlap the active
 *  pane on the cross axis (so we pick a true edge-neighbour). Ties resolve by main-axis
 *  centre distance → cross-axis centre distance → layout order, making the result fully
 *  deterministic (e.g. a full-height right pane focusing left picks the topmost left
 *  neighbour). Pure — exported for the e2e/probe truth-table. */
export function directionalPaneTarget(root: PaneNode, activePaneId: string, direction: FocusDirection): string | null {
  const EPS = 1e-6;
  const rects = leafRects(root);
  const active = rects.find((r) => r.id === activePaneId);
  if (!active) return null;
  const aCx = active.x + active.w / 2;
  const aCy = active.y + active.h / 2;
  const horizontal = direction === "left" || direction === "right";
  let best: { id: string; primary: number; cross: number; order: number } | null = null;
  rects.forEach((r, order) => {
    if (r.id === activePaneId) return;
    // on the requested side (compare the relevant edges)
    if (direction === "left" && r.x + r.w > active.x + EPS) return;
    if (direction === "right" && r.x < active.x + active.w - EPS) return;
    if (direction === "top" && r.y + r.h > active.y + EPS) return;
    if (direction === "bottom" && r.y < active.y + active.h - EPS) return;
    // require cross-axis overlap so the neighbour shares an edge band
    const overlap = horizontal
      ? Math.min(active.y + active.h, r.y + r.h) - Math.max(active.y, r.y)
      : Math.min(active.x + active.w, r.x + r.w) - Math.max(active.x, r.x);
    if (overlap <= EPS) return;
    const rCx = r.x + r.w / 2;
    const rCy = r.y + r.h / 2;
    const primary = horizontal ? Math.abs(rCx - aCx) : Math.abs(rCy - aCy);
    const cross = horizontal ? Math.abs(rCy - aCy) : Math.abs(rCx - aCx);
    if (
      !best ||
      primary < best.primary - EPS ||
      (Math.abs(primary - best.primary) <= EPS && cross < best.cross - EPS) ||
      (Math.abs(primary - best.primary) <= EPS && Math.abs(cross - best.cross) <= EPS && order < best.order)
    ) {
      best = { id: r.id, primary, cross, order };
    }
  });
  return best ? (best as { id: string }).id : null;
}

/** Replace one leaf in the tree (identity-preserving elsewhere). */
export function mapLeaf(node: PaneNode, paneId: string, fn: (leaf: PaneLeaf) => PaneNode): PaneNode {
  if (node.kind === "leaf") return node.id === paneId ? fn(node) : node;
  let changed = false;
  const children = node.children.map((c) => {
    const next = mapLeaf(c, paneId, fn);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...node, children } : node;
}

/** Apply fn to every leaf (used for rename/delete fixups). */
export function mapAllLeaves(node: PaneNode, fn: (leaf: PaneLeaf) => PaneLeaf): PaneNode {
  if (node.kind === "leaf") {
    const next = fn(node);
    return next === node ? node : next;
  }
  let changed = false;
  const children = node.children.map((c) => {
    const next = mapAllLeaves(c, fn);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...node, children } : node;
}

/** R102: the file-backed viewType for a path — non-md attachments open the read-only
 *  viewer, everything else the editable markdown editor. Derived from the path at EVERY
 *  point a file-backed tab is created/retargeted (openFile / sanitizeTab / rename), so a
 *  binary can never reach the editable/autosave path through a stale or persisted type. */
export function fileViewType(path: string): "markdown" | "attachment" {
  return isAttachmentPath(path) ? "attachment" : "markdown";
}

/** R102: retarget a file-backed tab to a new path, RE-deriving viewType (a cross-type
 *  rename must flip editable↔read-only) and title. */
export function retargetFileTab(t: TabState, newPath: string): TabState {
  return { ...t, viewType: fileViewType(newPath), filePath: newPath, title: stripExtension(basename(newPath)) };
}

/**
 * Normalize a tree: drop empty leaves (unless it's the only leaf), collapse
 * single-child splits, merge nested same-direction splits, renormalize sizes.
 * Never returns a tree without at least one leaf.
 */
export function normalize(node: PaneNode): PaneNode {
  // a lone root leaf may stay empty (the "no file open" state)
  if (node.kind === "leaf") return node;
  const result = normalizeInner(node);
  return result ?? makeLeaf();
}

function normalizeInner(node: PaneNode): PaneNode | null {
  if (node.kind === "leaf") {
    return node.tabs.length > 0 ? node : null;
  }
  const kept: PaneNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((c, i) => {
    const n = normalizeInner(c);
    if (!n) return;
    // merge same-direction nested splits into this level
    if (n.kind === "split" && n.direction === node.direction) {
      const share = node.sizes[i] ?? 1 / node.children.length;
      n.children.forEach((gc, j) => {
        kept.push(gc);
        sizes.push(share * (n.sizes[j] ?? 1 / n.children.length));
      });
    } else {
      kept.push(n);
      sizes.push(node.sizes[i] ?? 1 / node.children.length);
    }
  });
  if (kept.length === 0) return null;
  if (kept.length === 1) return kept[0];
  return { ...node, children: kept, sizes: normalizeSizes(sizes) };
}

/* ================= defaults ================= */

export function defaultState(): WorkspaceState {
  const root = makeLeaf();
  return {
    root,
    activePaneId: root.id,
    leftPanel: "explorer",
    rightPanel: "backlinks",
    leftSidebarOpen: true,
    rightSidebarOpen: true,
    leftWidth: 270,
    rightWidth: 290,
    modal: null,
    // ADKM: follow the OS color scheme out of the box (R79 resolveTheme already supports it)
    theme: "system",
    fontSize: 16,
  };
}

/* ================= tree surgery ================= */

/**
 * Split `paneId` in `direction`, inserting `fresh` as its sibling (after it,
 * or before when `before`). If the parent split already runs in `direction`,
 * the new pane is inserted at the same level instead of nesting.
 */
export function splitLeafInTree(
  root: PaneNode,
  paneId: string,
  direction: SplitDirection,
  fresh: PaneLeaf,
  before = false,
): PaneNode {
  const insert = (node: PaneNode): PaneNode | "not-found" => {
    if (node.kind === "leaf") {
      if (node.id !== paneId) return "not-found";
      const children = before ? [fresh, node] : [node, fresh];
      const split: PaneSplit = {
        kind: "split",
        id: newPaneId(),
        direction,
        children,
        sizes: [0.5, 0.5],
      };
      return split;
    }
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      // flatten: target is a direct child leaf and directions match
      if (child.kind === "leaf" && child.id === paneId && node.direction === direction) {
        const share = (node.sizes[i] ?? 1 / node.children.length) / 2;
        const children = [...node.children];
        const sizes = [...node.sizes];
        children.splice(before ? i : i + 1, 0, fresh);
        sizes[i] = share;
        sizes.splice(before ? i : i + 1, 0, share);
        return { ...node, children, sizes };
      }
      const result = insert(child);
      if (result !== "not-found") {
        const children = [...node.children];
        children[i] = result;
        return { ...node, children };
      }
    }
    return "not-found";
  };
  const result = insert(root);
  return result === "not-found" ? root : result;
}

export function mapSplit(node: PaneNode, splitId: string, fn: (s: PaneSplit) => PaneSplit): PaneNode {
  if (node.kind === "leaf") return node;
  if (node.id === splitId) return fn(node);
  let changed = false;
  const children = node.children.map((c) => {
    const next = mapSplit(c, splitId, fn);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...node, children } : node;
}

/**
 * Renormalize split sizes so they sum to 1 while every child stays at or above
 * MIN_PANE_FRACTION. Violators are pinned to the floor and the remainder is
 * distributed proportionally among the rest (iterating in case that creates
 * new violators). Falls back to equal sizes when the floor is unsatisfiable.
 */
export function normalizeSizes(sizes: number[]): number[] {
  const n = sizes.length;
  if (n === 0) return [];
  if (n * MIN_PANE_FRACTION >= 1) return sizes.map(() => 1 / n);
  let vals = sizes.map((v) => (Number.isFinite(v) && v > 0 ? v : 1 / n));
  const total = vals.reduce((a, b) => a + b, 0) || 1;
  vals = vals.map((v) => v / total);
  for (let pass = 0; pass < n; pass++) {
    const low = vals.map((v) => v < MIN_PANE_FRACTION);
    if (!low.some(Boolean)) break;
    if (low.every(Boolean)) return vals.map(() => 1 / n);
    const pinned = low.filter(Boolean).length * MIN_PANE_FRACTION;
    const freeSum = vals.reduce((a, v, i) => (low[i] ? a : a + v), 0);
    vals = vals.map((v, i) => (low[i] ? MIN_PANE_FRACTION : (v * (1 - pinned)) / freeSum));
  }
  return vals;
}

export function clampIndex(index: number | undefined, len: number): number {
  if (index === undefined || !Number.isFinite(index)) return len;
  return Math.max(0, Math.min(len, Math.floor(index)));
}

export function paneId0(s: WorkspaceState, id: string): string {
  return findLeaf(s.root, id) ? id : s.activePaneId;
}
