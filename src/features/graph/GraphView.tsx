import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceRadial,
  forceSimulation,
  type ForceCenter,
  type ForceLink,
  type ForceManyBody,
  type ForceRadial,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import { useI18n, type I18nKey } from "@core/i18n";
import { useStore } from "@core/store";
import {
  MOTION_CONSTANTS,
  MOTION_DURATIONS,
  prefersReducedMotion as corePrefersReducedMotion,
} from "@core/motion";
import { excludedRaw, isExcluded } from "@core/excludedFiles";
import { isTauri, toAbsolutePath } from "@core/vault";
import { revealInSystem } from "@core/reveal";
import type { GraphEdge, GraphNode } from "@core/types";
import {
  applyDensityPreset,
  applyGraphFilters,
  ATTACHMENT_PREFIX,
  buildAttachmentGraph,
  buildTagGraph,
  circleTargetRadius,
  DEFAULT_PREFS,
  edgeKey,
  edgeStatusBucket,
  formatSliderValue,
  FOLDER_DEPTH_MAX,
  GRAPH_RANGES,
  TIME_DAY_OPTIONS,
  loadPrefs,
  localEdges,
  localSubgraph,
  nodeGroupColor,
  partitionIncludeEdges,
  savePrefs,
  sliderFillPercent,
  TAG_PREFIX,
  type GraphDegreeFilter,
  type GraphEdgeStatus,
  type GraphForces,
  type GraphPrefs,
  type GraphStatusFilter,
  type GraphTimeMode,
  type GraphDensityPreset,
} from "./graphPrefs";
import { resolveGraphPath, type GraphPathResult } from "./graphPath";
import { computeInsights, type GraphInsights } from "./graphInsights";
import { detectCommunities, communityColor } from "./graphClusters";
import {
  classifyTimeNodes,
  filterByTime,
  timeColorForBucket,
  tallyTimeBuckets,
  type TimeBucket,
} from "./graphTime";
import {
  addRule,
  colorFromPicker,
  colorInputValue,
  defaultRules,
  makePresetRule,
  moveRule,
  removeRule,
  ruleColor,
  toggleRule,
  updateRule,
  type GraphGroupRule,
  type GroupRuleKind,
} from "./graphGroupRules";
import {
  createSnapshot,
  deleteSnapshot,
  loadSnapshots,
  persistSnapshots,
  renameSnapshot,
  type GraphSnapshot,
} from "./graphSnapshots";
import {
  buildExportGraph,
  downloadBlob,
  exportAdjacencyJson,
  exportSvg,
  renderGraphToCanvas,
  safeFileName,
} from "./graphExport";
import { createNewNote } from "@core/newNote";
import { isGraphEnabled } from "./graphEnabled";
import {
  buildFolderGraph,
  buildRepresentativeEdges,
  expandToDepth,
  folderPathSegments,
  matchingFolders,
  maxFolderDepth,
  entriesFromGraphEdges,
  selectVisible,
  threeStateCounts,
  PSEUDO_FOLDER_ID,
  ROOT_FOLDER_ID,
  edgeStyleForStatus,
  type FolderDoc,
  type FolderEndpoint,
  type FolderEntry,
  type FolderGraph,
  type FolderStatus,
  type FolderStatusCounts,
  type FolderVisibility,
  type RepresentativeEdge,
  type RepresentativeRef,
} from "./folderGraph";
import { useFolderEdgeSync } from "./folderEdgeSync";
import {
  centroid,
  isEditableTarget,
  pickFocusDirection,
  pickTabStep,
  type FocusDirection,
} from "./graphInteraction";
import "./graph.scss";

/** Apply the current force prefs to a (possibly running) simulation in place. */
function applyForces(sim: Simulation<SimNode, SimLink>, f: GraphForces): void {
  (sim.force("link") as ForceLink<SimNode, SimLink> | undefined)
    ?.distance(f.linkDistance)
    .strength(f.linkForce);
  (sim.force("charge") as ForceManyBody<SimNode> | undefined)?.strength(-f.repel);
  (sim.force("center") as ForceCenter<SimNode> | undefined)?.strength(f.center);
  (sim.force("circle") as ForceRadial<SimNode> | undefined)?.strength(f.circle);
}

/* ---------------- types & helpers ---------------- */

interface SimNode extends SimulationNodeDatum, GraphNode {
  /** Folder-mode node role: folder node vs child doc. Undefined on aux/global nodes. */
  nodeKind?: "folder" | "doc";
  /** Folder-mode: owning folder key (folder node itself, or doc's parent folder). */
  folderId?: string;
  /** Folder-mode: docs directly inside this folder. */
  docCount?: number;
  /** Folder-mode: immediate child folder count. */
  childCount?: number;
  /** Folder-mode: this folder is unfolded (its docs / child folders are nodes). */
  expanded?: boolean;
  /** Folder-mode: unattributable-target pseudo bucket (not openable, no docs). */
  pseudo?: boolean;
  /** Folder-mode: deterministic directory band colour (folder ring / doc tint). */
  band?: string;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  /** T-070 (D-19 B): edge to a missing / unresolved target. Only this member rides along. */
  kind?: "broken";
  /**
   * Folder-mode edge role: folder↔folder aggregate, doc↔doc detail,
   * doc↔folder target-folded aggregate, same-folder loop, or a layout-only
   * membership edge (hub → child) that is never stroked.
   */
  linkKind?: "folder" | "doc" | "doc-folder" | "internal" | "member";
  /** Folder-mode: three-state verdict carried by the aggregated edge. */
  status?: FolderStatus;
  /** Folder-mode: references folded into this aggregated edge. */
  count?: number;
  /** Folder-mode: full status breakdown + folded refs for the edge tooltip. */
  detail?: RepresentativeEdge;
  /** #387: `include::` assembly edge — drawn as an independent dotted stroke. */
  include?: boolean;
}

/** Content of the representative-edge hover tooltip. */
interface EdgeTip {
  key: string;
  sx: number;
  sy: number;
  source: string;
  target: string;
  count: number;
  internal: boolean;
  statusCounts: FolderStatusCounts;
  refs: RepresentativeRef[];
}

/** Right-click menu target (a folder node or a doc, mapped to its folder). */
interface ContextMenuTarget {
  sx: number;
  sy: number;
  /** Graph node id (note path, `tag:`/`attachment:` prefix, or `folder:` id). */
  nodeId: string;
  folderId: string;
  label: string;
  isFolder: boolean;
  resolved: boolean;
}

const STATUS_LABEL_KEY: Record<FolderStatus, I18nKey> = {
  resolved: "graph.statusResolved",
  "anchor-missing": "graph.statusAnchorMissing",
  broken: "graph.statusBroken",
  unresolved: "graph.statusUnresolved",
};

const PRESET_LABEL_KEYS: Record<GraphDensityPreset, I18nKey> = {
  compact: "graph.densityCompact",
  balanced: "graph.densityBalanced",
  spacious: "graph.densitySpacious",
};

/** Graph-space point → segment distance, for representative-edge hover picking. */
function distanceToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  const u = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + u * dx), py - (ay + u * dy));
}

/** #323: control point for the subtle deterministic bow on aggregated edges.
 *  Returns null when the segment is too short to bow. */
function edgeBow(a: SimNode, b: SimNode): { cx: number; cy: number } | null {
  const ax = a.x ?? 0;
  const ay = a.y ?? 0;
  const bx = b.x ?? 0;
  const by = b.y ?? 0;
  const len = Math.hypot(bx - ax, by - ay);
  if (len <= 1) return null;
  const sign = ((a.id.charCodeAt(0) ?? 0) + (b.id.charCodeAt(0) ?? 0)) % 2 === 0 ? 1 : -1;
  const bow = len * 0.04 * sign;
  const nx = (-(by - ay)) / len;
  const ny = (bx - ax) / len;
  return { cx: (ax + bx) / 2 + nx * bow, cy: (ay + by) / 2 + ny * bow };
}

/** Nearest visible representative edge under a graph point (within slop). */
function pickEdge(s: GraphState, gx: number, gy: number): SimLink | null {
  const slop = 7 / s.transform.k;
  let best: SimLink | null = null;
  let bestDist = slop;
  for (const l of s.links) {
    if (l.linkKind === "member") continue;
    const a = l.source;
    const b = l.target;
    if (typeof a !== "object" || typeof b !== "object") continue;
    const ax = a.x ?? 0;
    const ay = a.y ?? 0;
    const bx = b.x ?? 0;
    const by = b.y ?? 0;
    // #366: internal self-loops are hoverable on their ring and count label.
    if (l.linkKind === "internal") {
      const loop = internalLoopGeometry(a, s.prefs.display.nodeSize, s.transform.k);
      const ringDist = Math.abs(Math.hypot(gx - loop.cx, gy - loop.cy) - loop.r);
      const labelW = (String(l.count ?? 1).length * 6 + 2) / s.transform.k;
      const inLabel =
        gx >= loop.labelX &&
        gx <= loop.labelX + labelW &&
        Math.abs(gy - loop.labelY) <= 6 / s.transform.k;
      const d = inLabel ? 0 : ringDist;
      if (d <= bestDist) {
        bestDist = d;
        best = l;
      }
      continue;
    }
    const aggregated = l.linkKind === "folder" || l.linkKind === "doc-folder";
    const bow = aggregated ? edgeBow(a, b) : null;
    let d: number;
    if (bow) {
      d = Math.min(
        distanceToSegment(gx, gy, ax, ay, bow.cx, bow.cy),
        distanceToSegment(gx, gy, bow.cx, bow.cy, bx, by),
      );
    } else {
      d = distanceToSegment(gx, gy, ax, ay, bx, by);
    }
    if (d <= bestDist) {
      bestDist = d;
      best = l;
    }
  }
  return best;
}

/** One node sliding in (expand) or out (collapse) during a 240 ms LOD transition. */
interface TweenEntry {
  node: SimNode;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}

interface TweenState {
  raf: number;
  start: number;
  entering: TweenEntry[];
  leaving: TweenEntry[];
}

/**
 * FLIP-style migration tween for nodes that ENTER after a mode / filter /
 * display switch (#323 follow-up). Survivors keep their old position and the
 * force layout eases them to the new arrangement; entering nodes slide in from
 * the previous cluster centroid over {@link MIGRATE_MS} instead of popping onto
 * the annulus. A user pan / wheel / drag cancels the tween and lands the entries
 * on their targets immediately.
 */
interface MigrationTween {
  raf: number;
  start: number;
  entries: TweenEntry[];
}

/** Migration tween duration (#323 follow-up): 200–240ms ease-out. */
const MIGRATE_MS = 220;

/** One-shot eased camera move for settle-time auto-fit (#256). */
interface CameraTween {
  raf: number;
  start: number;
  from: Transform;
  to: Transform;
}

interface Transform {
  x: number;
  y: number;
  k: number;
}

interface Palette {
  accent: string;
  accentHover: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  bgPanel: string;
  unresolved: string;
  tag: string;
  attachment: string;
  /** T-070: broken-edge stroke (missing / unresolved target). */
  broken: string;
}

const FALLBACK_PALETTE: Palette = {
  accent: "#8b7cf6",
  accentHover: "#9d90f8",
  borderStrong: "#444444",
  text: "#dadada",
  textMuted: "#9e9e9e",
  bgPanel: "#262626",
  unresolved: "#8b7cf680",
  tag: "#3aa655",
  attachment: "#e0b341",
  broken: "#e06c75",
};

type DragState =
  | { kind: "node"; node: SimNode; moved: boolean; startX: number; startY: number }
  | { kind: "collapse"; node: SimNode; moved: boolean; startX: number; startY: number }
  | { kind: "pan"; moved: boolean; startX: number; startY: number; origin: Transform }
  | null;

interface GraphState {
  nodes: SimNode[];
  links: SimLink[];
  adjacency: Map<string, Set<string>>;
  sim: Simulation<SimNode, SimLink> | null;
  transform: Transform;
  hovered: SimNode | null;
  /** Node currently being dragged (kept in focus while the pointer is down). */
  dragNode: SimNode | null;
  /** Eased 0→1 focus highlight level for the hovered/selected/dragged node. */
  focusAlpha: number;
  /** local-mode anchor node — accent ring + always-on label */
  anchorNode: SimNode | null;
  drag: DragState;
  palette: Palette;
  /** mirror of the React prefs so the (stable, empty-dep) draw/rebuild closures
   *  read the latest display/force values without re-binding */
  prefs: GraphPrefs;
  /** Folder-mode aggregated graph (null outside folder mode). */
  folderGraph: FolderGraph | null;
  /** Folder-mode LOD visibility for the current collapse state. */
  visibility: FolderVisibility | null;
  /** Folder-mode: folder the user single-clicked to locate (accent ring). */
  selectedFolder: SimNode | null;
  /** Folder-mode: folders the user unfolded (root is always unfolded). */
  expanded: Set<string>;
  /** Folder-mode: directory whose subtree is shown ("" = whole vault). */
  focusRoot: string;
  /** Folder-mode: directory-path search query and matched folder keys. */
  searchQuery: string;
  matchedFolders: ReadonlySet<string>;
  /** Folder-mode: representative edge currently hovered (highlight on draw). */
  hoveredEdge: SimLink | null;
  /** Keyboard-focused node (arrow/Tab navigation); null when focus is on the canvas only. */
  focused: SimNode | null;
  /** FLIP migration tween for nodes entering after a mode/filter switch (null when idle). */
  migration: MigrationTween | null;
  /** Folder-mode: running expand/collapse position transition (null when idle). */
  tween: TweenState | null;
  /** Folder-mode: pre-sampling node total + whether the render budget capped it. */
  totalNodes: number;
  capped: boolean;
  /** #324 P1: node-search matches (global/local), highlighted on draw. */
  nodeMatches: ReadonlySet<string>;
  /** #324 P1: shortest-path highlight sets (node ids + hop edge keys). */
  pathNodes: ReadonlySet<string>;
  pathEdges: ReadonlySet<string>;
  /** #324 P1: session-only hidden node ids (not persisted, reset on reload). */
  hiddenNodes: Set<string>;
  /** #324 P1: session-only local-graph center override (replaces lastActiveFile). */
  anchorOverride: string | null;
  /** #324 P3: deterministic community id per node id (clusters enabled). */
  clusterMap: Map<string, number>;
  /** #324 P3: number of communities (palette spread). */
  clusterTotal: number;
  /** #324 P3: recency bucket per node id (time dimension on). */
  timeBucket: Map<string, TimeBucket>;
  width: number;
  height: number;
  dpr: number;
  initialized: boolean;
}

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 6;
const MAX_FIT_ZOOM = 1.5;
const FIT_PADDING = 40;
const CLICK_SLOP = 4;
/** culling margin (css px) around the viewport for nodes/labels */
const CULL_MARGIN = 80;
/** above this many nodes (and not "show all"), render the top-degree sample only */
const RENDER_CAP = 3000;

const fmt = (n: number) => n.toLocaleString("en-US");

function nodeRadius(n: SimNode, scale = 1): number {
  return (Math.min(14, 4 + Math.sqrt(n.degree) * 2)) * scale;
}

/** Expand/collapse position transition, ms (shared `expressive` tier). */
const TWEEN_MS = MOTION_DURATIONS.expressive.ms;

/** Eased auto-fit camera transition, ms (same feel as the fold slide). */
const FIT_EASE_MS = MOTION_DURATIONS.expressive.ms;

/** #323: per-frame ease factor for the hover/selected/drag focus highlight
 *  (≈60 fps). Reduced-motion snaps straight to the target instead of lerping. */
const FOCUS_EASE_FACTOR = MOTION_CONSTANTS.FOCUS_EASE_FACTOR;

/** Focus level within this delta of the target is treated as settled. */
const FOCUS_SETTLE_EPSILON = MOTION_CONSTANTS.FOCUS_SETTLE_EPSILON;

/** #323: after a dragged node is released, keep the simulation gently warm for
 *  this many ms so its neighbours ease back; then cool to alphaTarget 0. */
const RELEASE_SETTLE_MS = MOTION_CONSTANTS.RELEASE_SETTLE_MS;

/** Read the platform reduced-motion preference (stubbable via `window.matchMedia`). */
function prefersReducedMotion(): boolean {
  return corePrefersReducedMotion();
}

/** Folder-mode node: an ordinary graph circle sized by its member count. */
function folderRadius(n: SimNode, scale = 1): number {
  if (n.pseudo) return 10 * scale;
  const members = (n.docCount ?? 0) + (n.childCount ?? 0);
  return Math.min(22, 8 + 2.2 * Math.sqrt(members)) * scale;
}

/** Individual note dot in folder mode (#322): kept distinctly smaller than hollow folder rings. */
function folderDocRadius(n: SimNode, scale = 1): number {
  return (3 + 1.1 * Math.sqrt(Math.min(Math.max(n.degree, 0), 16))) * scale;
}

/** Radius matching the node's on-canvas geometry — shared by draw, hit-test, collide and fit. */
function drawRadius(n: SimNode, mode: string, scale = 1): number {
  if (n.nodeKind === "folder") return folderRadius(n, scale);
  return mode === "folder" ? folderDocRadius(n, scale) : nodeRadius(n, scale);
}

/** Graph-space centre + screen-constant radius of a folder's expand/collapse badge. */
function toggleBadge(n: SimNode, scale: number, k: number): { x: number; y: number; r: number } {
  const off = folderRadius(n, scale) * 0.72;
  return { x: (n.x ?? 0) + off, y: (n.y ?? 0) - off, r: 6 / k };
}

/** #366: closed self-loop ring for a folder's same-folder references.
 *  Sits entirely above the folder circle (never cutting into it) and clear of
 *  the upper-right +/- badge, with room for the count beside the ring. */
function internalLoopGeometry(
  n: SimNode,
  scale: number,
  k: number,
): { cx: number; cy: number; r: number; labelX: number; labelY: number } {
  const r = folderRadius(n, scale);
  const loopR = Math.max(3.5 / k, Math.min(r * 0.36, 8 / k));
  const gap = 3 / k;
  const cy = (n.y ?? 0) - r - gap - loopR;
  return { cx: n.x ?? 0, cy, r: loopR, labelX: (n.x ?? 0) + loopR + 2.5 / k, labelY: cy };
}

/** The pseudo bucket and the synthetic root carry no expand/collapse control. */
function hasToggle(n: SimNode): boolean {
  return n.nodeKind === "folder" && !n.pseudo && !!n.folderId;
}

/** Hit test for the +/− badge — its own area, so click / double-click never
 *  fight the expand toggle. Radius is screen-constant, like the drawn badge. */
function hitToggle(n: SimNode, gx: number, gy: number, k: number, nodeSize: number): boolean {
  if (!hasToggle(n)) return false;
  const b = toggleBadge(n, nodeSize, k);
  return Math.hypot(gx - b.x, gy - b.y) <= b.r + 3 / k;
}

/** R276: stable 32-bit hash for deterministic initial node placement. */
function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const PHI = (1 + Math.sqrt(5)) / 2;
const GOLDEN_ANGLE = Math.PI * 2 / (PHI * PHI);

/**
 * #271: deterministic directory colour band. All folders under the same
 * top-level directory share a hue (lightness shifts slightly with depth), so
 * members of a directory visually cohere without heavy compound-node boxes.
 */
function folderBandColor(folderId: string, depth = 1): string {
  const top = folderId === ROOT_FOLDER_ID ? "root" : folderId.split("/")[0] || "root";
  const hue = hashString(top) % 360;
  const light = Math.max(48, 64 - Math.min(4, Math.max(0, depth)) * 3);
  return `hsl(${hue} 58% ${light}%)`;
}

/** Stash a perf number on window.__geodePerf (dev/bench inspection only). */
function perfMark(key: string, value: number): void {
  const g = globalThis as unknown as { __geodePerf?: Record<string, number> };
  g.__geodePerf = { ...g.__geodePerf, [key]: Math.round(value * 100) / 100 };
}

function readPalette(el: HTMLElement): Palette {
  const cs = getComputedStyle(el);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    accent: v("--accent", FALLBACK_PALETTE.accent),
    accentHover: v("--accent-hover", FALLBACK_PALETTE.accentHover),
    borderStrong: v("--border-strong", FALLBACK_PALETTE.borderStrong),
    text: v("--text-normal", FALLBACK_PALETTE.text),
    textMuted: v("--text-muted", FALLBACK_PALETTE.textMuted),
    bgPanel: v("--bg-panel", FALLBACK_PALETTE.bgPanel),
    unresolved: v("--link-unresolved", FALLBACK_PALETTE.unresolved),
    tag: v("--graph-tag", FALLBACK_PALETTE.tag),
    attachment: v("--graph-attachment", FALLBACK_PALETTE.attachment),
    broken: v("--danger", FALLBACK_PALETTE.broken),
  };
}

/** screen (canvas-local css px) -> graph coordinates */
function toGraph(t: Transform, sx: number, sy: number): [number, number] {
  return [(sx - t.x) / t.k, (sy - t.y) / t.k];
}

/** topmost node under graph point, with a small touch slop */
function pickNode(s: GraphState, gx: number, gy: number): SimNode | null {
  for (let i = s.nodes.length - 1; i >= 0; i--) {
    const n = s.nodes[i];
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    if (n.nodeKind === "folder") {
      const r = folderRadius(n, s.prefs.display.nodeSize) + 3 / s.transform.k;
      const dx = x - gx;
      const dy = y - gy;
      if (dx * dx + dy * dy <= r * r) return n;
      continue;
    }
    const r = drawRadius(n, s.prefs.mode, s.prefs.display.nodeSize) + 3 / s.transform.k;
    const dx = x - gx;
    const dy = y - gy;
    if (dx * dx + dy * dy <= r * r) return n;
  }
  return null;
}

/**
 * Topmost +/− badge under the graph point. The badge sits half outside its
 * folder's circle, so it needs its own pass — relying on `pickNode` would make
 * the outer half dead space (or let a neighbour steal the press).
 */
function pickToggle(s: GraphState, gx: number, gy: number): SimNode | null {
  for (let i = s.nodes.length - 1; i >= 0; i--) {
    const n = s.nodes[i];
    if (n.nodeKind !== "folder") continue;
    if (hitToggle(n, gx, gy, s.transform.k, s.prefs.display.nodeSize)) return n;
  }
  return null;
}

/** Top-`cap` nodes by degree, stable tie-break by id; `mustKeep` is always retained. */
function sampleByDegree(nodes: GraphNode[], cap: number, mustKeep: string | null): GraphNode[] {
  const sorted = [...nodes].sort(
    (a, b) => b.degree - a.degree || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const kept = sorted.slice(0, cap);
  if (mustKeep && !kept.some((n) => n.id === mustKeep)) {
    const anchor = nodes.find((n) => n.id === mustKeep);
    if (anchor) kept[kept.length - 1] = anchor;
  }
  return kept;
}

/** R103: undirected adjacency for the hover-neighbor highlight (the local-mode BFS uses
 *  the direction-aware localSubgraph instead). */
function buildAdjacency(edges: GraphEdge[]): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  const addAdj = (a: string, b: string) => {
    let set = adjacency.get(a);
    if (!set) adjacency.set(a, (set = new Set()));
    set.add(b);
  };
  for (const e of edges) {
    addAdj(e.source, e.target);
    addAdj(e.target, e.source);
  }
  return adjacency;
}

/* ---------------- component ---------------- */

export function GraphView() {
  const app = useApp();
  const t = useI18n();
  // Issue #70: the GPU entry is a graph feature entry; hide it when disabled.
  const graphAvailable = isGraphEnabled(app.plugins);
  const rev = useStore(app.metadata.revision);
  const lastActiveFile = useStore(app.workspace.lastActiveFile);
  const excluded = useStore(excludedRaw); // R96: rebuild when the exclude list changes
  const report = useStore(app.workspace.referenceReport); // folder mode: three-state entries
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [prefs, setPrefs] = useState<GraphPrefs>(loadPrefs);
  const [nodeQuery, setNodeQuery] = useState("");
  const [pathStart, setPathStart] = useState("");
  const [pathEnd, setPathEnd] = useState("");
  const [pathDirected, setPathDirected] = useState(true);
  const [pathResult, setPathResult] = useState<GraphPathResult | null>(null);
  const [anchorOverrideId, setAnchorOverrideId] = useState<string | null>(null);
  const [hiddenBump, setHiddenBump] = useState(0);
  const [snapshots, setSnapshots] = useState<GraphSnapshot[]>(loadSnapshots);
  const [snapName, setSnapName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [presetKind, setPresetKind] = useState<GroupRuleKind>("path");
  // Issue #299: auto-populate / refresh the report behind folder-mode edges;
  // non-blocking hint while computing, degraded hint on failure.
  const { computing: folderEdgesComputing, degraded: folderEdgesDegraded } = useFolderEdgeSync(
    app,
    prefs.mode,
    rev,
    report,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [edgeTip, setEdgeTip] = useState<EdgeTip | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuTarget | null>(null);
  /** Aggregated edge drill-down detail panel (folder-mode representative edges). */
  const [edgeDetail, setEdgeDetailState] = useState<SimLink | null>(null);
  const [info, setInfo] = useState({
    nodes: 0,
    edges: 0,
    totalNodes: 0,
    capped: false,
    localEmpty: false,
    effectiveEdges: 0,
    brokenEdges: 0,
    unresolvedEdges: 0,
    internalEdges: 0,
    folderMaxDepth: 1,
    breadcrumb: [{ id: ROOT_FOLDER_ID, label: "Root" }] as { id: string; label: string }[],
    searchMatches: 0,
  });
  // #324 P3: insights panel data + community/time summaries derived on rebuild.
  const [insights, setInsights] = useState<GraphInsights | null>(null);
  const [clusterCount, setClusterCount] = useState(0);
  const [timeTally, setTimeTally] = useState<Record<TimeBucket, number>>({
    recent: 0,
    older: 0,
    unknown: 0,
  });
  const firstBuild = useRef(true);
  /** user panned / zoomed / pressed fit on the current layout — suppresses its auto-fit */
  const interactedRef = useRef(false);
  /** Camera scope (mode + local anchor) last armed for auto-fit; background report / index refreshes never change it. */
  const lastCameraScopeRef = useRef<string | null>(null);
  /** one-shot auto-fit armed for the current layout; cleared once applied (#272 GPU parity) */
  const autoFitRef = useRef(true);
  /** eased auto-fit camera transition (null while idle) */
  const cameraTweenRef = useRef<CameraTween | null>(null);
  /** fit computations / auto-fits, exposed via the read-only camera probe */
  const fitCountRef = useRef(0);
  const autoFitCountRef = useRef(0);
  const rafRef = useRef(0);
  /** folder-mode: the toggle that triggered the next rebuild (drives the tween) */
  const pendingTweenRef = useRef<{ folderKey: string } | null>(null);
  /** folder-mode: simulation starter deferred until the position tween finishes */
  const pendingSimRef = useRef<(() => void) | null>(null);
  /** #323: timer that cools the simulation after a dragged node is released. */
  const releaseTimerRef = useRef<number | null>(null);
  /** Mirror of {@link edgeDetail} so the rebuild closure can drop a stale panel. */
  const edgeDetailRef = useRef<SimLink | null>(null);
  const setEdgeDetail = useCallback((link: SimLink | null) => {
    edgeDetailRef.current = link;
    setEdgeDetailState(link);
  }, []);

  // anchor only matters (and only triggers rebuilds) in local mode. A session-only
  // right-click "set as local center" overrides the active file until another node
  // is chosen or the view is reloaded.
  const anchor = prefs.mode === "local" ? anchorOverrideId ?? lastActiveFile : null;

  useEffect(() => savePrefs(prefs), [prefs]);
  // #324 P2: persist the snapshot list (view bookmarks) separately from prefs.
  useEffect(() => persistSnapshots(snapshots), [snapshots]);

  // R240: graph:open-local one-shot — flip to local mode (anchor follows lastActiveFile).
  // Clear FIRST so a StrictMode double-fire can't re-trigger; idempotent if already local.
  const openLocalReq = useStore(app.workspace.openLocalGraphRequest);
  useEffect(() => {
    if (!app.workspace.openLocalGraphRequest.get()) return;
    app.workspace.openLocalGraphRequest.set(false);
    setPrefs((p) => (p.mode === "local" ? p : { ...p, mode: "local" }));
  }, [openLocalReq, app.workspace]);

  const stateRef = useRef<GraphState>({
    nodes: [],
    links: [],
    adjacency: new Map(),
    sim: null,
    transform: { x: 0, y: 0, k: 1 },
    hovered: null,
    dragNode: null,
    focusAlpha: 0,
    anchorNode: null,
    drag: null,
    palette: FALLBACK_PALETTE,
    prefs: DEFAULT_PREFS,
    folderGraph: null,
    visibility: null,
    selectedFolder: null,
    expanded: new Set<string>(),
    focusRoot: ROOT_FOLDER_ID,
    searchQuery: "",
    matchedFolders: new Set<string>(),
    hoveredEdge: null,
    focused: null,
    migration: null,
    tween: null,
    totalNodes: 0,
    capped: false,
    nodeMatches: new Set<string>(),
    pathNodes: new Set<string>(),
    pathEdges: new Set<string>(),
    hiddenNodes: new Set<string>(),
    anchorOverride: null,
    clusterMap: new Map(),
    clusterTotal: 0,
    timeBucket: new Map(),
    width: 0,
    height: 0,
    dpr: 1,
    initialized: false,
  });
  // keep the mirror current so the stable draw/rebuild closures read live prefs
  stateRef.current.prefs = prefs;

  /* ---------- rendering (batched, viewport-culled) ---------- */

  const draw = useCallback(() => {
    const s = stateRef.current;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const t0 = performance.now();

    const { transform: t, palette: p } = s;
    const disp = s.prefs.display; // R78: live display prefs (node size / link width / arrows / label threshold)
    ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    ctx.clearRect(0, 0, s.width, s.height);
    ctx.translate(t.x, t.y);
    ctx.scale(t.k, t.k);

    // #323: the focus target is the pointer-hovered node, the node being dragged,
    // or the selected folder — whichever is active.
    const focusNode = s.hovered ?? s.dragNode ?? s.selectedFolder ?? s.focused;
    const hovered = focusNode;
    const anchorNode = s.anchorNode;
    const neighbors = hovered ? s.adjacency.get(hovered.id) : undefined;
    // Eased 0→1 focus level; reduced-motion snaps straight to the target.
    const focusTarget = hovered ? 1 : 0;
    if (prefersReducedMotion()) {
      s.focusAlpha = focusTarget;
    } else {
      s.focusAlpha += (focusTarget - s.focusAlpha) * FOCUS_EASE_FACTOR;
      if (Math.abs(focusTarget - s.focusAlpha) < FOCUS_SETTLE_EPSILON) s.focusAlpha = focusTarget;
    }
    const fa = s.focusAlpha;
    const isDim = (id: string) =>
      hovered !== null && id !== hovered.id && !(neighbors?.has(id) ?? false);

    // viewport bounds in graph coords (+margin) for node/label culling
    const vx0 = (-CULL_MARGIN - t.x) / t.k;
    const vy0 = (-CULL_MARGIN - t.y) / t.k;
    const vx1 = (s.width + CULL_MARGIN - t.x) / t.k;
    const vy1 = (s.height + CULL_MARGIN - t.y) / t.k;
    const inView = (x: number, y: number) => x >= vx0 && x <= vx1 && y >= vy0 && y <= vy1;

    // edges — per-edge strokes, endpoint-culled. Measured (bench=10000,
    // 6.5k edges): ONE mega-Path2D stroke rasterizes in ~197ms — Chromium
    // flattens/composites the whole path as a unit — while 6.5k individual
    // strokes raster in ~9ms (internal per-stroke culling). Batching edges
    // into a Path2D is a 20x DE-optimization; don't reintroduce it.
    const dimAlpha = 0.1 + (1 - fa) * 0.7;
    for (const link of s.links) {
      const a = link.source;
      const b = link.target;
      if (typeof a !== "object" || typeof b !== "object") continue;
      const ax = a.x ?? 0;
      const ay = a.y ?? 0;
      const bx = b.x ?? 0;
      const by = b.y ?? 0;
      // skip edges fully outside the viewport (a crossing edge with both
      // endpoints out is rare and clipped for a frame at most)
      if (!inView(ax, ay) && !inView(bx, by)) continue;

      // layout-only membership edge (folder hub → child): never stroked
      if (link.linkKind === "member") continue;

      const lit = hovered !== null && (a.id === hovered.id || b.id === hovered.id);
      const edgeHot = s.hoveredEdge === link;
      // #324 P1: edges on the active shortest-path trace.
      const pathLit = s.pathEdges.has(edgeKey(a.id, b.id));
      const status = link.status ?? "resolved";
      const style = edgeStyleForStatus(status);
      const count = link.count ?? 1;
      const includeEdge = link.include === true;

      // #366: same-folder references folded onto one folder node → a closed,
      // non-overlapping small ring above it, labelled with the reference count.
      if (link.linkKind === "internal") {
        const loop = internalLoopGeometry(a, disp.nodeSize, t.k);
        ctx.strokeStyle = lit
          ? p.accent
          : style.tone === "broken"
            ? p.broken
            : style.tone === "unresolved"
              ? p.unresolved
              : p.textMuted;
        ctx.globalAlpha = lit ? 0.95 : 0.65;
        ctx.lineWidth = (1.1 * (1 + Math.min(1.2, Math.log10(count + 1)))) / t.k;
        ctx.setLineDash(
          style.dash === "dashed" ? [4 / t.k, 4 / t.k] : style.dash === "dotted" ? [2 / t.k, 3 / t.k] : [],
        );
        ctx.beginPath();
        ctx.arc(loop.cx, loop.cy, loop.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = `${9 / t.k}px "Segoe UI", system-ui, sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = ctx.strokeStyle;
        ctx.globalAlpha = lit ? 1 : 0.85;
        ctx.fillText(String(count), loop.labelX, loop.labelY);
        continue;
      }

      // aggregated edges (folder↔folder and doc↔folder) scale width with count
      const aggregated = link.linkKind === "folder" || link.linkKind === "doc-folder";
      const width = (aggregated
        ? disp.linkThickness * (1 + Math.min(2, Math.log10(count + 1)))
        : lit || pathLit ? disp.linkThickness * 1.6 : disp.linkThickness) * (edgeHot ? 1.5 : 1) / t.k;
      ctx.strokeStyle = includeEdge
        ? p.attachment
        : lit || edgeHot || pathLit
          ? p.accent
          : style.tone === "broken"
            ? p.broken
            : style.tone === "unresolved"
              ? p.unresolved
              : p.borderStrong;
      ctx.globalAlpha = lit || edgeHot || pathLit ? 0.95 : includeEdge ? 0.85 : aggregated ? 0.7 : dimAlpha;
      ctx.lineWidth = width;
      // Broken edges render dashed in the broken palette colour; unresolved edges
      // render dotted in the unresolved colour; #387 assembly edges render dotted
      // in the attachment colour; resolved / anchor-missing edges stay solid.
      ctx.setLineDash(
        includeEdge ? [2 / t.k, 4 / t.k]
          : style.dash === "dashed" ? [5 / t.k, 4 / t.k]
            : style.dash === "dotted" ? [2 / t.k, 4 / t.k]
              : [],
      );
      // #323: aggregated edges get a subtle deterministic bow so parallel
      // folder spokes don't look like a single straight fan; doc edges stay
      // straight. The bow is capped at ~4% of the segment length.
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      const bow = aggregated ? edgeBow(a, b) : null;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      if (bow) {
        ctx.quadraticCurveTo(bow.cx, bow.cy, bx, by);
      } else {
        ctx.lineTo(bx, by);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      // R78 / #323: optional directional arrowhead on doc links and aggregated
      // folder edges, placed just outside the target node.
      if (disp.arrows && len > 1) {
        const ux = dx / len;
        const uy = dy / len;
        const tip = nodeRadius(b, disp.nodeSize) + 1.5 / t.k;
        const hx = bx - ux * tip;
        const hy = by - uy * tip;
        const size = 5 / t.k;
        ctx.beginPath();
        ctx.moveTo(hx, hy);
        ctx.lineTo(hx - ux * size - uy * size * 0.5, hy - uy * size + ux * size * 0.5);
        ctx.lineTo(hx - ux * size + uy * size * 0.5, hy - uy * size - ux * size * 0.5);
        ctx.closePath();
        ctx.fillStyle = lit ? p.accent : p.borderStrong;
        ctx.fill();
      }
    }

    // nodes — resolved bucketed by FILL COLOUR (R90 colour groups) × dim; unresolved
    // hollow. groups/rules empty ⇒ every resolved node = accent ⇒ one batch (zero regression).
    const groups = s.prefs.groups;
    const rules = s.prefs.groupRules;
    // #324 P2: incident-edge three-state sets backing the status preset rules.
    const brokenIds = new Set<string>();
    const unresolvedIds = new Set<string>();
    for (const l of s.links) {
      const st = l.status ?? edgeStatusBucket(undefined, l.kind);
      const a = typeof l.source === "object" ? l.source.id : String(l.source);
      const b = typeof l.target === "object" ? l.target.id : String(l.target);
      if (st === "broken") {
        brokenIds.add(a);
        brokenIds.add(b);
      } else if (st === "unresolved") {
        unresolvedIds.add(a);
        unresolvedIds.add(b);
      }
    }
    const colorBatches = new Map<string, { normal: Path2D; dim: Path2D }>();
    const hollowNormal = new Path2D();
    const hollowDim = new Path2D();
    for (const n of s.nodes) {
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      if (!inView(x, y)) continue;
      if (n.nodeKind === "folder") continue; // folder nodes drawn as circles below
      if (hovered !== null && n.id === hovered.id) continue; // drawn individually below
      const r = drawRadius(n, s.prefs.mode, disp.nodeSize);
      const dim = isDim(n.id);
      let path: Path2D;
      if (n.resolved) {
        // R99/R101: tag nodes draw green, attachment nodes yellow (both resolved=true,
        // id-prefixed); notes keep accent/group. #324 P2: preset rules take the
        // first-match-wins colour; legacy groups remain the fallback.
        const ruleCtx = {
          id: n.id,
          label: n.label,
          resolved: n.resolved,
          degree: n.degree,
          brokenIds,
          unresolvedIds,
        };
        const color = n.id.startsWith(TAG_PREFIX)
          ? p.tag
          : n.id.startsWith(ATTACHMENT_PREFIX)
            ? p.attachment
            : s.prefs.mode === "folder" && rules.length === 0 && groups.length === 0 && n.folderId
              ? folderBandColor(n.folderId)
              : rules.length
                ? ruleColor(rules, ruleCtx, p.accent)
                : groups.length
                  ? nodeGroupColor(n, groups, p.accent)
                  : p.accent;
        let b = colorBatches.get(color);
        if (!b) {
          b = { normal: new Path2D(), dim: new Path2D() };
          colorBatches.set(color, b);
        }
        path = dim ? b.dim : b.normal;
      } else {
        path = dim ? hollowDim : hollowNormal;
      }
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, Math.PI * 2);
    }
    // resolved fills — one fill() per distinct group colour
    for (const [color, b] of colorBatches) {
      ctx.fillStyle = color;
      ctx.globalAlpha = 1;
      ctx.fill(b.normal);
      ctx.globalAlpha = 0.16;
      ctx.fill(b.dim);
    }
    // unresolved: hollow + dimmed ring
    ctx.lineWidth = 1.5 / t.k;
    ctx.strokeStyle = p.unresolved;
    ctx.fillStyle = p.bgPanel;
    ctx.globalAlpha = 1;
    ctx.fill(hollowNormal);
    ctx.stroke(hollowNormal);
    ctx.globalAlpha = 0.16;
    ctx.fill(hollowDim);
    ctx.stroke(hollowDim);

    // hovered node on top (folder nodes get their accent ring in the loop below)
    if (hovered && hovered.nodeKind !== "folder") {
      const r = drawRadius(hovered, s.prefs.mode, disp.nodeSize) * (1 + 0.1 * fa);
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(hovered.x ?? 0, hovered.y ?? 0, r, 0, Math.PI * 2);
      if (hovered.resolved) {
        ctx.fillStyle = p.accentHover;
        ctx.fill();
      } else {
        ctx.fillStyle = p.bgPanel;
        ctx.fill();
        ctx.lineWidth = 1.5 / t.k;
        ctx.strokeStyle = p.unresolved;
        ctx.stroke();
      }
    }

    // local-mode anchor: accent ring
    if (anchorNode) {
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(anchorNode.x ?? 0, anchorNode.y ?? 0, drawRadius(anchorNode, s.prefs.mode, disp.nodeSize) + 3.5 / t.k, 0, Math.PI * 2);
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 2 / t.k;
      ctx.stroke();
    }

    // #324 P1: shortest-path nodes get a thick accent ring; search matches a thin
    // dashed accent ring. Folder nodes are ringed by their own pass below.
    for (const n of s.nodes) {
      if (n.nodeKind === "folder" || hovered?.id === n.id) continue;
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      if (!inView(x, y)) continue;
      if (s.pathNodes.has(n.id)) {
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(x, y, drawRadius(n, s.prefs.mode, disp.nodeSize) + 3.5 / t.k, 0, Math.PI * 2);
        ctx.strokeStyle = p.accent;
        ctx.lineWidth = 2.2 / t.k;
        ctx.stroke();
      } else if (s.nodeMatches.has(n.id)) {
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(x, y, drawRadius(n, s.prefs.mode, disp.nodeSize) + 2.5 / t.k, 0, Math.PI * 2);
        ctx.strokeStyle = p.accent;
        ctx.lineWidth = 1.2 / t.k;
        ctx.setLineDash([3 / t.k, 3 / t.k]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // #271: folder-mode nodes = directory colour band + `docs / subdirs` badge.
    // No container box: folders are graph nodes; the band colour + clustering
    // force make each directory's members cohere in the same force layout.
    for (const n of s.nodes) {
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      if (n.nodeKind !== "folder") continue;
      if (!inView(x, y)) continue;
      const r = folderRadius(n, disp.nodeSize);
      const hover = hovered?.id === n.id;
      const selected = s.selectedFolder?.id === n.id;
      const matched = s.matchedFolders.has(n.folderId ?? "");
      // #271: soft band-coloured halo behind real folders so the cluster center
      // reads as a directory rather than a plain round node.
      if (!n.pseudo) {
        ctx.globalAlpha = 0.12;
        ctx.beginPath();
        ctx.arc(x, y, r * 1.6, 0, Math.PI * 2);
        ctx.fillStyle = n.band ?? p.borderStrong;
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = p.bgPanel;
      ctx.fill();
      if (n.pseudo) {
        // unattributable bucket: dashed ring, not a box, not openable
        ctx.setLineDash([3 / t.k, 3 / t.k]);
        ctx.strokeStyle = p.textMuted;
        ctx.lineWidth = 1.2 / t.k;
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.strokeStyle = hover || selected || matched ? p.accent : n.band ?? p.borderStrong;
        ctx.lineWidth = (hover || selected || matched ? 2.6 : 2) / t.k;
        ctx.stroke();
        if (matched) {
          ctx.beginPath();
          ctx.arc(x, y, r + 4 / t.k, 0, Math.PI * 2);
          ctx.strokeStyle = p.accent;
          ctx.lineWidth = 1.2 / t.k;
          ctx.stroke();
        }
      }
      // expand / collapse badge: + when folded, − when unfolded (own hit area)
      if (hasToggle(n)) {
        const b = toggleBadge(n, disp.nodeSize, t.k);
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        ctx.fillStyle = p.bgPanel;
        ctx.fill();
        ctx.strokeStyle = hover || selected ? p.accent : p.borderStrong;
        ctx.lineWidth = 1 / t.k;
        ctx.stroke();
        ctx.strokeStyle = p.textMuted;
        ctx.lineWidth = 1.2 / t.k;
        ctx.beginPath();
        ctx.moveTo(b.x - b.r * 0.55, b.y);
        ctx.lineTo(b.x + b.r * 0.55, b.y);
        if (!n.expanded) {
          ctx.moveTo(b.x, b.y - b.r * 0.55);
          ctx.lineTo(b.x, b.y + b.r * 0.55);
        }
        ctx.stroke();
      }
      // folder label + `docCount / childFolders` badge (#322: single count badge,
      // no duplicate docCount number inside the circle)
      ctx.font = `${10 / t.k}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = hover || selected || matched ? p.text : p.textMuted;
      ctx.fillText(n.label, x, y + r + 3 / t.k);
      if (!n.pseudo) {
        const badge = `${n.docCount ?? 0} / ${n.childCount ?? 0}`;
        ctx.font = `${9 / t.k}px "Segoe UI", system-ui, sans-serif`;
        const bw = ctx.measureText(badge).width + 8 / t.k;
        const bh = 13 / t.k;
        const by = y + r + 16 / t.k;
        ctx.fillStyle = p.bgPanel;
        ctx.globalAlpha = 0.92;
        ctx.fillRect(x - bw / 2, by, bw, bh);
        ctx.strokeStyle = n.band ?? p.borderStrong;
        ctx.lineWidth = 0.8 / t.k;
        ctx.strokeRect(x - bw / 2, by, bw, bh);
        ctx.globalAlpha = 1;
        ctx.textBaseline = "middle";
        ctx.fillStyle = hover || selected || matched ? p.text : p.textMuted;
        ctx.fillText(badge, x, by + bh / 2);
      }
    }

    // transition ghosts: nodes sliding back into their parent folder on collapse
    if (s.tween) {
      for (const g of s.tween.leaving) {
        const n = g.node;
        const x = n.x ?? 0;
        const y = n.y ?? 0;
        if (!inView(x, y)) continue;
        ctx.globalAlpha = 0.35;
        ctx.beginPath();
        if (n.nodeKind === "folder") {
          ctx.arc(x, y, folderRadius(n, disp.nodeSize), 0, Math.PI * 2);
          ctx.fillStyle = p.bgPanel;
          ctx.fill();
          ctx.strokeStyle = p.borderStrong;
        } else {
          ctx.arc(x, y, drawRadius(n, s.prefs.mode, disp.nodeSize), 0, Math.PI * 2);
          ctx.fillStyle = p.accent;
          ctx.fill();
        }
        ctx.lineWidth = 1 / t.k;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // labels (constant on-screen size); anchor label is always visible.
    // While the simulation is still hot, batch labels are suppressed — at 3k
    // nodes the fillText pass throttles ticks ~10x (43s settle vs ~5s), and
    // labels on a moving layout carry no information anyway.
    const settling = s.sim !== null && s.sim.alpha() > 0.05;
    const showAllLabels = t.k > disp.labelThreshold && !settling;
    if (showAllLabels || hovered !== null || anchorNode !== null) {
      const fontPx = 11 / t.k;
      const fadeIn = Math.max(0, Math.min(1, (t.k - disp.labelThreshold) / 0.3));
      ctx.font = `${fontPx}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const n of s.nodes) {
        const x = n.x ?? 0;
        const y = n.y ?? 0;
        if (n.nodeKind === "folder") continue; // folder label rides under its node
        const isAnchor = anchorNode !== null && n.id === anchorNode.id;
        const hl =
          hovered !== null && (n.id === hovered.id || (neighbors?.has(n.id) ?? false));
        if (!showAllLabels && !hl && !isAnchor) continue;
        if (!isAnchor && isDim(n.id)) continue;
        if (!inView(x, y)) continue;
        ctx.globalAlpha = hl || isAnchor ? 1 : fadeIn * 0.9;
        ctx.fillStyle = hl || isAnchor ? p.text : p.textMuted;
        ctx.fillText(n.label, x, y + drawRadius(n, s.prefs.mode, disp.nodeSize) + 4 / t.k);
      }
    }
    ctx.globalAlpha = 1;
    perfMark("graphDrawMs", performance.now() - t0);
    // #323: keep one frame in flight while the focus highlight eases — the sim may
    // already be settled, so there is no tick-driven redraw to ride on.
    if (!prefersReducedMotion() && Math.abs(focusTarget - s.focusAlpha) > FOCUS_SETTLE_EPSILON) {
      requestDraw();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** rAF-coalesced draw: dirty flag + at most one canvas draw per frame */
  const requestDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  // cancel any pending frame on unmount — and RESET the ref: StrictMode's
  // dev double-mount reuses it, and a stale cancelled id would make every
  // future requestDraw early-return (blank canvas forever)
  useEffect(
    () => () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      const s = stateRef.current;
      if (s.tween) {
        cancelAnimationFrame(s.tween.raf);
        s.tween = null;
      }
      if (cameraTweenRef.current) {
        cancelAnimationFrame(cameraTweenRef.current.raf);
        cameraTweenRef.current = null;
      }
      pendingSimRef.current = null;
    },
    [],
  );

  /** Slide entering nodes out of (and leaving nodes back into) the toggled folder.
   *  The layout is held still for TWEEN_MS so the rest of the graph does not
   *  re-shuffle; the force simulation resumes from the settled positions. */
  const startTween = useCallback(
    (tween: TweenState) => {
      const s = stateRef.current;
      // #322: reduced motion lands directly and resumes the simulation immediately,
      // never holding nodes frozen for 240 ms.
      if (prefersReducedMotion()) {
        s.tween = null;
        for (const m of tween.entering) {
          m.node.x = m.toX;
          m.node.y = m.toY;
          m.node.vx = 0;
          m.node.vy = 0;
        }
        const resume = pendingSimRef.current;
        pendingSimRef.current = null;
        resume?.();
        perfMark("graphTweenMs", 0);
        requestDraw();
        return;
      }
      const started = performance.now();
      tween.start = started;
      s.tween = tween;
      const step = () => {
        const cur = stateRef.current.tween;
        if (cur !== tween) return; // superseded by another rebuild
        const t = Math.min(1, (performance.now() - started) / TWEEN_MS);
        const e = 1 - Math.pow(1 - t, 3); // ease-out
        for (const m of tween.entering) {
          m.node.x = m.fromX + (m.toX - m.fromX) * e;
          m.node.y = m.fromY + (m.toY - m.fromY) * e;
        }
        for (const g of tween.leaving) {
          g.node.x = g.fromX + (g.toX - g.fromX) * e;
          g.node.y = g.fromY + (g.toY - g.fromY) * e;
        }
        requestDraw();
        if (t < 1) {
          tween.raf = requestAnimationFrame(step);
          return;
        }
        stateRef.current.tween = null;
        for (const m of tween.entering) {
          m.node.x = m.toX;
          m.node.y = m.toY;
          m.node.vx = 0;
          m.node.vy = 0;
        }
        const resume = pendingSimRef.current;
        pendingSimRef.current = null;
        resume?.();
        perfMark("graphTweenMs", performance.now() - started);
        requestDraw();
      };
      tween.raf = requestAnimationFrame(step);
    },
    [requestDraw],
  );

  /** Drop any running fold transition and the sim it was going to resume.
   *  Every rebuild owns the layout, so a stale tween (or its deferred startSim
   *  closure, which holds the previous node/link arrays) must never outlive it —
   *  otherwise switching modes mid-transition would hand the view a frozen sim. */
  const cancelTween = useCallback(() => {
    const s = stateRef.current;
    if (s.tween) {
      cancelAnimationFrame(s.tween.raf);
      // land half-slid nodes on their target: the next layout starts continuous
      for (const m of s.tween.entering) {
        m.node.x = m.toX;
        m.node.y = m.toY;
      }
      s.tween = null;
    }
    if (s.migration) {
      cancelAnimationFrame(s.migration.raf);
      for (const m of s.migration.entries) {
        m.node.x = m.toX;
        m.node.y = m.toY;
        m.node.vx = 0;
        m.node.vy = 0;
      }
      s.migration = null;
    }
    pendingSimRef.current = null;
    pendingTweenRef.current = null;
    if (releaseTimerRef.current !== null) {
      window.clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
  }, []);

  /**
   * Cancel a running FLIP migration tween and land entering nodes on their
   * targets. Invoked on the user's first pan / zoom / drag so a manual gesture
   * never fights the migration easing.
   */
  const cancelMigration = useCallback(() => {
    const s = stateRef.current;
    if (s.migration) {
      cancelAnimationFrame(s.migration.raf);
      for (const m of s.migration.entries) {
        m.node.x = m.toX;
        m.node.y = m.toY;
        m.node.vx = 0;
        m.node.vy = 0;
      }
      s.migration = null;
    }
  }, []);

  /**
   * Start the 220ms ease-out migration for nodes that entered after a mode /
   * filter / display switch. Reduced motion lands them directly on the annulus
   * target (the same snap the fold tween uses). Survivors already kept their
   * old positions and the force layout eases them onward.
   */
  const startMigration = useCallback(
    (entries: TweenEntry[]) => {
      const s = stateRef.current;
      if (entries.length === 0) return;
      if (prefersReducedMotion()) {
        for (const m of entries) {
          m.node.x = m.toX;
          m.node.y = m.toY;
          m.node.vx = 0;
          m.node.vy = 0;
        }
        requestDraw();
        return;
      }
      const started = performance.now();
      const mig: MigrationTween = { raf: 0, start: started, entries };
      s.migration = mig;
      const step = () => {
        const cur = stateRef.current.migration;
        if (cur !== mig) return; // superseded by another rebuild
        const t = Math.min(1, (performance.now() - started) / MIGRATE_MS);
        const e = 1 - Math.pow(1 - t, 3); // ease-out
        for (const m of entries) {
          m.node.x = m.fromX + (m.toX - m.fromX) * e;
          m.node.y = m.fromY + (m.toY - m.fromY) * e;
        }
        requestDraw();
        if (t < 1) {
          mig.raf = requestAnimationFrame(step);
          return;
        }
        stateRef.current.migration = null;
        for (const m of entries) {
          m.node.x = m.toX;
          m.node.y = m.toY;
          m.node.vx = 0;
          m.node.vy = 0;
        }
        requestDraw();
      };
      mig.raf = requestAnimationFrame(step);
    },
    [requestDraw],
  );

  /* ---------- fit to view ---------- */

  /** Compute the bbox-fit transform for the current positions (null when no
   *  usable viewport / nodes). Pure so explicit reset and auto-fit share one formula. */
  const fitTransform = useCallback((): Transform | null => {
    const s = stateRef.current;
    if (s.nodes.length === 0 || s.width < 2 || s.height < 2) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of s.nodes) {
      const r = drawRadius(n, s.prefs.mode, s.prefs.display.nodeSize);
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      if (x - r < minX) minX = x - r;
      if (y - r < minY) minY = y - r;
      if (x + r > maxX) maxX = x + r;
      if (y + r > maxY) maxY = y + r;
    }
    const bw = maxX - minX + FIT_PADDING * 2;
    const bh = maxY - minY + FIT_PADDING * 2;
    const k = Math.max(MIN_ZOOM, Math.min(MAX_FIT_ZOOM, Math.min(s.width / bw, s.height / bh)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    fitCountRef.current += 1;
    return { x: s.width / 2 - cx * k, y: s.height / 2 - cy * k, k };
  }, []);

  const cancelCameraTween = useCallback(() => {
    const tw = cameraTweenRef.current;
    if (tw) {
      cancelAnimationFrame(tw.raf);
      cameraTweenRef.current = null;
    }
  }, []);

  /** Move the camera to `to` over FIT_EASE_MS; reduced motion snaps directly. */
  const animateToTransform = useCallback(
    (to: Transform) => {
      cancelCameraTween();
      const s = stateRef.current;
      if (prefersReducedMotion()) {
        s.transform = to;
        requestDraw();
        return;
      }
      const from = { ...s.transform };
      const start = performance.now();
      const tween: CameraTween = { raf: 0, start, from, to };
      cameraTweenRef.current = tween;
      const step = () => {
        if (cameraTweenRef.current !== tween) return; // superseded by interaction / rebuild
        const t = Math.min(1, (performance.now() - start) / FIT_EASE_MS);
        const e = 1 - Math.pow(1 - t, 3); // ease-out
        s.transform = {
          x: from.x + (to.x - from.x) * e,
          y: from.y + (to.y - from.y) * e,
          k: from.k + (to.k - from.k) * e,
        };
        requestDraw();
        if (t < 1) {
          tween.raf = requestAnimationFrame(step);
          return;
        }
        cameraTweenRef.current = null;
        s.transform = to;
        requestDraw();
      };
      tween.raf = requestAnimationFrame(step);
    },
    [cancelCameraTween, requestDraw],
  );

  /** #324 P1: move the camera so a node sits at the viewport centre (keeps zoom). */
  const centerOnNode = useCallback(
    (nodeId: string) => {
      const s = stateRef.current;
      const n = s.nodes.find((x) => x.id === nodeId);
      if (!n) return;
      const to: Transform = {
        x: s.width / 2 - (n.x ?? 0) * s.transform.k,
        y: s.height / 2 - (n.y ?? 0) * s.transform.k,
        k: s.transform.k,
      };
      animateToTransform(to);
      interactedRef.current = true; // a manual locate owns the viewport
      autoFitRef.current = false;
    },
    [animateToTransform],
  );

  /** Toolbar "fit" / explicit reset: an instant, user-owned camera fit. */
  const fitToView = useCallback(() => {
    const to = fitTransform();
    if (!to) return;
    cancelCameraTween();
    stateRef.current.transform = to;
    interactedRef.current = true; // explicit fit owns the viewport for this layout
    autoFitRef.current = false;
    requestDraw();
  }, [cancelCameraTween, fitTransform, requestDraw]);

  /** Settle-time one-shot auto-fit: smoothly adopt the final bbox (#256). */
  const autoFitToView = useCallback((): boolean => {
    const to = fitTransform();
    if (!to) return false;
    animateToTransform(to);
    autoFitCountRef.current += 1;
    autoFitRef.current = false;
    return true;
  }, [animateToTransform, fitTransform]);

  /* ---------- sizing (ResizeObserver + dpr) ----------
   * R3 debt root cause: the mount-time measurement could see a not-yet-final
   * rect (graph tab just created / window mid-maximize), and the initial
   * transform centers the graph ORIGIN — while forceCenter only steers the
   * centroid, so the settled bbox center never coincides with the origin.
   * Fix: only initialize from a real laid-out rect (re-measure on the next
   * frame), keep the Δ/2 resize compensation, and ease into the bbox-fit on
   * first settle (no abrupt k=1 → fitted jump). */

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const s = stateRef.current;
    s.palette = readPalette(container);

    const measure = () => {
      const rect = container.getBoundingClientRect();
      const w = Math.max(1, rect.width);
      const h = Math.max(1, rect.height);
      const dpr = window.devicePixelRatio || 1;
      if (!s.initialized) {
        // ignore degenerate pre-layout rects — RO / the rAF below re-measure
        if (rect.width < 2 || rect.height < 2) return;
        s.transform = { x: w / 2, y: h / 2, k: 1 };
        s.initialized = true;
      } else if (w !== s.width || h !== s.height) {
        // keep the graph centred when the pane resizes (maximize/restore);
        // a running camera tween targets the old viewport, so drop it
        cancelCameraTween();
        s.transform.x += (w - s.width) / 2;
        s.transform.y += (h - s.height) / 2;
      }
      s.width = w;
      s.height = h;
      s.dpr = dpr;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      requestDraw();
    };

    measure();
    // re-measure after the first laid-out frame (mount during layout transitions)
    const raf = requestAnimationFrame(measure);
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    // RO misses dpr-only changes (window moved across monitors)
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [cancelCameraTween, requestDraw]);

  /* ---------- theme changes re-read CSS vars ---------- */

  useEffect(
    () =>
      app.events.on("theme:changed", () => {
        const container = containerRef.current;
        if (container) stateRef.current.palette = readPalette(container);
        requestDraw();
      }),
    [app, requestDraw],
  );

  /* ---------- (re)build simulation on index/prefs/anchor change ---------- */

  const rebuild = useCallback(() => {
    // #322 camera ownership: only a scope change (switching view mode or hopping
    // to a different local anchor) starts a new layout camera scope. Background
    // reference-report refreshes, index `rev` bumps and fold/expand toggles must
    // NOT wipe a user's manual pan/zoom or trigger a surprise auto-fit on top of it.
    const scope = `${prefs.mode}|${anchor ?? ""}`;
    if (lastCameraScopeRef.current !== scope) {
      lastCameraScopeRef.current = scope;
      cancelCameraTween();
      autoFitRef.current = true;
      interactedRef.current = false;
    }
    const s = stateRef.current;
    // A pending toggle belongs to the rebuild that triggered it; any transition
    // still running (mode switch, filter change, rapid double toggle) is stale.
    const pend = pendingTweenRef.current;
    cancelTween();
    // R84 (㊵): client-side filters (orphans / existing-files-only) applied to the
    // full graph BEFORE local-BFS + degree sampling, so both see the filtered set.
    const raw = app.metadata.getGraph();
    // #324 P1: session-only hidden nodes are excluded up front (not persisted).
    const hidden = s.hiddenNodes;
    // R96: drop excluded-files nodes + any edge touching them, before the R84 filters
    const exKept = new Set(
      raw.nodes.filter((n) => !isExcluded(n.id) && !hidden.has(n.id)).map((n) => n.id),
    );
    let exNodes = raw.nodes.filter((n) => exKept.has(n.id));
    let exEdges = raw.edges.filter((e) => exKept.has(e.source) && exKept.has(e.target));

    // #324 P1: per-edge three-state verdict for the CPU global/local graph. Built
    // from the reference report when present; plain getGraph edges fall back to
    // their `kind` in edgeStatusBucket. (Folder mode keeps its own ref-level model.)
    const edgeStatus = new Map<string, GraphEdgeStatus>();
    if (report) {
      for (const e of report.entries) {
        const resolved = app.metadata.resolveByKind(
          { target: e.target, kind: e.kind ?? "wikilink", from: 0, to: 0 },
          e.path,
        );
        const targetId = resolved ?? `unresolved:${e.target.toLowerCase()}`;
        edgeStatus.set(edgeKey(e.path, targetId), edgeStatusBucket(e.status, undefined));
      }
    }
    // R99 (㊵ 续续续): merge tag nodes + note→tag edges (client-side, only when on) so
    // the existing exclude/filter/sample pipeline treats them like any other node
    if (prefs.display.tags) {
      const { nodes: tagNodes, edges: tagEdges } = buildTagGraph(app.metadata.getTagMap(), exKept);
      exNodes = exNodes.concat(tagNodes);
      exEdges = exEdges.concat(tagEdges);
    }
    // R101 (㊵ 续续续续): merge attachment nodes + note→attachment edges (same client-side
    // pattern as tags) so the exclude/filter/sample pipeline treats them like any node
    if (prefs.display.attachments) {
      const { nodes: attNodes, edges: attEdges } = buildAttachmentGraph(
        app.metadata.getAttachmentMap(),
        exKept,
      );
      exNodes = exNodes.concat(attNodes);
      exEdges = exEdges.concat(attEdges);
    }
    // #387: when the toggle is ON, `include::` assembly edges are partitioned
    // out of the ordinary link bucket for their own dotted stroke (folder mode
    // keeps its reference-report aggregation). OFF → empty key set → zero regression.
    const includeKeys = new Set(
      prefs.includeEdges && prefs.mode !== "folder"
        ? app.metadata.getIncludeEdges().map((e) => edgeKey(e.from, e.to))
        : [],
    );
    const data = applyGraphFilters(exNodes, exEdges, prefs.filters, edgeStatus);
    const buildStart = performance.now();

    // ---- folder mode: folders are graph nodes; folding swaps nodes in place ----
    if (prefs.mode === "folder") {
      const notesOnly = data.nodes.filter(
        (n) => n.resolved && !n.id.startsWith(TAG_PREFIX) && !n.id.startsWith(ATTACHMENT_PREFIX),
      );
      const reportEntries = report?.entries ?? [];
      // Resolve each entry's kind once up front (avoid an O(n²) entries.find per link).
      const kindByKey = new Map<string, string>();
      for (const e of reportEntries) {
        kindByKey.set(`${e.path}\u0000${e.target}`, e.kind ?? "wikilink");
      }
      // Issue #299: never silently draw zero strokes. Before the three-state
      // report arrives (or if its run failed), fold neutral metadata-graph edges
      // so folder mode shows representative edges on the very first frame;
      // report arrival replaces them via the `report` dependency below.
      const entries: FolderEntry[] = report
        ? reportEntries.map((e) => ({
            sourcePath: e.path,
            target: e.target,
            status: e.status,
          }))
        : entriesFromGraphEdges(exEdges);
      const folderGraph = buildFolderGraph(notesOnly, entries, {
        resolveTarget: (target, sourcePath) => {
          const kind = (kindByKey.get(`${sourcePath}\u0000${target}`) ??
            "wikilink") as "wikilink" | "markdown";
          return app.metadata.resolveByKind({ target, kind, from: 0, to: 0 }, sourcePath);
        },
      });

      // Fold model: a folder shows its children only once the user unfolds it;
      // the synthetic root always shows its children (notes at the vault root).
      const collapsed = new Set<string>();
      for (const key of folderGraph.folders.keys()) {
        if (key === ROOT_FOLDER_ID) continue;
        if (!s.expanded.has(key)) collapsed.add(key);
      }
      const visibility = selectVisible(folderGraph, {
        collapsed,
        depthCap: prefs.folderDepth,
        focusRoot: s.focusRoot,
        hidePseudo: prefs.folderHidePseudo,
        hideEmptyFolders: prefs.folderHideEmpty,
      });
      s.focusRoot = visibility.focusRoot;
      s.matchedFolders = matchingFolders(folderGraph, s.searchQuery);
      // folder mode owns its own directory search + edge model; clear CPU-mode highlights.
      s.nodeMatches = new Set<string>();
      s.pathNodes = new Set<string>();
      s.pathEdges = new Set<string>();
      // #324 P3: community/time/insights are computed on the CPU global/local model
      // only; clear them so a return to folder mode never shows stale buckets.
      s.clusterMap = new Map();
      s.clusterTotal = 0;
      s.timeBucket = new Map();
      setClusterCount(0);
      setTimeTally({ recent: 0, older: 0, unknown: 0 });
      setInsights(null);
      const focusDepth = folderGraph.folders.get(visibility.focusRoot)?.depth ?? 0;

      const prev = new Map(s.nodes.map((n) => [n.id, n]));
      const nodes: SimNode[] = [];
      const folderNode = new Map<string, SimNode>();
      for (const fid of visibility.visibleFolders) {
        const f = folderGraph.folders.get(fid);
        if (!f) continue;
        const id = `folder:${f.id}`;
        const old = prev.get(id);
        const node: SimNode = old ?? {
          id,
          label: f.label,
          resolved: true,
          degree: 0,
          nodeKind: "folder",
          folderId: f.id,
          pseudo: f.pseudo,
        };
        node.docCount = f.pseudo ? 0 : f.docCount;
        node.childCount = f.pseudo ? 0 : f.childFolders.length;
        node.expanded = f.pseudo ? false : f.id === visibility.focusRoot || s.expanded.has(f.id);
        node.pseudo = f.pseudo;
        node.band = folderBandColor(f.id, f.depth - focusDepth);
        nodes.push(node);
        folderNode.set(f.id, node);
      }

      // Visible doc entries, pre-sampling. Folders always stay; docs share the
      // render budget so a 10k-note vault cannot flood the simulation the way
      // the global view's degree-sampled node set does.
      const docEntries: FolderDoc[] = [];
      for (const docId of visibility.visibleDocs) {
        const d = folderGraph.docs.get(docId);
        if (d) docEntries.push(d);
      }
      const selectedFolderId = s.selectedFolder?.folderId ?? null;
      const budgetDocs = Math.max(0, RENDER_CAP - nodes.length);
      let capped = false;
      let keptDocEntries = docEntries;
      if (docEntries.length > budgetDocs && !prefs.showAll) {
        const sorted = [...docEntries].sort(
          (a, b) => b.degree - a.degree || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        const keptIds = new Set(sorted.slice(0, budgetDocs).map((d) => d.id));
        // Docs in the currently located folder are never dropped by the sample.
        for (const d of docEntries) {
          if (selectedFolderId !== null && d.folder === selectedFolderId) keptIds.add(d.id);
        }
        keptDocEntries = docEntries.filter((d) => keptIds.has(d.id));
        capped = true;
      }
      for (const d of keptDocEntries) {
        const old = prev.get(d.id);
        const node: SimNode = old ?? {
          id: d.id,
          label: d.label,
          resolved: true,
          degree: d.degree,
          nodeKind: "doc",
          folderId: d.folder,
        };
        node.degree = d.degree;
        node.nodeKind = "doc"; // a node reused from global / local mode has no kind yet
        node.folderId = d.folder;
        node.band = folderBandColor(d.folder, 1);
        nodes.push(node);
      }
      const nodeById = new Map(nodes.map((n) => [n.id, n]));

      // One reference → exactly one edge between the nodes the user can see.
      // Sampled-out docs fall back to their folder hub so no reference vanishes.
      const repEdges = buildRepresentativeEdges(folderGraph, visibility, {
        showInternal: prefs.folderInternal,
      });
      const resolveEndpoint = (ep: FolderEndpoint): SimNode | null => {
        if (ep.kind === "folder") return folderNode.get(ep.key) ?? null;
        const hit = nodeById.get(ep.id);
        if (hit) return hit;
        const doc = folderGraph.docs.get(ep.id);
        return doc ? folderNode.get(doc.folder) ?? null : null;
      };
      const links: SimLink[] = [];
      const edgeBudget = Math.min(RENDER_CAP, repEdges.length);
      const sortedEdges = [...repEdges].sort((a, b) => b.count - a.count);
      for (const e of sortedEdges.slice(0, edgeBudget)) {
        const a = resolveEndpoint(e.source);
        const b = resolveEndpoint(e.target);
        if (!a || !b) continue;
        const edgeKind: NonNullable<SimLink["linkKind"]> = e.internal
          ? "internal"
          : a.nodeKind === "folder" && b.nodeKind === "folder"
            ? "folder"
            : a.nodeKind === "doc" && b.nodeKind === "doc"
              ? "doc"
              : "doc-folder";
        // #322: store node OBJECTS directly (not id strings). `draw()` skips any
        // link whose endpoints are strings, and during a fold tween `startSim()`
        // (which resolves strings via forceLink.initialize) is deferred until the
        // 240 ms tween finishes — string endpoints made every edge vanish on every
        // unfold/collapse. Object endpoints render on frame 0 and throughout the tween.
        links.push({
          source: a,
          target: b,
          linkKind: edgeKind,
          status: e.status,
          count: e.count,
          detail: e,
          kind: e.status === "broken" ? "broken" : undefined,
        });
      }
      // layout-only membership: each rendered child keeps a spring to its hub
      for (const d of keptDocEntries) {
        const hub = folderNode.get(d.folder);
        const child = nodeById.get(d.id);
        if (hub && child) links.push({ source: hub, target: child, linkKind: "member" });
      }
      for (const [key, fn] of folderNode) {
        if (key === ROOT_FOLDER_ID || key === PSEUDO_FOLDER_ID) continue;
        const parent = folderGraph.folders.get(key)?.parent;
        if (parent === null || parent === undefined) continue;
        const ph = folderNode.get(parent);
        if (ph) links.push({ source: ph, target: fn, linkKind: "member" });
      }

      const folderDeg = new Map<string, number>();
      for (const l of links) {
        if (l.linkKind === "member") continue;
        const a = typeof l.source === "object" ? l.source.id : String(l.source);
        const b = typeof l.target === "object" ? l.target.id : String(l.target);
        folderDeg.set(a, (folderDeg.get(a) ?? 0) + (l.count ?? 1));
        folderDeg.set(b, (folderDeg.get(b) ?? 0) + (l.count ?? 1));
      }
      for (const n of nodes) n.degree = folderDeg.get(n.id) ?? 0;

      // ---- expand / collapse: 240 ms node swap around the toggled folder ----
      const aliveIds = new Set(nodes.map((n) => n.id));
      let tween: TweenState | null = null;
      const hub = pend ? folderNode.get(pend.folderKey) ?? null : null;
      if (hub) {
        const hx = hub.x ?? 0;
        const hy = hub.y ?? 0;
        const enteringNodes = nodes.filter((n) => !prev.has(n.id));
        const ringR = Math.max(70, Math.min(240, 26 * Math.sqrt(Math.max(1, enteringNodes.length))));
        const entering: TweenEntry[] = enteringNodes.map((n, i) => {
          const h = hashString(n.id);
          const angle = (i * GOLDEN_ANGLE + ((h % 1000) / 1000) * Math.PI * 2) % (Math.PI * 2);
          const dist = ringR * (0.7 + 0.3 * ((h % 100000) / 100000));
          const toX = hx + Math.cos(angle) * dist;
          const toY = hy + Math.sin(angle) * dist;
          n.x = hx;
          n.y = hy;
          return { node: n, fromX: hx, fromY: hy, toX, toY };
        });
        const leaving: TweenEntry[] = [];
        for (const oldNode of prev.values()) {
          if (aliveIds.has(oldNode.id)) continue;
          if (oldNode.nodeKind !== "doc" && oldNode.nodeKind !== "folder") continue;
          leaving.push({
            node: oldNode,
            fromX: oldNode.x ?? hx,
            fromY: oldNode.y ?? hy,
            toX: hx,
            toY: hy,
          });
        }
        if (entering.length > 0 || leaving.length > 0) {
          tween = { raf: 0, start: 0, entering, leaving };
        }
      }

      s.sim?.stop();
      s.nodes = nodes;
      s.links = links;
      const folderAdjacency = new Map<string, Set<string>>();
      for (const l of links) {
        if (l.linkKind === "member") continue;
        const a = typeof l.source === "object" ? l.source.id : String(l.source);
        const b = typeof l.target === "object" ? l.target.id : String(l.target);
        if (!folderAdjacency.has(a)) folderAdjacency.set(a, new Set());
        if (!folderAdjacency.has(b)) folderAdjacency.set(b, new Set());
        folderAdjacency.get(a)!.add(b);
        folderAdjacency.get(b)!.add(a);
      }
      s.adjacency = folderAdjacency;
      s.folderGraph = folderGraph;
      s.visibility = visibility;
      s.anchorNode = null;
      s.hoveredEdge = null;
      if (s.hovered && !nodes.includes(s.hovered)) s.hovered = null;
      if (s.focused && !nodes.includes(s.focused)) s.focused = null;
      if (edgeDetailRef.current && !links.includes(edgeDetailRef.current)) setEdgeDetail(null);
      // Match by folder key: global / local mode drops folder nodes, so coming back
      // creates new node objects for the same folders.
      if (s.selectedFolder) s.selectedFolder = folderNode.get(s.selectedFolder.folderId ?? "") ?? null;

      const maxDegree = nodes.reduce((m, n) => Math.max(m, n.degree ?? 0), 0);
      const startSim = (alpha: number) => {
        s.sim?.stop();
        if (nodes.length === 0) {
          s.sim = null;
          return;
        }
        const f = s.prefs.forces;
        // Self-loop `internal` edges are drawn as arcs only — feeding a 0-length
        // self-link into forceLink adds a degenerate spring onto its own node.
        const physicsLinks = links.filter((l) => l.linkKind !== "internal");
        const sim = forceSimulation<SimNode>(nodes)
          .force(
            "link",
            forceLink<SimNode, SimLink>(physicsLinks).id((d) => d.id).distance(f.linkDistance).strength(f.linkForce),
          )
          .force("charge", forceManyBody<SimNode>().strength(-f.repel).distanceMax(420))
          .force("center", forceCenter(0, 0).strength(f.center))
          .force(
            "circle",
            forceRadial<SimNode>((d) => circleTargetRadius(d, nodes.length, maxDegree)).strength(f.circle),
          )
          .force(
            "collide",
            forceCollide<SimNode>((d) =>
              d.nodeKind === "folder"
                ? folderRadius(d, s.prefs.display.nodeSize) + 4
                : drawRadius(d, s.prefs.mode, s.prefs.display.nodeSize) + 5,
            ),
          )
          // #271: directory cohesion — docs and child folder hubs pull gently
          // toward their owning folder so the colour bands settle as visible clusters.
          .force("folderCluster", (a: number) => {
            const k = 0.05 * a;
            for (const n of nodes) {
              if (n.nodeKind !== "doc" || !n.folderId) continue;
              const hub = folderNode.get(n.folderId);
              if (!hub) continue;
              const dx = (hub.x ?? 0) - (n.x ?? 0);
              const dy = (hub.y ?? 0) - (n.y ?? 0);
              n.vx = (n.vx ?? 0) + dx * k;
              n.vy = (n.vy ?? 0) + dy * k;
              hub.vx = (hub.vx ?? 0) - dx * k * 0.04;
              hub.vy = (hub.vy ?? 0) - dy * k * 0.04;
            }
            for (const [key, fn] of folderNode) {
              const parent = folderGraph.folders.get(key)?.parent;
              if (parent === null || parent === undefined) continue;
              const ph = folderNode.get(parent);
              if (!ph) continue;
              fn.vx = (fn.vx ?? 0) + ((ph.x ?? 0) - (fn.x ?? 0)) * k * 0.35;
              fn.vy = (fn.vy ?? 0) + ((ph.y ?? 0) - (fn.y ?? 0)) * k * 0.35;
            }
          })
          .alpha(alpha)
          .alphaDecay(0.03);
        sim.on("tick", requestDraw);
        let settled = false;
        sim.on("end", () => {
          if (settled) return;
          settled = true;
          perfMark("graphSettleMs", performance.now() - buildStart);
          // #256: exactly one eased fit on the settled bounds; a later reheated
          // "end" or any user pan/zoom never re-fits this layout.
          if (autoFitRef.current && !interactedRef.current) autoFitToView();
          else requestDraw();
        });
        s.sim = sim;
      };

      // #322 ref-level three-state summary for the legend (same counts as statusCounts).
      const stateTotals = { effective: 0, broken: 0, unresolved: 0 };
      let internalEdges = 0;
      for (const l of links) {
        if (l.linkKind === "internal") {
          internalEdges += l.count ?? 1;
          continue;
        }
        if (l.linkKind === "member" || !l.detail) continue;
        const t = threeStateCounts(l.detail.statusCounts);
        stateTotals.effective += t.effective;
        stateTotals.broken += t.broken;
        stateTotals.unresolved += t.unresolved;
      }
      const visibleEdgeCount = links.filter((l) => l.linkKind !== "member").length;
      const totalNodes = nodes.length - keptDocEntries.length + docEntries.length;
      s.totalNodes = totalNodes;
      s.capped = capped;
      perfMark("graphRebuildMs", performance.now() - buildStart);
      setInfo({
        nodes: nodes.length,
        edges: visibleEdgeCount,
        totalNodes,
        capped,
        localEmpty: false,
        effectiveEdges: stateTotals.effective,
        brokenEdges: stateTotals.broken,
        unresolvedEdges: stateTotals.unresolved,
        internalEdges,
        folderMaxDepth: Math.min(FOLDER_DEPTH_MAX, Math.max(1, maxFolderDepth(folderGraph, s.focusRoot))),
        breadcrumb: folderPathSegments(folderGraph, s.focusRoot),
        searchMatches: s.matchedFolders.size,
      });
      if (tween) {
        // hold the layout still, slide the children out of / back into the hub,
        // then hand the settled positions to the simulation
        pendingSimRef.current = () => startSim(0.25);
        startTween(tween);
      } else {
        startSim(prev.size > 0 ? 0.4 : 1);
      }
      requestDraw();
      return;
    }

    // pick the rendered node set: local BFS subgraph, then time filter, then degree sampling
    let picked: GraphNode[] = data.nodes;
    let anchorId: string | null = null;
    let localEmpty = false;
    if (prefs.mode === "local") {
      anchorId =
        anchor !== null && data.nodes.some((n) => n.id === anchor) ? anchor : null;
      if (anchorId === null) {
        picked = [];
        localEmpty = true;
      } else {
        // R103: walk ALL edges (not the rendered subset) from the anchor, honoring the
        // depth + incoming/outgoing direction toggles. Both directions on = prior behaviour.
        const visited = localSubgraph(data.edges, anchorId, prefs.depth, {
          outgoing: prefs.outgoing,
          incoming: prefs.incoming,
        });
        picked = data.nodes.filter((n) => visited.has(n.id));
      }
    }
    // #324 P3: time filter (filter mode) drops older-than-window nodes; unknown
    // mtime nodes are kept. Color/off modes leave the set untouched. Runs before
    // RENDER_CAP sampling (#442) so recent nodes outside the top-degree cap are
    // still eligible; pass all edges so surviving edges are not lost to sampling.
    const timeFiltered = filterByTime(picked, data.edges, prefs.time, Date.now());
    picked = timeFiltered.nodes;
    // #442: totalNodes is the time-filtered pool before degree sampling, so the
    // legend "shown / total" and the show-all threshold match the active filter.
    const totalNodes = picked.length;
    let capped = false;
    if (picked.length > RENDER_CAP && !prefs.showAll) {
      picked = sampleByDegree(picked, RENDER_CAP, anchorId);
      capped = true;
    }
    const keptIds = new Set(picked.map((n) => n.id));
    // R110 (㊵ 续): neighbor-links OFF (local mode) drops edges between two non-anchor nodes.
    const renderedEdges = localEdges(timeFiltered.edges, keptIds, anchorId, prefs.neighborLinks);

    // #324 P1: three-state tally over the rendered edges (drives the legend, kept
    // consistent with the status filter above).
    let effectiveEdges = 0;
    let brokenEdges = 0;
    let unresolvedEdges = 0;
    const renderedStatus = new Map<string, GraphEdgeStatus>();
    for (const e of renderedEdges) {
      const st = edgeStatus.get(edgeKey(e.source, e.target)) ?? edgeStatusBucket(undefined, e.kind);
      renderedStatus.set(edgeKey(e.source, e.target), st);
      if (st === "broken") brokenEdges += 1;
      else if (st === "unresolved") unresolvedEdges += 1;
      else effectiveEdges += 1;
    }

    // #324 P3: recency buckets + deterministic community assignment over the
    // final rendered set. Stored on stateRef so the stable draw closure reads
    // them without rebinding.
    const timeBuckets = classifyTimeNodes(picked, prefs.time, Date.now());
    s.timeBucket = timeBuckets;
    setTimeTally(tallyTimeBuckets(timeBuckets));
    const communities = prefs.clusters.enabled
      ? detectCommunities(picked, renderedEdges)
      : { communityOf: new Map<string, number>(), communities: 0 };
    s.clusterMap = communities.communityOf;
    s.clusterTotal = communities.communities;
    setClusterCount(communities.communityOf.size > 0 ? communities.communities : 0);
    setInsights(
      computeInsights(picked, renderedEdges, {
        topN: prefs.insights.topN,
        edgeStatus: renderedStatus,
      }),
    );

    // #324 P1: node-search matches (label or vault-relative path, case-insensitive).
    const q = nodeQuery.trim().toLowerCase();
    s.nodeMatches = q
      ? new Set(
          picked
            .filter(
              (n) =>
                n.label.toLowerCase().includes(q) || n.id.toLowerCase().includes(q),
            )
            .map((n) => n.id),
        )
      : new Set<string>();

    // #324 P1: shortest-path trace over the rendered edges; null when unreachable.
    const pathEdgesForTrace = renderedEdges.map((e) => ({
      source: e.source,
      target: e.target,
      status: renderedStatus.get(edgeKey(e.source, e.target)),
    }));
    const nextPath =
      pathStart && pathEnd
        ? resolveGraphPath(pathEdgesForTrace, pathStart, pathEnd, { directed: pathDirected })
        : null;
    s.pathNodes = nextPath ? new Set(nextPath.nodes) : new Set<string>();
    s.pathEdges = nextPath ? new Set(nextPath.edges) : new Set<string>();
    setPathResult((prev) => (prev === nextPath ? prev : nextPath));

    // R276: circular-layout parameters for deterministic new-node placement.
    const nodeCount = picked.length;
    const maxDegree = nodeCount > 0 ? Math.max(...picked.map((n) => n.degree)) : 0;
    const baseRadius = Math.min(720, Math.max(160, 40 + Math.sqrt(nodeCount) * 12));

    // keep positions of surviving nodes across rebuilds
    const prev = new Map(s.nodes.map((n) => [n.id, n]));
    const nodes: SimNode[] = picked.map((n, i) => {
      const old = prev.get(n.id);
      if (old) {
        old.label = n.label;
        old.resolved = n.resolved;
        old.degree = n.degree;
        return old;
      }
      // Deterministic annulus init: golden-angle spacing + stable id hash for
      // radius/angle jitter, distributed between 0.55*base and base.
      const h = hashString(n.id);
      const angle = (i * GOLDEN_ANGLE + (h % 1000) / 1000 * Math.PI * 2) % (Math.PI * 2);
      const dist = baseRadius * (0.55 + 0.45 * ((h % 1000000) / 1000000));
      return { ...n, x: Math.cos(angle) * dist, y: Math.sin(angle) * dist };
    });
    const partitioned = partitionIncludeEdges(renderedEdges, includeKeys);
    const asLink = (e: (typeof renderedEdges)[number], include?: boolean): SimLink => ({
      source: e.source,
      target: e.target,
      kind: e.kind,
      status: renderedStatus.get(edgeKey(e.source, e.target)),
      ...(include === true ? { include: true } : {}),
    });
    const links: SimLink[] = [
      ...partitioned.normal.map((e) => asLink(e)),
      ...partitioned.include.map((e) => asLink(e, true)),
    ];

    // #323 follow-up: nodes that entered after a mode / filter / display switch
    // slide in from the old cluster centroid instead of popping onto the annulus.
    // Survivors already kept their old positions above; the force layout eases
    // them to the new arrangement. Reduced motion lands them directly (startMigration).
    const migrationEntries: TweenEntry[] = [];
    if (prev.size > 0) {
      const entering = nodes.filter((n) => !prev.has(n.id));
      const from = centroid([...prev.values()]);
      for (const n of entering) {
        const toX = n.x ?? 0;
        const toY = n.y ?? 0;
        n.x = from.x;
        n.y = from.y;
        migrationEntries.push({ node: n, fromX: from.x, fromY: from.y, toX, toY });
      }
    }

    s.sim?.stop();
    let sim: Simulation<SimNode, SimLink> | null = null;
    if (nodes.length > 0) {
      // R78: forces read the live prefs (so a fresh build uses the latest slider
      // values); applyForces() pokes the same three forces in place on change.
      const f = s.prefs.forces;
      // simulation runs over the RENDERED subset only
      sim = forceSimulation<SimNode>(nodes)
        .force(
          "link",
          forceLink<SimNode, SimLink>(links)
            .id((d) => d.id)
            .distance(f.linkDistance)
            .strength(f.linkForce),
        )
        .force("charge", forceManyBody<SimNode>().strength(-f.repel).distanceMax(420))
        .force("center", forceCenter(0, 0).strength(f.center))
        .force(
          "circle",
          prefs.mode === "global"
            ? forceRadial<SimNode>((d) => circleTargetRadius(d, nodeCount, maxDegree)).strength(f.circle)
            : null,
        )
        .force("collide", forceCollide<SimNode>((d) => nodeRadius(d, s.prefs.display.nodeSize) + 5))
        .alpha(prev.size > 0 ? 0.45 : 1)
        .alphaDecay(0.03);
      sim.on("tick", requestDraw);
      let settled = false;
      sim.on("end", () => {
        if (settled) return; // drag reheats fire "end" again — settle is per rebuild
        settled = true;
        perfMark("graphSettleMs", performance.now() - buildStart);
        // #256: exactly one eased fit on the settled bounds (also covers local
        // re-anchor — no pre-fit on the still-expanding neighborhood).
        // a draw either way: the settle-phase label suppression needs one
        // cool frame to bring the labels back
        if (autoFitRef.current && !interactedRef.current) autoFitToView();
        else requestDraw();
      });
    }

    s.nodes = nodes;
    s.links = links;
    s.adjacency = buildAdjacency(renderedEdges);
    s.sim = sim;
    s.anchorNode = anchorId !== null ? nodes.find((n) => n.id === anchorId) ?? null : null;
    if (s.hovered && !nodes.includes(s.hovered)) s.hovered = null;
    if (s.focused && !nodes.includes(s.focused)) s.focused = null;
    if (edgeDetailRef.current && !links.includes(edgeDetailRef.current)) setEdgeDetail(null);
    startMigration(migrationEntries);
    setInfo({
      nodes: nodes.length,
      edges: links.length,
      totalNodes,
      capped,
      localEmpty,
      effectiveEdges,
      brokenEdges,
      unresolvedEdges,
      internalEdges: 0,
      folderMaxDepth: 1,
      breadcrumb: [{ id: ROOT_FOLDER_ID, label: "Root" }],
      searchMatches: s.nodeMatches.size,
    });
    // re-anchor gets its single auto-fit at settle (armed at rebuild start),
    // avoiding the pre-fit → settle-fit double jump (#256).
    requestDraw();
  }, [
    app,
    requestDraw,
    cancelCameraTween,
    autoFitToView,
    startTween,
    cancelTween,
    startMigration,
    prefs.mode,
    prefs.depth,
    prefs.outgoing,
    prefs.incoming,
    prefs.neighborLinks,
    prefs.folderDepth,
    prefs.folderInternal,
    prefs.folderHideEmpty,
    prefs.folderHidePseudo,
    prefs.showAll,
    prefs.filters.orphans,
    prefs.filters.existingOnly,
    prefs.filters.statusFilter,
    prefs.filters.degreeFilter,
    prefs.display.tags,
    prefs.display.attachments,
    prefs.includeEdges,
    prefs.time.mode,
    prefs.time.recentDays,
    prefs.clusters.enabled,
    prefs.insights.topN,
    excluded,
    report,
    anchor,
    nodeQuery,
    pathStart,
    pathEnd,
    pathDirected,
    hiddenBump,
    anchorOverrideId,
  ]);

  useEffect(() => {
    const delay = firstBuild.current ? 0 : 250; // debounce bursts of edits / anchor hops
    firstBuild.current = false;
    const timer = window.setTimeout(rebuild, delay);
    return () => window.clearTimeout(timer);
  }, [rev, rebuild]);

  // stop the simulation on unmount
  useEffect(() => {
    const s = stateRef.current;
    return () => {
      s.sim?.stop();
    };
  }, []);

  /* ---------- node click → open / create ---------- */

  const openNode = useCallback(
    (node: SimNode) => {
      // Folder containers (and the pseudo bucket) are not files — opening one would
      // spawn a phantom tab; locate / reveal happen through their own gestures.
      if (node.nodeKind === "folder") return;
      // R99: a tag node is NOT a file — clicking it searches the tag (mirrors the Tags
      // pane / Obsidian), never openFile("tag:…") which would spawn a broken phantom tab
      if (node.id.startsWith(TAG_PREFIX)) {
        app.workspace.requestSearch(node.label);
        return;
      }
      // R101: an attachment node IS a real file — strip the `attachment:` prefix and open
      // the actual vault path (NOT openFile("attachment:…"), which would phantom-tab). The
      // id suffix is the resolveAttachment-verified path, so the file always exists.
      if (node.id.startsWith(ATTACHMENT_PREFIX)) {
        app.workspace.openFile(node.id.slice(ATTACHMENT_PREFIX.length));
        return;
      }
      if (node.resolved) {
        app.workspace.openFile(node.id);
        return;
      }
      void createNewNote(app.vault, node.label, app.workspace.getActiveFile()).then(
        (path) => app.workspace.openFile(path),
        (err) => console.error("[graph] failed to create note", err),
      );
    },
    [app],
  );

  /* ---------- #324 P1: context-menu actions + node search + shortest path ---------- */

  /** Real vault-relative path for a node; `null` for tag nodes (no file on disk). */
  const realNodePath = (node: SimNode): string | null => {
    if (node.id.startsWith(TAG_PREFIX)) return null;
    if (node.id.startsWith(ATTACHMENT_PREFIX)) return node.id.slice(ATTACHMENT_PREFIX.length);
    return node.id;
  };

  const copyText = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (err) {
      console.error("[graph] copy to clipboard failed", err);
    }
  }, []);

  /** Absolute local path for a vault-relative note (desktop only; null in browser). */
  const localAbsolutePath = (rel: string): string | null => {
    const root = app.vault.getVaultPath();
    if (!root) return null;
    return toAbsolutePath(root, rel);
  };

  const openNodeInNewTab = useCallback(
    (node: SimNode) => {
      const rel = realNodePath(node);
      if (!rel) {
        openNode(node); // tag → search; unresolved ghost → create flow
        return;
      }
      app.workspace.openFile(rel, { newTab: true });
    },
    [app, openNode],
  );

  /** Anchor the local graph to this note (session-only; not persisted). */
  const setLocalCenter = useCallback(
    (node: SimNode) => {
      const rel = realNodePath(node);
      if (!rel || !node.resolved) return;
      stateRef.current.anchorOverride = rel;
      setAnchorOverrideId(rel);
      setPrefs((p) => (p.mode === "local" ? p : { ...p, mode: "local" }));
      setContextMenu(null);
    },
    [app],
  );

  const copyVaultPath = useCallback(
    (node: SimNode) => {
      const rel = realNodePath(node);
      if (rel) void copyText(rel);
    },
    [copyText],
  );

  const copyLocalPath = useCallback(
    (node: SimNode) => {
      const rel = realNodePath(node);
      if (!rel) return;
      const abs = localAbsolutePath(rel);
      if (abs) void copyText(abs);
    },
    [app, copyText],
  );

  const revealNode = useCallback(
    (node: SimNode) => {
      const rel = realNodePath(node);
      if (!rel) return;
      const root = app.vault.getVaultPath();
      if (root) void revealInSystem(root, rel);
    },
    [app],
  );

  const hideNode = useCallback((node: SimNode) => {
    const s = stateRef.current;
    s.hiddenNodes.add(node.id);
    // drop any trace that referenced the hidden node
    s.pathNodes = new Set();
    s.pathEdges = new Set();
    setPathResult(null);
    setContextMenu(null);
    setHiddenBump((b) => b + 1);
  }, []);

  const unhideAll = useCallback(() => {
    const s = stateRef.current;
    s.hiddenNodes = new Set();
    setHiddenBump((b) => b + 1);
  }, []);

  /** Visible nodes offered to the path-picker selects (label + vault-relative id). */
  const pathPickerNodes = stateRef.current.nodes.map((n) => ({ id: n.id, label: n.label }));
  const labelOfNode = (id: string) => pathPickerNodes.find((n) => n.id === id)?.label ?? id;

  const searchQueryText = nodeQuery.trim().toLowerCase();
  const searchResults = searchQueryText
    ? pathPickerNodes.filter(
        (n) => n.label.toLowerCase().includes(searchQueryText) || n.id.toLowerCase().includes(searchQueryText),
      )
    : [];

  const clearPath = useCallback(() => {
    setPathStart("");
    setPathEnd("");
    stateRef.current.pathNodes = new Set();
    stateRef.current.pathEdges = new Set();
    setPathResult(null);
  }, []);

  /* ---------- folder-mode interactions ---------- */

  /** Unfold / fold a folder node: swap its children in or out of the same graph. */
  const toggleFolder = useCallback(
    (folderId: string) => {
      if (!folderId || folderId === PSEUDO_FOLDER_ID) return; // root / pseudo have no toggle
      const s = stateRef.current;
      const next = new Set(s.expanded);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      s.expanded = next;
      pendingTweenRef.current = { folderKey: folderId };
      rebuild();
    },
    [rebuild],
  );

  /** Single-click a folder: locate / highlight it (does not open a note). */
  const selectFolder = useCallback(
    (node: SimNode) => {
      if (node.pseudo) return; // pseudo bucket has no directory to locate
      const s = stateRef.current;
      s.selectedFolder = node;
      requestDraw();
    },
    [requestDraw],
  );

  /** Reveal a folder in the explorer tree (right-click menu entry). */
  const revealFolderById = useCallback(
    (folderId: string) => {
      if (!folderId || folderId === PSEUDO_FOLDER_ID) return;
      app.workspace.requestRevealInExplorer(folderId);
    },
    [app],
  );

  /** Compatibility helper for the node-based reveal path. */
  const revealFolder = useCallback(
    (node: SimNode) => {
      if (node.pseudo) return; // pseudo bucket is not an on-disk directory
      if (node.folderId) revealFolderById(node.folderId);
    },
    [revealFolderById],
  );

  /** #271: double-click a folder → enter its directory subgraph; breadcrumb returns. */
  const focusFolder = useCallback(
    (folderId: string) => {
      const s = stateRef.current;
      if (folderId === ROOT_FOLDER_ID) {
        s.focusRoot = ROOT_FOLDER_ID;
      } else {
        const g = s.folderGraph;
        if (!g || !folderId || folderId === PSEUDO_FOLDER_ID || !g.folders.has(folderId)) return;
        s.focusRoot = folderId;
      }
      s.expanded = new Set();
      s.selectedFolder = null;
      s.searchQuery = "";
      s.matchedFolders = new Set();
      setSearchQuery("");
      setContextMenu(null);
      setEdgeTip(null);
      pendingTweenRef.current = { folderKey: s.focusRoot };
      // rebuild() arms the single settle auto-fit (#256 / #272 parity).
      rebuild();
    },
    [rebuild],
  );

  /** #271: toolbar hierarchy controls — collapse all / expand to depth N / expand all. */
  const setFolderDepth = useCallback(
    (depth: number) => {
      const s = stateRef.current;
      const g = s.folderGraph;
      const d = Math.max(1, Math.min(FOLDER_DEPTH_MAX, depth));
      if (g) s.expanded = expandToDepth(g, d, s.focusRoot);
      pendingTweenRef.current = { folderKey: s.focusRoot };
      if (prefs.folderDepth === d) rebuild();
      else setPrefs((p) => ({ ...p, folderDepth: d }));
    },
    [prefs.folderDepth, rebuild],
  );

  const collapseAllFolders = useCallback(() => {
    const s = stateRef.current;
    s.expanded = new Set();
    pendingTweenRef.current = { folderKey: s.focusRoot };
    setContextMenu(null);
    rebuild();
  }, [rebuild]);

  const setFolderSearch = useCallback(
    (q: string) => {
      const s = stateRef.current;
      s.searchQuery = q;
      s.matchedFolders = s.folderGraph ? matchingFolders(s.folderGraph, q) : new Set();
      setSearchQuery(q);
      setInfo((prev) => ({ ...prev, searchMatches: s.matchedFolders.size }));
      requestDraw();
    },
    [requestDraw],
  );

  // R99 probe: route a click to a node by id (canvas has no DOM nodes to click in E2E),
  // so the tag-node click path (search, never openFile) is testable. Browser-E2E only.
  useEffect(() => {
    const g = globalThis as unknown as { __geodeGraphClickNode?: (id: string) => boolean };
    g.__geodeGraphClickNode = (id) => {
      const n = stateRef.current.nodes.find((x) => x.id === id);
      if (!n) return false;
      openNode(n);
      return true;
    };
    return () => {
      delete g.__geodeGraphClickNode;
    };
  }, [openNode]);

  // #324 P1: CPU global/local probe — open the doc context menu by node id and
  // read the rendered node/edge/path state (canvas has no DOM nodes in tests).
  useEffect(() => {
    const g = globalThis as unknown as {
      __geodeGraphCpuMenu?: (id: string) => void;
      __geodeGraphCpuState?: () => Record<string, unknown>;
      __geodeGraphNodeSearch?: (q: string) => void;
      __geodeGraphPathStart?: (id: string) => void;
      __geodeGraphPathEnd?: (id: string) => void;
      __geodeGraphPathDirected?: (b: boolean) => void;
      __geodeGraphPathClear?: () => void;
      __geodeGraphCpuFilter?: (key: string, value: string) => void;
      __geodeGraphCluster?: (enabled: boolean) => void;
      __geodeGraphTime?: (mode: GraphTimeMode, recentDays?: number) => void;
    };
    g.__geodeGraphCpuMenu = (id: string) => {
      const node = stateRef.current.nodes.find((n) => n.id === id);
      if (!node) return;
      setEdgeTip(null);
      setContextMenu({
        sx: 0,
        sy: 0,
        nodeId: node.id,
        folderId: node.folderId ?? "",
        label: node.label,
        isFolder: false,
        resolved: node.resolved,
      });
    };
    g.__geodeGraphCpuState = () => ({
      nodes: stateRef.current.nodes.map((n) => ({
        id: n.id,
        label: n.label,
        resolved: n.resolved,
      })),
      links: stateRef.current.links.map((l) => ({
        source: typeof l.source === "object" ? l.source.id : l.source,
        target: typeof l.target === "object" ? l.target.id : l.target,
        status: l.status,
      })),
      path: pathResult ? { nodes: pathResult.nodes, edges: pathResult.edges } : null,
      hidden: stateRef.current.hiddenNodes.size,
      matches: [...stateRef.current.nodeMatches],
      mode: prefs.mode,
      anchor: stateRef.current.anchorOverride,
      clusters: clusterCount,
      time: prefs.time.mode,
      timeTally,
      insights: insights
        ? {
            totalNotes: insights.totalNotes,
            topDegree: insights.topDegree.map((n) => ({ id: n.id, label: n.label, degree: n.degree })),
            broken: insights.broken.length,
            orphans: insights.orphans.length,
            folders: insights.folders.map((b) => ({ label: b.label, count: b.count })),
            tags: insights.tags.map((b) => ({ label: b.label, count: b.count })),
          }
        : null,
    });
    g.__geodeGraphNodeSearch = (q: string) => setNodeQuery(q);
    g.__geodeGraphPathStart = (id: string) => setPathStart(id);
    g.__geodeGraphPathEnd = (id: string) => setPathEnd(id);
    g.__geodeGraphPathDirected = (b: boolean) => setPathDirected(b);
    g.__geodeGraphPathClear = () => {
      setPathStart("");
      setPathEnd("");
      stateRef.current.pathNodes = new Set();
      stateRef.current.pathEdges = new Set();
      setPathResult(null);
    };
    g.__geodeGraphCpuFilter = (key, value) =>
      setPrefs((p) => ({ ...p, filters: { ...p.filters, [key]: value } }));
    g.__geodeGraphCluster = (enabled) => setClusters(enabled);
    g.__geodeGraphTime = (mode, recentDays) => {
      if (prefs.mode === "folder") return;
      setTimeMode(mode);
      if (recentDays !== undefined) setRecentDays(recentDays);
    };
    return () => {
      delete g.__geodeGraphCpuMenu;
      delete g.__geodeGraphCpuState;
      delete g.__geodeGraphNodeSearch;
      delete g.__geodeGraphPathStart;
      delete g.__geodeGraphPathEnd;
      delete g.__geodeGraphPathDirected;
      delete g.__geodeGraphPathClear;
      delete g.__geodeGraphCpuFilter;
      delete g.__geodeGraphCluster;
      delete g.__geodeGraphTime;
    };
  }, [pathResult, prefs, clusterCount, timeTally, insights]);

  // #324 P2: rules / snapshots / export probes for CDP + component tests.
  useEffect(() => {
    const g = globalThis as unknown as {
      __geodeGraphRules?: () => GraphGroupRule[];
      __geodeGraphAddRule?: (kind: GroupRuleKind) => void;
      __geodeGraphToggleRule?: (id: string, enabled: boolean) => void;
      __geodeGraphMoveRule?: (id: string, dir: -1 | 1) => void;
      __geodeGraphRemoveRule?: (id: string) => void;
      __geodeGraphResetRules?: () => void;
      __geodeGraphSnapshots?: () => GraphSnapshot[];
      __geodeGraphSaveSnapshot?: (name: string) => void;
      __geodeGraphRestoreSnapshot?: (id: string) => void;
      __geodeGraphDeleteSnapshot?: (id: string) => void;
      __geodeGraphExport?: (format: "svg" | "png" | "json") => Record<string, unknown>;
    };
    g.__geodeGraphRules = () => prefs.groupRules;
    g.__geodeGraphAddRule = (kind) => addPresetRule(kind);
    g.__geodeGraphToggleRule = (id, enabled) => toggleRuleById(id, enabled);
    g.__geodeGraphMoveRule = (id, dir) => moveRuleById(id, dir);
    g.__geodeGraphRemoveRule = (id) => removeRuleById(id);
    g.__geodeGraphResetRules = () => resetRules();
    g.__geodeGraphSnapshots = () => snapshots;
    g.__geodeGraphSaveSnapshot = (name) => {
      const res = createSnapshot(snapshots, name, prefs);
      setSnapshots(res.list);
    };
    g.__geodeGraphRestoreSnapshot = (id) => restoreSnapshot(id);
    g.__geodeGraphDeleteSnapshot = (id) => removeSnapshotById(id);
    g.__geodeGraphExport = (format) => {
      const graph = buildVisibleGraph();
      if (format === "json") {
        return {
          nodes: graph.meta.nodeCount,
          edges: graph.meta.edgeCount,
          json: exportAdjacencyJson(graph),
        };
      }
      if (format === "svg") {
        return {
          nodes: graph.meta.nodeCount,
          edges: graph.meta.edgeCount,
          svg: exportSvg(graph),
        };
      }
      const canvas = document.createElement("canvas");
      renderGraphToCanvas(canvas, graph);
      return {
        nodes: graph.meta.nodeCount,
        edges: graph.meta.edgeCount,
        png: true,
        width: canvas.width,
        height: canvas.height,
      };
    };
    return () => {
      delete g.__geodeGraphRules;
      delete g.__geodeGraphAddRule;
      delete g.__geodeGraphToggleRule;
      delete g.__geodeGraphMoveRule;
      delete g.__geodeGraphRemoveRule;
      delete g.__geodeGraphResetRules;
      delete g.__geodeGraphSnapshots;
      delete g.__geodeGraphSaveSnapshot;
      delete g.__geodeGraphRestoreSnapshot;
      delete g.__geodeGraphDeleteSnapshot;
      delete g.__geodeGraphExport;
    };
  }, [prefs, snapshots]);

  // Folder-mode probe: read the LOD folder/doc set + selection, and drive the
  // hierarchy/navigation controls by id (canvas has no DOM folders in tests).
  useEffect(() => {
    const g = globalThis as unknown as {
      __geodeFolderGraph?: () => Record<string, unknown> | null;
      __geodeFolderToggle?: (folderId: string) => void;
      __geodeFolderSelect?: (folderId: string) => void;
      __geodeFolderReveal?: (folderId: string) => void;
      __geodeFolderFocus?: (folderId: string) => void;
      __geodeFolderCollapseAll?: () => void;
      __geodeFolderExpandAll?: () => void;
      __geodeFolderExpandTo?: (depth: number) => void;
      __geodeFolderSearch?: (query: string) => void;
      __geodeFolderContextMenu?: (folderId: string) => void;
    };
    g.__geodeFolderGraph = () => {
      const s = stateRef.current;
      if (!s.folderGraph || !s.visibility) return null;
      const nodeSize = s.prefs.display.nodeSize;
      const nodes = s.nodes.map((n) => {
        const isFolder = n.nodeKind === "folder";
        const badge = isFolder && hasToggle(n) ? toggleBadge(n, nodeSize, s.transform.k) : null;
        return {
          id: n.id,
          folderId: n.folderId ?? null,
          nodeKind: n.nodeKind ?? "doc",
          pseudo: !!n.pseudo,
          expanded: !!n.expanded,
          docCount: n.docCount ?? 0,
          childCount: n.childCount ?? 0,
          badge: isFolder && !n.pseudo ? `${n.docCount ?? 0} / ${n.childCount ?? 0}` : null,
          band: n.band ?? null,
          x: n.x ?? 0,
          y: n.y ?? 0,
          r: drawRadius(n, s.prefs.mode, nodeSize),
          toggleX: badge?.x ?? null,
          toggleY: badge?.y ?? null,
          toggleR: badge?.r ?? null,
        };
      });
      const linkId = (x: unknown) => (typeof x === "object" && x !== null ? (x as SimNode).id : String(x));
      const links = s.links.map((l) => ({
        source: linkId(l.source),
        target: linkId(l.target),
        status: l.status ?? "resolved",
        linkKind: l.linkKind ?? "doc",
        count: l.count ?? 1,
        statusCounts: l.detail?.statusCounts ?? null,
        refs: l.detail?.refs ?? null,
      }));
      return {
        mode: prefs.mode,
        folders: [...s.visibility.visibleFolders],
        docs: [...s.visibility.visibleDocs],
        selected: s.selectedFolder?.folderId ?? null,
        expanded: [...s.expanded],
        focusRoot: s.focusRoot,
        breadcrumb: folderPathSegments(s.folderGraph, s.focusRoot),
        searchQuery: s.searchQuery,
        matched: [...s.matchedFolders],
        focused: s.focused?.id ?? null,
        migrating: s.migration !== null,
        edgeDetail: (() => {
          const ed = edgeDetailRef.current;
          if (!ed || !ed.detail) return null;
          return {
            source: typeof ed.source === "object" ? ed.source.label : String(ed.source),
            target: typeof ed.target === "object" ? ed.target.label : String(ed.target),
            count: ed.detail.refs.length,
            statusCounts: ed.detail.statusCounts,
            refs: ed.detail.refs.map((r) => ({
              source: r.source,
              target: r.resolvedTarget ?? r.target,
              status: r.status,
            })),
          };
        })(),
        tweening: s.tween !== null,
        rendered: s.nodes.length,
        totalNodes: s.totalNodes,
        capped: s.capped,
        transform: { ...s.transform },
        nodes,
        links,
        /** contract: the fold transition is a short 200–300 ms slide */
        tweenMs: TWEEN_MS,
        tween: s.tween
          ? {
              entering: s.tween.entering.map((m) => ({
                id: m.node.id,
                fromX: m.fromX,
                fromY: m.fromY,
                toX: m.toX,
                toY: m.toY,
              })),
              leaving: s.tween.leaving.map((m) => m.node.id),
            }
          : null,
        rebuildMs: (globalThis as { __geodePerf?: Record<string, number> }).__geodePerf?.graphRebuildMs ?? null,
        settleMs: (globalThis as { __geodePerf?: Record<string, number> }).__geodePerf?.graphSettleMs ?? null,
        tweenRanMs: (globalThis as { __geodePerf?: Record<string, number> }).__geodePerf?.graphTweenMs ?? null,
      };
    };
    g.__geodeFolderToggle = (folderId: string) => toggleFolder(folderId);
    g.__geodeFolderSelect = (folderId: string) => {
      const node = stateRef.current.nodes.find((n) => n.folderId === folderId);
      if (node) selectFolder(node);
    };
    g.__geodeFolderReveal = (folderId: string) => {
      const node = stateRef.current.nodes.find((n) => n.folderId === folderId);
      if (node) revealFolder(node);
      else revealFolderById(folderId);
    };
    g.__geodeFolderFocus = (folderId: string) => focusFolder(folderId);
    g.__geodeFolderCollapseAll = () => collapseAllFolders();
    g.__geodeFolderExpandAll = () => setFolderDepth(FOLDER_DEPTH_MAX);
    g.__geodeFolderExpandTo = (depth: number) => setFolderDepth(depth);
    g.__geodeFolderSearch = (query: string) => setFolderSearch(query);
    g.__geodeFolderContextMenu = (folderId: string) => {
      const node = stateRef.current.nodes.find((n) => n.folderId === folderId);
      if (node && !node.pseudo) {
        setContextMenu({
          sx: 0,
          sy: 0,
          nodeId: node.id,
          folderId,
          label: node.label,
          isFolder: node.nodeKind === "folder",
          resolved: node.resolved,
        });
      }
    };
    return () => {
      delete g.__geodeFolderGraph;
      delete g.__geodeFolderToggle;
      delete g.__geodeFolderSelect;
      delete g.__geodeFolderReveal;
      delete g.__geodeFolderFocus;
      delete g.__geodeFolderCollapseAll;
      delete g.__geodeFolderExpandAll;
      delete g.__geodeFolderExpandTo;
      delete g.__geodeFolderSearch;
      delete g.__geodeFolderContextMenu;
    };
  }, [
    prefs.mode,
    toggleFolder,
    selectFolder,
    revealFolder,
    revealFolderById,
    focusFolder,
    collapseAllFolders,
    setFolderDepth,
    setFolderSearch,
  ]);

  // R276 probe: read-only layout metrics for the E2E aspect-ratio / radius assertions.
  useEffect(() => {
    const g = globalThis as unknown as {
      __geodeGraphLayoutStats?: () => Record<string, unknown> | null;
    };
    g.__geodeGraphLayoutStats = () => {
      const s = stateRef.current;
      const nodes = s.nodes;
      if (nodes.length === 0) return null;
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      let maxDegree = 0;
      for (const n of nodes) {
        const r = nodeRadius(n, s.prefs.display.nodeSize);
        const x = n.x ?? 0;
        const y = n.y ?? 0;
        if (x - r < minX) minX = x - r;
        if (y - r < minY) minY = y - r;
        if (x + r > maxX) maxX = x + r;
        if (y + r > maxY) maxY = y + r;
        if (n.degree > maxDegree) maxDegree = n.degree;
      }
      // per-node radii sorted ascending; derive the quantiles from the same array
      const nodeRadii = nodes
        .map((n) => ({ id: n.id, degree: n.degree, x: n.x ?? 0, y: n.y ?? 0, radius: Math.hypot(n.x ?? 0, n.y ?? 0) }))
        .sort((a, b) => a.radius - b.radius);
      const radii = nodeRadii.map((n) => n.radius);
      const medianRadius = radii[Math.floor(radii.length / 2)];
      const meanRadius = radii.reduce((a, b) => a + b, 0) / radii.length;
      const p25 = radii[Math.floor(radii.length * 0.25)];
      const p75 = radii[Math.floor(radii.length * 0.75)];
      // deterministic positions hash (xor-folded sum of rounded coords)
      let positionsHash = 0;
      for (const n of nodes) {
        positionsHash = Math.imul(positionsHash ^ ((Math.round((n.x ?? 0) * 100) + 0x9e3779b9) >>> 0), 0x85ebca77);
        positionsHash = Math.imul(positionsHash ^ ((Math.round((n.y ?? 0) * 100) + 0x9e3779b9) >>> 0), 0xc2b2ae3d);
      }
      return {
        nodeCount: nodes.length,
        width: maxX - minX,
        height: maxY - minY,
        aspectRatio: maxY > minY ? (maxX - minX) / (maxY - minY) : 1,
        maxDegree,
        medianRadius,
        meanRadius,
        p25Radius: p25,
        p75Radius: p75,
        positionsHash: positionsHash >>> 0,
        nodes: nodeRadii,
      };
    };
    return () => {
      delete g.__geodeGraphLayoutStats;
    };
  }, []);

  // #256 read-only camera probe for view-level regression tests / E2E sampling.
  useEffect(() => {
    const g = globalThis as unknown as {
      __geodeGraphCamera?: () => Record<string, unknown>;
    };
    g.__geodeGraphCamera = () => ({
      transform: { ...stateRef.current.transform },
      fitCount: fitCountRef.current,
      autoFitCount: autoFitCountRef.current,
      tweening: cameraTweenRef.current !== null,
      reducedMotion: prefersReducedMotion(),
      tweenMs: FIT_EASE_MS,
    });
    return () => {
      delete g.__geodeGraphCamera;
    };
  }, []);

  // #323 read-only interaction probe: drag state, focus target, eased level and
  // sim warm target for component tests / E2E sampling.
  useEffect(() => {
    const g = globalThis as unknown as {
      __geodeGraphInteraction?: () => Record<string, unknown>;
    };
    g.__geodeGraphInteraction = () => {
      const s = stateRef.current;
      const focus = s.hovered ?? s.dragNode ?? s.selectedFolder ?? s.focused;
      const neighbors = focus ? [...(s.adjacency.get(focus.id) ?? [])] : [];
      return {
        dragging: s.dragNode !== null,
        focusId: focus?.id ?? null,
        focused: s.focused?.id ?? null,
        migrating: s.migration !== null,
        focusAlpha: s.focusAlpha,
        neighbors,
        alphaTarget: s.sim ? Number(s.sim.alphaTarget()) : null,
        repel: s.prefs.forces.repel,
        linkDistance: s.prefs.forces.linkDistance,
      };
    };
    return () => {
      delete g.__geodeGraphInteraction;
    };
  }, []);

  /* ---------- pointer + wheel interactions ---------- */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const localPoint = (e: MouseEvent): [number, number] => {
      const rect = canvas.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top];
    };

    /** Hover detail for a representative edge (tooltip + canvas highlight). */
    const updateEdgeTip = (hit: SimLink | null, sx: number, sy: number) => {
      const s = stateRef.current;
      if (s.hoveredEdge !== hit) {
        s.hoveredEdge = hit;
        requestDraw();
      }
      if (!hit || !hit.detail) {
        setEdgeTip((prev) => (prev === null ? prev : null));
        return;
      }
      const d = hit.detail;
      const a = hit.source;
      const b = hit.target;
      if (typeof a !== "object" || typeof b !== "object") return;
      const key = `${a.id}\u0000${b.id}\u0000${hit.status}\u0000${hit.count}`;
      setEdgeTip((prev) =>
        prev && prev.key === key && Math.abs(prev.sx - sx) < 6 && Math.abs(prev.sy - sy) < 6
          ? prev
          : {
              key,
              sx,
              sy,
              source: a.label,
              target: b.label,
              count: d.count,
              internal: hit.linkKind === "internal",
              statusCounts: d.statusCounts,
              refs: d.refs,
            },
      );
    };

    /** #323: after a dragged node is released, keep the sim gently warm for a
     *  short settle so neighbours ease back; the node's residual velocity keeps
     *  its inertia, then the sim cools to alphaTarget 0 (no long jitter). */
    const coolSimAfterRelease = () => {
      if (releaseTimerRef.current !== null) {
        window.clearTimeout(releaseTimerRef.current);
        releaseTimerRef.current = null;
      }
      const sim = stateRef.current.sim;
      if (!sim) return;
      sim.alphaTarget(0.12).restart();
      releaseTimerRef.current = window.setTimeout(() => {
        releaseTimerRef.current = null;
        stateRef.current.sim?.alphaTarget(0);
      }, RELEASE_SETTLE_MS);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      setContextMenu(null);
      cancelMigration(); // a manual gesture interrupts any layout migration
      const s = stateRef.current;
      const [sx, sy] = localPoint(e);
      const [gx, gy] = toGraph(s.transform, sx, sy);
      const node = pickNode(s, gx, gy);
      const badge = pickToggle(s, gx, gy);
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* pointer already gone */
      }
      if (badge) {
        // +/− badge: independent hit area — no node pin / reheat
        s.drag = { kind: "collapse", node: badge, moved: false, startX: e.clientX, startY: e.clientY };
        canvas.style.cursor = "grabbing";
        return;
      }
      if (node) {
        // pin while dragging + reheat (never reheat the frozen sim of a tween).
        // #323: the dragged node stays the focus target so its direct neighbours
        // and incident edges stay lit while the pointer is down.
        node.fx = node.x;
        node.fy = node.y;
        s.drag = { kind: "node", node, moved: false, startX: e.clientX, startY: e.clientY };
        s.dragNode = node;
        if (releaseTimerRef.current !== null) {
          window.clearTimeout(releaseTimerRef.current);
          releaseTimerRef.current = null;
        }
        if (!s.tween) s.sim?.alphaTarget(0.3).restart();
        canvas.style.cursor = "grabbing";
      } else {
        s.drag = {
          kind: "pan",
          moved: false,
          startX: e.clientX,
          startY: e.clientY,
          origin: { ...s.transform },
        };
        canvas.style.cursor = "grabbing";
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const s = stateRef.current;
      const d = s.drag;
      if (d) {
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (Math.abs(dx) > CLICK_SLOP || Math.abs(dy) > CLICK_SLOP) d.moved = true;
        if (d.kind === "collapse") {
          // chevron drag: no node pin, no pan — only the moved flag matters
          return;
        }
        if (d.kind === "node") {
          const [sx, sy] = localPoint(e);
          const [gx, gy] = toGraph(s.transform, sx, sy);
          d.node.fx = gx;
          d.node.fy = gy;
        } else {
          if (d.moved) {
            interactedRef.current = true; // user pan suppresses auto-fit
            autoFitRef.current = false;
            cancelCameraTween();
          }
          s.transform.x = d.origin.x + dx;
          s.transform.y = d.origin.y + dy;
        }
        requestDraw();
        return;
      }
      // hover (a badge outside the circle still reads as its folder)
      const [sx, sy] = localPoint(e);
      const [gx, gy] = toGraph(s.transform, sx, sy);
      const node = pickNode(s, gx, gy) ?? pickToggle(s, gx, gy);
      canvas.style.cursor = node ? "pointer" : "grab";
      if (node !== s.hovered) {
        s.hovered = node;
        requestDraw();
      }
      // representative-edge tooltip (folder mode only, when not over a node)
      const hit = !node && s.prefs.mode === "folder" ? pickEdge(s, gx, gy) : null;
      updateEdgeTip(hit, sx, sy);
    };

    const onPointerUp = (e: PointerEvent) => {
      const s = stateRef.current;
      const d = s.drag;
      s.drag = null;
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {
        /* fine */
      }
      canvas.style.cursor = "grab";
      if (!d) return;
      if (d.kind === "collapse") {
        // release must still be on the badge: dragging off a toggle cancels it
        if (!d.moved && d.node.folderId) {
          const [sx, sy] = localPoint(e);
          const [gx, gy] = toGraph(s.transform, sx, sy);
          if (hitToggle(d.node, gx, gy, s.transform.k, s.prefs.display.nodeSize)) {
            toggleFolder(d.node.folderId);
          }
        }
      } else if (d.kind === "node") {
        s.dragNode = null;
        d.node.fx = null;
        d.node.fy = null;
        coolSimAfterRelease();
        if (!d.moved) {
          if (d.node.nodeKind === "folder") selectFolder(d.node);
          else openNode(d.node);
        }
      } else if (!d.moved) {
        // Empty-canvas click: a hit on a folder-mode representative edge opens
        // its drill-down detail panel (the hover tooltip stays read-only).
        const [sx, sy] = localPoint(e);
        const [gx, gy] = toGraph(s.transform, sx, sy);
        const hit = s.prefs.mode === "folder" ? pickEdge(s, gx, gy) : null;
        if (hit?.detail) setEdgeDetail(hit);
      }
      requestDraw();
    };

    const onPointerLeave = () => {
      const s = stateRef.current;
      if (s.drag) return; // pointer captured, keep dragging
      if (s.hovered) {
        s.hovered = null;
        requestDraw();
      }
      updateEdgeTip(null, 0, 0);
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const s = stateRef.current;
      const t = s.transform;
      const [mx, my] = localPoint(e);
      const factor = Math.exp(-e.deltaY * 0.0015);
      const k2 = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, t.k * factor));
      if (k2 === t.k) return;
      interactedRef.current = true; // user zoom suppresses auto-fit
      autoFitRef.current = false;
      cancelCameraTween();
      cancelMigration();
      // zoom toward the cursor
      t.x = mx - ((mx - t.x) / t.k) * k2;
      t.y = my - ((my - t.y) / t.k) * k2;
      t.k = k2;
      requestDraw();
    };

    const onDblClick = (e: MouseEvent) => {
      const s = stateRef.current;
      const [sx, sy] = localPoint(e);
      const [gx, gy] = toGraph(s.transform, sx, sy);
      const node = pickNode(s, gx, gy);
      // #271: double-click a folder enters that directory's subgraph; the +/−
      // badge owns its own hit area and the pseudo bucket has no directory.
      if (
        node?.nodeKind === "folder" &&
        !node.pseudo &&
        node.folderId &&
        !hitToggle(node, gx, gy, s.transform.k, s.prefs.display.nodeSize)
      ) {
        focusFolder(node.folderId);
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      const s = stateRef.current;
      const [sx, sy] = localPoint(e);
      const [gx, gy] = toGraph(s.transform, sx, sy);
      const node =
        s.prefs.mode === "folder"
          ? pickNode(s, gx, gy) ?? pickToggle(s, gx, gy)
          : pickNode(s, gx, gy);
      if (!node) return;
      if (s.prefs.mode === "folder") {
        const folderId = node.folderId;
        if (!folderId || folderId === PSEUDO_FOLDER_ID) return;
        e.preventDefault();
        setEdgeTip(null);
        setContextMenu({
          sx,
          sy,
          nodeId: node.id,
          folderId,
          label: node.label,
          isFolder: node.nodeKind === "folder",
          resolved: node.resolved,
        });
        return;
      }
      // CPU global/local modes: context menu on doc / aux nodes (never on empty canvas).
      e.preventDefault();
      setEdgeTip(null);
      setContextMenu({
        sx,
        sy,
        nodeId: node.id,
        folderId: node.folderId ?? "",
        label: node.label,
        isFolder: false,
        resolved: node.resolved,
      });
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener("pointerleave", onPointerLeave);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("dblclick", onDblClick);
    canvas.addEventListener("contextmenu", onContextMenu);
    return () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("dblclick", onDblClick);
      canvas.removeEventListener("contextmenu", onContextMenu);
      if (releaseTimerRef.current !== null) {
        window.clearTimeout(releaseTimerRef.current);
        releaseTimerRef.current = null;
      }
    };
  }, [cancelCameraTween, cancelMigration, requestDraw, openNode, selectFolder, revealFolder, toggleFolder, focusFolder]);

  /* ---------- keyboard navigation (#324) ---------- */

  // The canvas is one focusable element: arrows walk the visible node set by
  // projection, Tab / Shift+Tab step by stable id order, Enter activates, Esc
  // clears focus. Text inputs, settings controls and menu buttons own their
  // own shortcuts, so the handler bails on any editable/control target.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onKey = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const s = stateRef.current;
      if (e.key === "Escape") {
        s.focused = null;
        setEdgeDetail(null);
        setEdgeTip(null);
        setContextMenu(null);
        requestDraw();
        return;
      }
      const nodes = s.nodes;
      if (nodes.length === 0) return;
      let next: SimNode | null = null;
      if (
        e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight"
      ) {
        e.preventDefault();
        const dir: FocusDirection =
          e.key === "ArrowUp" ? "up" : e.key === "ArrowDown" ? "down" : e.key === "ArrowLeft" ? "left" : "right";
        next = (pickFocusDirection(nodes, s.focused, dir) as SimNode | null) ?? null;
      } else if (e.key === "Tab") {
        // WCAG 2.1.2: let Tab move focus out of the canvas at either end of
        // the node ring so keyboard users are not trapped inside the graph.
        const forward = !e.shiftKey;
        const step = (pickTabStep(nodes, s.focused, forward) as SimNode | null) ?? null;
        if (!step) return;
        e.preventDefault();
        next = step;
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (!s.focused) return;
        if (s.focused.nodeKind === "folder" && !s.focused.pseudo) selectFolder(s.focused);
        else openNode(s.focused);
        return;
      } else {
        return;
      }
      if (next) {
        s.focused = next;
        requestDraw();
      }
    };
    canvas.addEventListener("keydown", onKey);
    return () => canvas.removeEventListener("keydown", onKey);
  }, [requestDraw, openNode, selectFolder, setEdgeDetail, setEdgeTip, setContextMenu]);

  // dismiss the aggregated-edge detail panel on Escape even when focus sits on
  // the panel itself (the canvas keydown listener only sees canvas-focused keys).
  useEffect(() => {
    if (!edgeDetail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEdgeDetail(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [edgeDetail, setEdgeDetail]);

  // dismiss the folder right-click menu on Escape or a click elsewhere
  useEffect(() => {
    if (!contextMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const onClick = () => setContextMenu(null);
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, [contextMenu]);

  /* ---------- render ---------- */

  const setMode = (mode: "global" | "local" | "folder") =>
    setPrefs((p) => (p.mode === mode ? p : { ...p, mode }));

  /* ---------- R78: graph settings (forces + display) ---------- */
  // force change: poke the running sim in place + a gentle reheat (no rebuild →
  // layout stays continuous, Obsidian feel)
  const setForce = (key: keyof GraphForces, v: number) => {
    setPrefs((p) => ({ ...p, forces: { ...p.forces, [key]: v } }));
    const s = stateRef.current;
    s.prefs = { ...s.prefs, forces: { ...s.prefs.forces, [key]: v } };
    if (s.sim) {
      applyForces(s.sim, s.prefs.forces);
      s.sim.alpha(0.3).restart();
    }
  };
  // display change: no physics — just redraw with the new prefs
  const setDisplay = (key: keyof GraphPrefs["display"], v: number | boolean) => {
    setPrefs((p) => ({ ...p, display: { ...p.display, [key]: v } }));
    const s = stateRef.current;
    s.prefs = { ...s.prefs, display: { ...s.prefs.display, [key]: v } };
    requestDraw();
  };
  // R84 (㊵): filter change — alters the rendered node/edge SET, so it must
  // rebuild (prefs.filters.* is in rebuild's deps → the rebuild effect re-fires).
  const setFilter = (key: keyof GraphPrefs["filters"], v: boolean) => {
    setPrefs((p) => ({ ...p, filters: { ...p.filters, [key]: v } }));
  };
  // #324 P1: select-valued filter (status / degree) — alters the rendered set, so
  // it rebuilds through the prefs dependency (same as setFilter above).
  const setFilterValue = <K extends keyof GraphPrefs["filters"]>(
    key: K,
    v: GraphPrefs["filters"][K],
  ) => {
    setPrefs((p) => ({ ...p, filters: { ...p.filters, [key]: v } }));
  };
  // #449: community/time settings only apply to the CPU global/local model —
  // ignore writes in folder mode so prefs never drift from what is rendered.
  const setTimeMode = (mode: GraphTimeMode) => {
    if (prefs.mode === "folder") return;
    setPrefs((p) => ({ ...p, time: { ...p.time, mode } }));
  };
  const setRecentDays = (recentDays: number) => {
    if (prefs.mode === "folder") return;
    setPrefs((p) => ({ ...p, time: { ...p.time, recentDays } }));
  };
  const setClusters = (enabled: boolean) => {
    if (prefs.mode === "folder") return;
    setPrefs((p) => ({ ...p, clusters: { enabled } }));
  };
  const toggleInsightsPanel = () =>
    setPrefs((p) => ({ ...p, insights: { ...p.insights, collapsed: !p.insights.collapsed } }));
  const insightRow = (
    kind: string,
    index: number,
    id: string,
    label: string,
    meta: string,
  ) => {
    const openable = kind === "degree" || kind === "broken" || kind === "orphans";
    return (
    <div className="graph-insight-row" key={`${kind}-${id}`} data-testid={`graph-insight-${kind}-${index}`}>
      <button
        type="button"
        className="graph-insight-locate"
        title={id}
        onClick={() => centerOnNode(id)}
      >
        {label}
      </button>
      <span className="graph-insight-meta" data-testid={`graph-insight-${kind}-meta-${index}`}>
        {meta}
      </span>
      {openable && (
        <button
          type="button"
          className="graph-insight-open"
          aria-label={t("graph.menuOpen")}
          title={t("graph.menuOpen")}
          data-testid={`graph-insight-open-${kind}-${index}`}
          onClick={() => {
            const node = stateRef.current.nodes.find((x) => x.id === id);
            if (node) openNode(node);
          }}
        >
          <Icon name="external-link" size={11} />
        </button>
      )}
    </div>
    );
  };
  const applyPreset = (preset: GraphDensityPreset) => {
    setPrefs((p) => applyDensityPreset(p, preset));
    const s = stateRef.current;
    const next = applyDensityPreset(s.prefs, preset);
    s.prefs = next;
    if (s.sim) {
      applyForces(s.sim, next.forces);
      s.sim.alpha(0.3).restart();
    }
    requestDraw();
  };

  const resetSettings = () => {
    setPrefs((p) => ({ ...p, forces: DEFAULT_PREFS.forces, display: DEFAULT_PREFS.display }));
    const s = stateRef.current;
    s.prefs = { ...s.prefs, forces: DEFAULT_PREFS.forces, display: DEFAULT_PREFS.display };
    if (s.sim) {
      applyForces(s.sim, s.prefs.forces);
      s.sim.alpha(0.3).restart();
    }
    requestDraw();
  };

  /* ---------- #324 P2: colour-group rules (preset + custom) ---------- */
  const setRules = (rules: GraphGroupRule[]) => {
    setPrefs((p) => ({ ...p, groupRules: rules }));
    const s = stateRef.current;
    s.prefs = { ...s.prefs, groupRules: rules };
    requestDraw();
  };
  const addPresetRule = (kind: GroupRuleKind) =>
    setRules(addRule(prefs.groupRules, makePresetRule(kind)));
  const patchRule = (id: string, patch: Partial<Omit<GraphGroupRule, "id">>) =>
    setRules(updateRule(prefs.groupRules, id, patch));
  const onRuleKindChange = (id: string, kind: GroupRuleKind) =>
    patchRule(id, { kind, query: kind === "status" ? "resolved" : "" });
  const toggleRuleById = (id: string, enabled: boolean) =>
    setRules(toggleRule(prefs.groupRules, id, enabled));
  const moveRuleById = (id: string, dir: -1 | 1) => setRules(moveRule(prefs.groupRules, id, dir));
  const removeRuleById = (id: string) => setRules(removeRule(prefs.groupRules, id));
  const resetRules = () => setRules(defaultRules());

  /* ---------- #324 P2: view snapshots (bookmarks) ---------- */
  const saveSnapshot = () => {
    const res = createSnapshot(snapshots, snapName, prefs);
    setSnapshots(res.list);
    if (!("error" in res)) setSnapName("");
  };
  const restoreSnapshot = (id: string) => {
    const snap = snapshots.find((x) => x.id === id);
    if (!snap) return;
    const next: GraphPrefs = { ...prefs, ...snap.prefs };
    setPrefs(next);
    const s = stateRef.current;
    s.prefs = next;
    requestDraw();
    // #440: prefs changes rebuild via the 250ms debounce; fitting now would
    // compute the bbox of the old layout and burn interactedRef/autoFitRef,
    // suppressing the new layout's settle auto-fit. Let settle fit it once.
  };
  const renameSnapshotById = (id: string) => {
    setSnapshots(renameSnapshot(snapshots, id, renameText));
    setRenamingId(null);
    setRenameText("");
  };
  const removeSnapshotById = (id: string) => setSnapshots(deleteSnapshot(snapshots, id));

  /* ---------- #324 P2: visible-subgraph export (SVG / PNG / JSON) ---------- */
  const buildVisibleGraph = () => buildExportGraph(stateRef.current.nodes, stateRef.current.links);
  const exportBaseName = () => `graph-${buildVisibleGraph().meta.nodeCount}-nodes`;
  const exportJson = () => {
    const g = buildVisibleGraph();
    downloadBlob(
      new Blob([exportAdjacencyJson(g)], { type: "application/json" }),
      `${safeFileName(exportBaseName(), "graph")}.json`,
    );
  };
  const exportSvgFile = () => {
    const g = buildVisibleGraph();
    downloadBlob(
      new Blob([exportSvg(g)], { type: "image/svg+xml" }),
      `${safeFileName(exportBaseName(), "graph")}.svg`,
    );
  };
  const exportPngFile = () => {
    const g = buildVisibleGraph();
    const canvas = document.createElement("canvas");
    renderGraphToCanvas(canvas, g);
    canvas.toBlob((blob) => {
      if (blob) downloadBlob(blob, `${safeFileName(exportBaseName(), "graph")}.png`);
    }, "image/png");
  };

  const slider = (
    testid: string,
    labelKey: Parameters<typeof t>[0],
    range: { min: number; max: number; step: number },
    value: number,
    onChange: (v: number) => void,
  ) => (
    <label className="graph-slider">
      <span className="graph-slider-row">
        <span className="graph-slider-label">{t(labelKey)}</span>
        <span className="graph-slider-value" data-testid={`${testid}-value`}>
          {formatSliderValue(value, range.step)}
        </span>
      </span>
      <input
        type="range"
        data-testid={testid}
        min={range.min}
        max={range.max}
        step={range.step}
        value={value}
        style={{ "--slider-fill": sliderFillPercent(value, range) } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );

  return (
    <div className="graph-view" data-testid="graph-view" ref={containerRef}>
      <canvas
        ref={canvasRef}
        className="graph-canvas"
        data-testid="graph-canvas"
        tabIndex={0}
        role="application"
        aria-label={t("graph.canvasAria")}
      />
      <div className="graph-toolbar" data-testid="graph-toolbar">
        <div className="graph-mode-toggle">
          <button
            type="button"
            className={prefs.mode === "global" ? "is-active" : ""}
            data-testid="graph-mode-global"
            onClick={() => setMode("global")}
          >
            {t("graph.global")}
          </button>
          <button
            type="button"
            className={prefs.mode === "local" ? "is-active" : ""}
            data-testid="graph-mode-local"
            onClick={() => setMode("local")}
          >
            {t("graph.local")}
          </button>
          <button
            type="button"
            className={prefs.mode === "folder" ? "is-active" : ""}
            data-testid="graph-mode-folder"
            onClick={() => setMode("folder")}
          >
            {t("graph.folder")}
          </button>
        </div>
        {prefs.mode === "local" && (
          <select
            className="graph-depth-select"
            data-testid="graph-depth"
            value={prefs.depth}
            onChange={(e) => setPrefs((p) => ({ ...p, depth: Number(e.target.value) }))}
          >
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {t("graph.depthLevel", { n: String(n) })}
              </option>
            ))}
          </select>
        )}
        {prefs.mode === "folder" && (
          <>
            <select
              className="graph-depth-select"
              data-testid="graph-folder-depth"
              title={t("graph.folderExpandTo", { n: String(prefs.folderDepth) })}
              value={prefs.folderDepth <= 5 ? prefs.folderDepth : info.folderMaxDepth}
              onChange={(e) => setFolderDepth(Number(e.target.value))}
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {t("graph.folderExpandTo", { n: String(n) })}
                </option>
              ))}
              {info.folderMaxDepth > 5 && (
                <option value={info.folderMaxDepth}>{t("graph.folderExpandAll")}</option>
              )}
            </select>
            <button
              type="button"
              className="graph-fit-btn"
              data-testid="graph-folder-collapse-all"
              onClick={() => collapseAllFolders()}
            >
              {t("graph.folderCollapseAll")}
            </button>
            <button
              type="button"
              className="graph-fit-btn"
              data-testid="graph-folder-expand-all"
              onClick={() => setFolderDepth(info.folderMaxDepth)}
            >
              {t("graph.folderExpandAll")}
            </button>
            <input
              type="search"
              className="graph-folder-search"
              data-testid="graph-folder-search"
              value={searchQuery}
              placeholder={t("graph.folderSearchPlaceholder")}
              aria-label={t("graph.folderSearchPlaceholder")}
              spellCheck={false}
              onChange={(e) => setFolderSearch(e.target.value)}
            />
          </>
        )}
        {prefs.mode !== "folder" && (
          <div className="graph-node-search" data-testid="graph-node-search-wrap">
            <input
              type="search"
              className="graph-folder-search"
              data-testid="graph-node-search"
              value={nodeQuery}
              placeholder={t("graph.nodeSearchPlaceholder")}
              aria-label={t("graph.nodeSearchAria")}
              spellCheck={false}
              onChange={(e) => setNodeQuery(e.target.value)}
            />
            {nodeQuery.trim() !== "" && (
              <div className="graph-node-search-results" data-testid="graph-node-search-results">
                {searchResults.slice(0, 8).map((n, i) => (
                  <div className="graph-node-search-row" key={n.id}>
                    <button
                      type="button"
                      data-testid={`graph-node-search-item-${i}`}
                      title={n.id}
                      onClick={() => centerOnNode(n.id)}
                    >
                      {n.label}
                    </button>
                    <button
                      type="button"
                      className="graph-node-search-open"
                      data-testid={`graph-node-search-open-${i}`}
                      aria-label={t("graph.menuOpen")}
                      title={t("graph.menuOpen")}
                      onClick={() => {
                        const node = stateRef.current.nodes.find((x) => x.id === n.id);
                        if (node) openNode(node);
                      }}
                    >
                      <Icon name="external-link" size={12} />
                    </button>
                  </div>
                ))}
                {searchResults.length === 0 && (
                  <div className="graph-node-search-empty">{t("graph.nodeSearchEmpty")}</div>
                )}
              </div>
            )}
          </div>
        )}
        <button
          type="button"
          className="graph-fit-btn"
          data-testid="graph-fit"
          onClick={fitToView}
          title={t("graph.fitTitle")}
        >
          {t("graph.fit")}
        </button>
        {graphAvailable && (
          <button
            type="button"
            className="graph-gpu-btn"
            data-testid="graph-open-gpu"
            onClick={() => app.workspace.openGpuGraph()}
            title={t("app.gpuOpenGpuView")}
          >
            {t("app.gpuOpenGpuView")}
          </button>
        )}
        <button
          type="button"
          className={"graph-settings-btn" + (settingsOpen ? " is-active" : "")}
          data-testid="graph-settings-toggle"
          onClick={() => setSettingsOpen((o) => !o)}
          title={t("graph.settings")}
          aria-pressed={settingsOpen}
        >
          <Icon name="settings" size={15} />
        </button>
      </div>
      {prefs.mode === "folder" && info.breadcrumb.length > 1 && (
        <div className="graph-breadcrumb" data-testid="graph-folder-breadcrumb">
          {info.breadcrumb.map((seg, i) => (
            <span className="graph-breadcrumb-seg" key={seg.id || "root"}>
              {i > 0 && <span className="graph-breadcrumb-sep">/</span>}
              <button
                type="button"
                data-testid={`graph-breadcrumb-${i}`}
                onClick={() => focusFolder(seg.id)}
              >
                {seg.id === ROOT_FOLDER_ID ? t("graph.folderRoot") : seg.label}
              </button>
            </span>
          ))}
        </div>
      )}
      {prefs.mode !== "folder" && (
        <div className="graph-path-panel" data-testid="graph-path-panel">
          <div className="graph-path-row">
            <label className="graph-path-field">
              <span>{t("graph.pathStart")}</span>
              <select
                data-testid="graph-path-start"
                value={pathStart}
                onChange={(e) => setPathStart(e.target.value)}
              >
                <option value="" />
                {pathPickerNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="graph-path-field">
              <span>{t("graph.pathEnd")}</span>
              <select
                data-testid="graph-path-end"
                value={pathEnd}
                onChange={(e) => setPathEnd(e.target.value)}
              >
                <option value="" />
                {pathPickerNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="graph-toggle" title={t("graph.pathDirected")}>
              <input
                type="checkbox"
                data-testid="graph-path-directed"
                checked={pathDirected}
                onChange={(e) => setPathDirected(e.target.checked)}
              />
              <span>{t("graph.pathDirected")}</span>
            </label>
            <button
              type="button"
              className="graph-fit-btn"
              data-testid="graph-path-clear"
              onClick={clearPath}
            >
              {t("graph.pathClear")}
            </button>
          </div>
          <div className="graph-path-status" role="status" data-testid="graph-path-status">
            {!pathStart || !pathEnd
              ? t("graph.pathEmpty")
              : !pathResult
                ? t("graph.pathUnreachable")
                : t("graph.pathHops", { count: String(pathResult.nodes.length - 1) })}
          </div>
          {pathResult && (
            <ol className="graph-path-hops" data-testid="graph-path-hops">
              {pathResult.nodes.map((id, i) => {
                const edgeKeyHere = pathResult.edges[i - 1];
                const st = edgeKeyHere ? pathResult.statuses.get(edgeKeyHere) : undefined;
                return (
                  <li key={id}>
                    {i > 0 && <span className="graph-path-arrow">→</span>}
                    <button type="button" onClick={() => centerOnNode(id)}>
                      {labelOfNode(id)}
                    </button>
                    {st && (
                      <span
                        className={`graph-path-hop-status graph-path-hop-${st}`}
                        data-testid={`graph-path-hop-status-${i}`}
                      >
                        {t(
                          st === "broken"
                            ? "graph.filterStatusBroken"
                            : st === "unresolved"
                              ? "graph.filterStatusUnresolved"
                              : "graph.filterStatusResolved",
                        )}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      )}
      {prefs.mode !== "folder" && insights && (
        <div className="graph-insights" data-testid="graph-insights">
          <button
            type="button"
            className="graph-insights-header"
            data-testid="graph-insights-toggle"
            aria-expanded={!prefs.insights.collapsed}
            onClick={toggleInsightsPanel}
          >
            <Icon name={prefs.insights.collapsed ? "chevron-right" : "chevron-down"} size={12} />
            <span>{t("graph.insights")}</span>
            <span className="graph-insights-summary">
              {t("graph.insightsSummary", { notes: fmt(insights.totalNotes) })}
            </span>
          </button>
          {!prefs.insights.collapsed && (
            <div className="graph-insights-body" data-testid="graph-insights-body">
              <div className="graph-insights-section">
                <div className="graph-insights-section-title">{t("graph.insightsTopDegree")}</div>
                {insights.topDegree.length === 0 ? (
                  <div className="graph-insights-empty">{t("graph.insightsEmpty")}</div>
                ) : (
                  insights.topDegree.map((n, i) =>
                    insightRow("degree", i, n.id, n.label, String(n.degree)),
                  )
                )}
              </div>
              <div className="graph-insights-section">
                <div className="graph-insights-section-title">{t("graph.insightsBroken")}</div>
                {insights.broken.length === 0 ? (
                  <div className="graph-insights-empty">{t("graph.insightsEmpty")}</div>
                ) : (
                  insights.broken.map((e, i) =>
                    insightRow(
                      "broken",
                      i,
                      e.source,
                      `${e.sourceLabel} → ${e.targetLabel}`,
                      t("graph.filterStatusBroken"),
                    ),
                  )
                )}
              </div>
              <div className="graph-insights-section">
                <div className="graph-insights-section-title">{t("graph.insightsOrphans")}</div>
                {insights.orphans.length === 0 ? (
                  <div className="graph-insights-empty">{t("graph.insightsEmpty")}</div>
                ) : (
                  insights.orphans.map((n, i) =>
                    insightRow("orphans", i, n.id, n.label, "0"),
                  )
                )}
              </div>
              <div className="graph-insights-section">
                <div className="graph-insights-section-title">{t("graph.insightsFolders")}</div>
                {insights.folders.length === 0 ? (
                  <div className="graph-insights-empty">{t("graph.insightsEmpty")}</div>
                ) : (
                  insights.folders.map((b, i) =>
                    insightRow("folders", i, b.ids[0] ?? b.key, b.label, String(b.count)),
                  )
                )}
              </div>
              <div className="graph-insights-section">
                <div className="graph-insights-section-title">{t("graph.insightsTags")}</div>
                {insights.tags.length === 0 ? (
                  <div className="graph-insights-empty">{t("graph.insightsEmpty")}</div>
                ) : (
                  insights.tags.map((b, i) =>
                    insightRow("tags", i, b.ids[0] ?? b.key, b.label, String(b.count)),
                  )
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {settingsOpen && (
        <div className="graph-settings-panel" data-testid="graph-settings">
          <div className="graph-settings-group">{t("graph.forces")}</div>
          {slider("graph-force-center", "graph.forceCenter", GRAPH_RANGES.center, prefs.forces.center, (v) => setForce("center", v))}
          {slider("graph-force-circle", "graph.forceCircle", GRAPH_RANGES.circle, prefs.forces.circle, (v) => setForce("circle", v))}
          {slider("graph-force-repel", "graph.forceRepel", GRAPH_RANGES.repel, prefs.forces.repel, (v) => setForce("repel", v))}
          {slider("graph-force-link", "graph.forceLink", GRAPH_RANGES.linkForce, prefs.forces.linkForce, (v) => setForce("linkForce", v))}
          {slider("graph-link-distance", "graph.linkDistance", GRAPH_RANGES.linkDistance, prefs.forces.linkDistance, (v) => setForce("linkDistance", v))}
          <div className="graph-preset-row" role="group" aria-label={t("graph.density")}>
            {(Object.keys(PRESET_LABEL_KEYS) as readonly GraphDensityPreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                className="graph-preset"
                data-testid={`graph-preset-${preset}`}
                onClick={() => applyPreset(preset)}
              >
                {t(PRESET_LABEL_KEYS[preset])}
              </button>
            ))}
          </div>
          <div className="graph-settings-group">{t("graph.display")}</div>
          {slider("graph-node-size", "graph.nodeSize", GRAPH_RANGES.nodeSize, prefs.display.nodeSize, (v) => setDisplay("nodeSize", v))}
          {slider("graph-link-thickness", "graph.linkThickness", GRAPH_RANGES.linkThickness, prefs.display.linkThickness, (v) => setDisplay("linkThickness", v))}
          {slider("graph-text-fade", "graph.textFade", GRAPH_RANGES.labelThreshold, prefs.display.labelThreshold, (v) => setDisplay("labelThreshold", v))}
          <label className="graph-toggle">
            <input
              type="checkbox"
              data-testid="graph-arrows"
              checked={prefs.display.arrows}
              onChange={(e) => setDisplay("arrows", e.target.checked)}
            />
            <span>{t("graph.arrows")}</span>
          </label>
          <label className="graph-toggle">
            <input
              type="checkbox"
              data-testid="graph-tags"
              checked={prefs.display.tags}
              onChange={(e) => setDisplay("tags", e.target.checked)}
            />
            <span>{t("graph.showTags")}</span>
          </label>
          <label className="graph-toggle">
            <input
              type="checkbox"
              data-testid="graph-attachments"
              checked={prefs.display.attachments}
              onChange={(e) => setDisplay("attachments", e.target.checked)}
            />
            <span>{t("graph.showAttachments")}</span>
          </label>
          {/* #388: include:: composition edges (default OFF) */}
          <label className="graph-toggle">
            <input
              type="checkbox"
              data-testid="graph-include-edges"
              checked={prefs.includeEdges}
              onChange={(e) => setPrefs((p) => ({ ...p, includeEdges: e.target.checked }))}
            />
            <span>{t("settings.graphIncludeEdges")}</span>
          </label>
            <span>{t("graph.showIncludeEdges")}</span>
          {prefs.mode === "local" && (
            <>
              <div className="graph-settings-group">{t("graph.localLinks")}</div>
              <label className="graph-toggle">
                <input
                  type="checkbox"
                  data-testid="graph-local-outgoing"
                  checked={prefs.outgoing}
                  onChange={(e) => setPrefs((p) => ({ ...p, outgoing: e.target.checked }))}
                />
                <span>{t("graph.localOutgoing")}</span>
              </label>
              <label className="graph-toggle">
                <input
                  type="checkbox"
                  data-testid="graph-local-incoming"
                  checked={prefs.incoming}
                  onChange={(e) => setPrefs((p) => ({ ...p, incoming: e.target.checked }))}
                />
                <span>{t("graph.localIncoming")}</span>
              </label>
              <label className="graph-toggle">
                <input
                  type="checkbox"
                  data-testid="graph-local-neighbor"
                  checked={prefs.neighborLinks}
                  onChange={(e) => setPrefs((p) => ({ ...p, neighborLinks: e.target.checked }))}
                />
                <span>{t("graph.localNeighbor")}</span>
              </label>
            </>
          )}
          {prefs.mode === "folder" && (
            <>
              <div className="graph-settings-group">{t("graph.folder")}</div>
              <label className="graph-toggle">
                <input
                  type="checkbox"
                  data-testid="graph-folder-internal"
                  checked={prefs.folderInternal}
                  onChange={(e) => setPrefs((p) => ({ ...p, folderInternal: e.target.checked }))}
                />
                <span>{t("graph.folderInternal")}</span>
              </label>
              <label className="graph-toggle">
                <input
                  type="checkbox"
                  data-testid="graph-folder-hide-empty"
                  checked={prefs.folderHideEmpty}
                  onChange={(e) => setPrefs((p) => ({ ...p, folderHideEmpty: e.target.checked }))}
                />
                <span>{t("graph.folderHideEmpty")}</span>
              </label>
              <label className="graph-toggle">
                <input
                  type="checkbox"
                  data-testid="graph-folder-hide-pseudo"
                  checked={prefs.folderHidePseudo}
                  onChange={(e) => setPrefs((p) => ({ ...p, folderHidePseudo: e.target.checked }))}
                />
                <span>{t("graph.folderHidePseudo")}</span>
              </label>
            </>
          )}
          <div className="graph-settings-group">{t("graph.filters")}</div>
          <label className="graph-toggle">
            <input
              type="checkbox"
              data-testid="graph-filter-existing"
              checked={prefs.filters.existingOnly}
              onChange={(e) => setFilter("existingOnly", e.target.checked)}
            />
            <span>{t("graph.filterExisting")}</span>
          </label>
          <label className="graph-toggle">
            <input
              type="checkbox"
              data-testid="graph-filter-orphans"
              checked={prefs.filters.orphans}
              onChange={(e) => setFilter("orphans", e.target.checked)}
            />
            <span>{t("graph.filterOrphans")}</span>
          </label>
          {prefs.mode !== "folder" && (
            <>
              <label className="graph-select-field">
                <span>{t("graph.filterStatus")}</span>
                <select
                  data-testid="graph-filter-status"
                  value={prefs.filters.statusFilter}
                  onChange={(e) =>
                    setFilterValue("statusFilter", e.target.value as GraphStatusFilter)
                  }
                >
                  <option value="all">{t("graph.filterStatusAll")}</option>
                  <option value="resolved">{t("graph.filterStatusResolved")}</option>
                  <option value="broken">{t("graph.filterStatusBroken")}</option>
                  <option value="unresolved">{t("graph.filterStatusUnresolved")}</option>
                </select>
              </label>
              <label className="graph-select-field">
                <span>{t("graph.filterDegree")}</span>
                <select
                  data-testid="graph-filter-degree"
                  value={prefs.filters.degreeFilter}
                  onChange={(e) =>
                    setFilterValue("degreeFilter", e.target.value as GraphDegreeFilter)
                  }
                >
                  <option value="all">{t("graph.degreeAll")}</option>
                  <option value="outgoing">{t("graph.degreeOutgoing")}</option>
                  <option value="incoming">{t("graph.degreeIncoming")}</option>
                  <option value="orphan">{t("graph.degreeOrphan")}</option>
                </select>
              </label>
            </>
          )}

          {/* #324 P2: colour-group rules — preset + custom, editable / toggleable / reorderable */}
          <div className="graph-settings-group">{t("graph.rules")}</div>
          <div className="graph-rule-add-row">
            <select
              className="graph-rule-kind"
              data-testid="graph-rule-kind-select"
              value={presetKind}
              onChange={(e) => setPresetKind(e.target.value as GroupRuleKind)}
              aria-label={t("graph.ruleAdd")}
            >
              {(["path", "tag", "status", "orphan", "text"] as GroupRuleKind[]).map((k) => (
                <option key={k} value={k}>
                  {t(`graph.ruleKind${k[0].toUpperCase()}${k.slice(1)}` as Parameters<typeof t>[0])}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="graph-group-add"
              data-testid="graph-rule-add"
              onClick={() => addPresetRule(presetKind)}
            >
              {t("graph.ruleAdd")}
            </button>
          </div>
          {prefs.groupRules.map((r, i) => (
            <div className="graph-rule-row" key={r.id} data-testid={`graph-rule-${i}`}>
              <input
                type="checkbox"
                className="graph-rule-enable"
                data-testid={`graph-rule-enable-${i}`}
                checked={r.enabled}
                aria-label={t("graph.ruleEnable")}
                onChange={(e) => toggleRuleById(r.id, e.target.checked)}
              />
              <input
                type="color"
                className="graph-group-color"
                data-testid={`graph-rule-color-${i}`}
                value={colorInputValue(r.color)}
                aria-label={t("graph.groupColor")}
                onChange={(e) => patchRule(r.id, { color: colorFromPicker(r.color, e.target.value) })}
              />
              <select
                className="graph-rule-kind"
                data-testid={`graph-rule-kind-${i}`}
                value={r.kind}
                onChange={(e) => onRuleKindChange(r.id, e.target.value as GroupRuleKind)}
              >
                {(["path", "tag", "status", "orphan", "text"] as GroupRuleKind[]).map((k) => (
                  <option key={k} value={k}>
                    {t(`graph.ruleKind${k[0].toUpperCase()}${k.slice(1)}` as Parameters<typeof t>[0])}
                  </option>
                ))}
              </select>
              {r.kind === "status" ? (
                <select
                  className="graph-rule-query"
                  data-testid={`graph-rule-status-${i}`}
                  value={r.query || "resolved"}
                  onChange={(e) => patchRule(r.id, { query: e.target.value })}
                >
                  <option value="resolved">{t("graph.filterStatusResolved")}</option>
                  <option value="broken">{t("graph.filterStatusBroken")}</option>
                  <option value="unresolved">{t("graph.filterStatusUnresolved")}</option>
                </select>
              ) : r.kind !== "orphan" ? (
                <input
                  type="text"
                  className="graph-group-query"
                  data-testid={`graph-rule-query-${i}`}
                  value={r.query}
                  placeholder={
                    r.kind === "path"
                      ? t("graph.ruleQueryPathPlaceholder")
                      : r.kind === "tag"
                        ? t("graph.ruleQueryTagPlaceholder")
                        : t("graph.ruleQueryTextPlaceholder")
                  }
                  aria-label={t("graph.groupQuery")}
                  spellCheck={false}
                  onChange={(e) => patchRule(r.id, { query: e.target.value })}
                />
              ) : (
                <span className="graph-rule-orphan-hint">—</span>
              )}
              <span className="graph-rule-moves">
                <button
                  type="button"
                  className="graph-rule-move"
                  data-testid={`graph-rule-up-${i}`}
                  aria-label={t("graph.ruleMoveUp")}
                  title={t("graph.ruleMoveUp")}
                  disabled={i === 0}
                  onClick={() => moveRuleById(r.id, -1)}
                >
                  <Icon name="chevron-up" size={12} />
                </button>
                <button
                  type="button"
                  className="graph-rule-move"
                  data-testid={`graph-rule-down-${i}`}
                  aria-label={t("graph.ruleMoveDown")}
                  title={t("graph.ruleMoveDown")}
                  disabled={i === prefs.groupRules.length - 1}
                  onClick={() => moveRuleById(r.id, 1)}
                >
                  <Icon name="chevron-down" size={12} />
                </button>
                <button
                  type="button"
                  className="graph-group-remove"
                  data-testid={`graph-rule-remove-${i}`}
                  aria-label={t("graph.groupRemove")}
                  title={t("graph.groupRemove")}
                  onClick={() => removeRuleById(r.id)}
                >
                  <Icon name="x" size={13} />
                </button>
              </span>
            </div>
          ))}
          {prefs.groupRules.length > 0 && (
            <button
              type="button"
              className="graph-rule-reset"
              data-testid="graph-rule-reset"
              onClick={resetRules}
            >
              {t("graph.ruleReset")}
            </button>
          )}

          {/* #324 P2: view snapshots (bookmarks) */}
          <div className="graph-settings-group">{t("graph.snapshots")}</div>
          <div className="graph-snapshot-row">
            <input
              type="text"
              className="graph-snapshot-name"
              data-testid="graph-snapshot-name"
              value={snapName}
              placeholder={t("graph.snapshotNamePlaceholder")}
              aria-label={t("graph.snapshots")}
              spellCheck={false}
              onChange={(e) => setSnapName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && saveSnapshot()}
            />
            <button
              type="button"
              className="graph-group-add"
              data-testid="graph-snapshot-save"
              onClick={saveSnapshot}
            >
              {t("graph.snapshotSave")}
            </button>
          </div>
          {snapshots.length === 0 ? (
            <div className="graph-snapshot-empty" data-testid="graph-snapshot-empty">
              {t("graph.snapshotEmpty")}
            </div>
          ) : (
            snapshots.map((snap, i) => (
              <div className="graph-snapshot-row" key={snap.id} data-testid={`graph-snapshot-${i}`}>
                {renamingId === snap.id ? (
                  <input
                    type="text"
                    className="graph-snapshot-name"
                    data-testid={`graph-snapshot-rename-${i}`}
                    value={renameText}
                    placeholder={t("graph.snapshotRenamePlaceholder")}
                    spellCheck={false}
                    onChange={(e) => setRenameText(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && renameSnapshotById(snap.id)}
                  />
                ) : (
                  <span className="graph-snapshot-label" title={snap.name}>
                    {snap.name}
                  </span>
                )}
                <span className="graph-snapshot-actions">
                  <button
                    type="button"
                    className="graph-snapshot-action"
                    data-testid={`graph-snapshot-restore-${i}`}
                    aria-label={t("graph.snapshotRestore")}
                    title={t("graph.snapshotRestore")}
                    onClick={() => restoreSnapshot(snap.id)}
                  >
                    <Icon name="check" size={13} />
                  </button>
                  {renamingId === snap.id ? (
                    <button
                      type="button"
                      className="graph-snapshot-action"
                      data-testid={`graph-snapshot-rename-ok-${i}`}
                      aria-label={t("graph.snapshotRename")}
                      onClick={() => renameSnapshotById(snap.id)}
                    >
                      <Icon name="check" size={13} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="graph-snapshot-action"
                      data-testid={`graph-snapshot-rename-${i}`}
                      aria-label={t("graph.snapshotRename")}
                      title={t("graph.snapshotRename")}
                      onClick={() => {
                        setRenamingId(snap.id);
                        setRenameText(snap.name);
                      }}
                    >
                      <Icon name="edit" size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="graph-snapshot-action"
                    data-testid={`graph-snapshot-delete-${i}`}
                    aria-label={t("graph.snapshotDelete")}
                    title={t("graph.snapshotDelete")}
                    onClick={() => removeSnapshotById(snap.id)}
                  >
                    <Icon name="x" size={13} />
                  </button>
                </span>
              </div>
            ))
          )}

          {/* #324 P2: export the currently visible subgraph */}
          <div className="graph-settings-group">{t("graph.export")}</div>
          <div className="graph-export-row">
            <button
              type="button"
              className="graph-export-btn"
              data-testid="graph-export-svg"
              onClick={exportSvgFile}
            >
              {t("graph.exportSvg")}
            </button>
            <button
              type="button"
              className="graph-export-btn"
              data-testid="graph-export-png"
              onClick={exportPngFile}
            >
              {t("graph.exportPng")}
            </button>
            <button
              type="button"
              className="graph-export-btn"
              data-testid="graph-export-json"
              onClick={exportJson}
            >
              {t("graph.exportJson")}
            </button>
          </div>

          {/* #449: community/time settings compute on the CPU global/local model
              only; folder mode hides them with an explanation instead of accepting
              prefs that never affect the canvas. */}
          {prefs.mode === "folder" ? (
            <div className="graph-settings-note" data-testid="graph-cpu-only-note">
              {t("graph.folderCpuOnlyHint")}
            </div>
          ) : (
            <>
              {/* #324 P3: community detection (deterministic colour bands) */}
              <div className="graph-settings-group">{t("graph.clusters")}</div>
              <label className="graph-toggle">
                <input
                  type="checkbox"
                  data-testid="graph-clusters"
                  checked={prefs.clusters.enabled}
                  onChange={(e) => setClusters(e.target.checked)}
                />
                <span>{t("graph.clustersEnabled")}</span>
              </label>

              {/* #324 P3: time dimension — color by recency or filter to the recent window */}
              <div className="graph-settings-group">{t("graph.time")}</div>
              <label className="graph-select-field">
                <span>{t("graph.timeMode")}</span>
                <select
                  data-testid="graph-time-mode"
                  value={prefs.time.mode}
                  onChange={(e) => setTimeMode(e.target.value as GraphTimeMode)}
                >
                  <option value="off">{t("graph.timeOff")}</option>
                  <option value="color">{t("graph.timeColor")}</option>
                  <option value="filter">{t("graph.timeFilter")}</option>
                </select>
              </label>
              <label className="graph-select-field">
                <span>{t("graph.timeRecentDays")}</span>
                <select
                  data-testid="graph-time-days"
                  disabled={prefs.time.mode === "off"}
                  value={prefs.time.recentDays}
                  onChange={(e) => setRecentDays(Number(e.target.value))}
                >
                  {TIME_DAY_OPTIONS.map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </label>
            </>
          )}

          <button type="button" className="graph-settings-reset" data-testid="graph-settings-reset" onClick={resetSettings}>
            {t("graph.resetSettings")}
          </button>
        </div>
      )}
      {info.nodes > 0 && (
        <div className="graph-legend" data-testid="graph-legend">
          {info.capped ? (
            <span>
              {t("graph.legendTop", { shown: fmt(info.nodes), total: fmt(info.totalNodes) })}
            </span>
          ) : (
            <span>
              {t(info.nodes === 1 ? "graph.nodesOne" : "graph.nodesMany", {
                count: fmt(info.nodes),
              })}
            </span>
          )}
          <span className="graph-legend-sep">·</span>
          <span>
            {t(info.edges === 1 ? "graph.linksOne" : "graph.linksMany", {
              count: fmt(info.edges),
            })}
          </span>
          <span className="graph-legend-states" data-testid="graph-legend-states">
            <span className="graph-legend-sep">·</span>
            <span className="graph-legend-resolved">
              <span className="graph-legend-resolved-line" />
              {t("graph.legendResolved")} {fmt(info.effectiveEdges)}
            </span>
            <span className="graph-legend-broken" data-testid="graph-legend-broken">
              <span className="graph-legend-broken-line" />
              {t("graph.legendBroken")} {fmt(info.brokenEdges)}
            </span>
            <span className="graph-legend-unresolved">
              <span className="graph-legend-unresolved-line" />
              {t("graph.legendUnresolved")} {fmt(info.unresolvedEdges)}
            </span>
            {prefs.mode === "folder" && info.internalEdges > 0 && (
              <>
                <span className="graph-legend-sep">·</span>
                <span className="graph-legend-internal" data-testid="graph-legend-internal">
                  <span className="graph-legend-internal-ring" />
                  {t("graph.legendInternal", { count: fmt(info.internalEdges) })}
                </span>
              </>
            )}
          </span>
          {info.searchMatches > 0 && (
            <span className="graph-legend-sep" data-testid="graph-search-matches">
              {t("graph.folderSearchMatches", { count: fmt(info.searchMatches) })}
            </span>
          )}
          {prefs.mode !== "folder" && prefs.clusters.enabled && clusterCount > 0 && (
            <>
              <span className="graph-legend-sep">·</span>
              <span className="graph-legend-clusters" data-testid="graph-legend-clusters">
                <span
                  className="graph-legend-swatch"
                  style={{ background: communityColor(0, clusterCount) }}
                />
                {t("graph.legendCommunities", { count: fmt(clusterCount) })}
              </span>
            </>
          )}
          {prefs.mode !== "folder" && prefs.time.mode !== "off" && (
            <>
              <span className="graph-legend-sep">·</span>
              <span className="graph-legend-time" data-testid="graph-legend-time">
                <span
                  className="graph-legend-swatch"
                  style={{ background: timeColorForBucket("recent") }}
                />
                {t("graph.timeRecent")} {fmt(timeTally.recent)}
                <span
                  className="graph-legend-swatch"
                  style={{ background: timeColorForBucket("older") }}
                />
                {t("graph.timeOlder")} {fmt(timeTally.older)}
                <span
                  className="graph-legend-swatch"
                  style={{ background: timeColorForBucket("unknown") }}
                />
                {t("graph.timeUnknown")} {fmt(timeTally.unknown)}
              </span>
            </>
          )}
          {stateRef.current.hiddenNodes.size > 0 && (
            <button
              type="button"
              className="graph-legend-btn"
              data-testid="graph-unhide-all"
              onClick={unhideAll}
            >
              {t("graph.hiddenNodes", { count: fmt(stateRef.current.hiddenNodes.size) })}
              · {t("graph.unhideAll")}
            </button>
          )}
          {info.totalNodes > RENDER_CAP && (
            <button
              type="button"
              className="graph-legend-btn"
              data-testid="graph-show-all"
              onClick={() => setPrefs((p) => ({ ...p, showAll: !p.showAll }))}
            >
              {prefs.showAll ? t("graph.showTop", { cap: fmt(RENDER_CAP) }) : t("graph.showAll")}
            </button>
          )}
        </div>
      )}
      {prefs.mode === "folder" && (folderEdgesComputing || folderEdgesDegraded) && (
        <div
          className="graph-folder-status"
          role="status"
          data-testid={folderEdgesComputing ? "graph-folder-computing" : "graph-folder-degraded"}
        >
          {t(folderEdgesComputing ? "graph.folderEdgesComputing" : "graph.folderEdgesFallback")}
        </div>
      )}
      {prefs.mode === "local" && info.localEmpty && (
        <div className="graph-empty" data-testid="graph-local-empty">
          <div className="graph-empty-card">
            <Icon name="graph" size={30} />
            <div className="graph-empty-title">{t("graph.localEmpty")}</div>
          </div>
        </div>
      )}
      {(prefs.mode === "global" || prefs.mode === "folder") && info.nodes === 0 && (
        <div className="graph-empty" data-testid="graph-empty">
          <div className="graph-empty-card">
            <Icon name="graph" size={30} />
            <div className="graph-empty-title">{t("graph.emptyTitle")}</div>
            <div className="graph-empty-hint">{t("graph.emptyHint")}</div>
          </div>
        </div>
      )}
      {edgeTip && (
        <div
          className="graph-edge-tip"
          data-testid="graph-edge-tip"
          style={{
            left: Math.max(8, Math.min(edgeTip.sx + 14, (containerRef.current?.clientWidth ?? 640) - 286)),
            top: Math.max(8, Math.min(edgeTip.sy + 14, (containerRef.current?.clientHeight ?? 480) - 190)),
          }}
        >
          <div className="graph-edge-tip-title">
            {edgeTip.internal
              ? t("graph.internalLoopTitle", { folder: edgeTip.source })
              : `${edgeTip.source} → ${edgeTip.target}`}
          </div>
          <div className="graph-edge-tip-count">
            {edgeTip.internal
              ? t("graph.legendInternal", { count: fmt(edgeTip.count) })
              : t("graph.edgeFolded", { count: fmt(edgeTip.count) })}
          </div>
          <div className="graph-edge-tip-states">
            {(() => {
              const c = threeStateCounts(edgeTip.statusCounts);
              return (
                <>
                  {c.effective > 0 && <span>{t("graph.edgeEffective", { count: c.effective })}</span>}
                  {c.broken > 0 && <span>{t("graph.edgeBroken", { count: c.broken })}</span>}
                  {c.unresolved > 0 && <span>{t("graph.edgeUnresolved", { count: c.unresolved })}</span>}
                </>
              );
            })()}
          </div>
          <ul className="graph-edge-tip-refs">
            {edgeTip.refs.slice(0, 8).map((r, i) => (
              <li key={i}>
                {r.source} → {r.resolvedTarget ?? r.target} ({t(STATUS_LABEL_KEY[r.status])})
              </li>
            ))}
            {edgeTip.refs.length > 8 && (
              <li>{t("graph.edgeMore", { count: edgeTip.refs.length - 8 })}</li>
            )}
          </ul>
        </div>
      )}
      {/* Aggregated edge drill-down detail (#323 follow-up): full source→target
          reference list + three-state breakdown, kept separate from the hover tooltip. */}
      {edgeDetail && edgeDetail.detail && (
        <aside
          className="graph-edge-detail"
          data-testid="graph-edge-detail"
          role="dialog"
          aria-label={t("graph.edgeDetailTitle")}
        >
          <header className="graph-edge-detail-header">
            <div className="graph-edge-detail-title">
              {typeof edgeDetail.source === "object" ? edgeDetail.source.label : String(edgeDetail.source)}
              {" → "}
              {typeof edgeDetail.target === "object" ? edgeDetail.target.label : String(edgeDetail.target)}
            </div>
            <button
              type="button"
              className="graph-edge-detail-close"
              data-testid="graph-edge-detail-close"
              aria-label={t("graph.edgeDetailClose")}
              onClick={() => setEdgeDetail(null)}
            >
              <Icon name="x" size={12} />
            </button>
          </header>
          <div className="graph-edge-detail-count">
            {t("graph.edgeFolded", { count: fmt(edgeDetail.detail.refs.length) })}
          </div>
          <div className="graph-edge-detail-states">
            {(() => {
              const c = threeStateCounts(edgeDetail.detail!.statusCounts);
              return (
                <>
                  {c.effective > 0 && <span>{t("graph.edgeEffective", { count: c.effective })}</span>}
                  {c.broken > 0 && <span>{t("graph.edgeBroken", { count: c.broken })}</span>}
                  {c.unresolved > 0 && <span>{t("graph.edgeUnresolved", { count: c.unresolved })}</span>}
                </>
              );
            })()}
          </div>
          {typeof edgeDetail.target === "object" && edgeDetail.target.pseudo && (
            <div className="graph-edge-detail-pseudo">{t("graph.edgeDetailPseudo")}</div>
          )}
          <ul className="graph-edge-detail-refs">
            {edgeDetail.detail.refs.map((r, i) => (
              <li key={i} className={`graph-edge-detail-ref is-${r.status}`}>
                <span className="graph-edge-detail-ref-src">{r.source}</span>
                <span className="graph-edge-detail-ref-arrow">→</span>
                <span className="graph-edge-detail-ref-tgt">{r.resolvedTarget ?? r.target}</span>
                <span className="graph-edge-detail-ref-status">{t(STATUS_LABEL_KEY[r.status])}</span>
              </li>
            ))}
          </ul>
        </aside>
      )}
      {contextMenu && (
        <div
          className="graph-context-menu"
          data-testid="graph-context-menu"
          style={{
            left: Math.max(4, Math.min(contextMenu.sx, (containerRef.current?.clientWidth ?? 640) - 180)),
            top: Math.max(4, Math.min(contextMenu.sy, (containerRef.current?.clientHeight ?? 480) - 90)),
          }}
        >
          {contextMenu.isFolder ? (
            <>
              <button
                type="button"
                data-testid="graph-folder-enter"
                onClick={() => focusFolder(contextMenu.folderId)}
              >
                {t("graph.folderEnter")}
              </button>
              <button
                type="button"
                data-testid="graph-folder-reveal"
                onClick={() => revealFolderById(contextMenu.folderId)}
              >
                {t("graph.folderReveal")}
              </button>
            </>
          ) : (
            (() => {
              const node = stateRef.current.nodes.find((x) => x.id === contextMenu.nodeId) ?? null;
              const isTag = contextMenu.nodeId.startsWith(TAG_PREFIX);
              const hasFile = !!node && !isTag;
              const desktop = isTauri();
              const act = (fn: (n: SimNode) => void) => {
                if (node) fn(node);
              };
              return (
                <>
                  <button
                    type="button"
                    data-testid="graph-menu-open"
                    onClick={() => act(openNode)}
                  >
                    {t("graph.menuOpen")}
                  </button>
                  <button
                    type="button"
                    data-testid="graph-menu-open-new-tab"
                    onClick={() => act(openNodeInNewTab)}
                  >
                    {t("graph.menuOpenNewTab")}
                  </button>
                  <button
                    type="button"
                    data-testid="graph-menu-set-local-center"
                    disabled={!contextMenu.resolved || isTag}
                    onClick={() => act(setLocalCenter)}
                  >
                    {t("graph.menuSetLocalCenter")}
                  </button>
                  <button
                    type="button"
                    data-testid="graph-menu-copy-vault-path"
                    disabled={!hasFile}
                    onClick={() => act(copyVaultPath)}
                  >
                    {t("graph.menuCopyVaultPath")}
                  </button>
                  <button
                    type="button"
                    data-testid="graph-menu-copy-local-path"
                    disabled={!hasFile || !desktop}
                    onClick={() => act(copyLocalPath)}
                  >
                    {t("graph.menuCopyLocalPath")}
                  </button>
                  <button
                    type="button"
                    data-testid="graph-menu-reveal"
                    disabled={!hasFile || !desktop}
                    onClick={() => act(revealNode)}
                  >
                    {t("graph.menuReveal")}
                  </button>
                  <button
                    type="button"
                    data-testid="graph-menu-hide"
                    onClick={() => act(hideNode)}
                  >
                    {t("graph.menuHideNode")}
                  </button>
                </>
              );
            })()
          )}
        </div>
      )}
    </div>
  );
}
