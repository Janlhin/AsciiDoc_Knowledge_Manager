/**
 * T-063 — contract for the standalone GPU graph view.
 *
 * Everything under `src/features/graph/gpu/` talks through these types so the
 * pieces (layout kernel, camera, LOD, picking, renderer, React view) can be
 * built and tested independently. Pure data only: no DOM, no WebGL, no React
 * imports here, so `tests/gpu-graph-*.test.ts` can exercise it in jsdom/node.
 *
 * Coordinate spaces
 * - world: layout output, unitless. 1 world unit ≈ 1 CSS px at camera k = 1.
 * - screen: CSS px inside the canvas element (top-left origin, y down).
 */

/**
 * Three-state reference status, mirrored from `@core/types` `LinkRefStatus` so the
 * GPU contract stays dependency-free for the scripts tsconfig (which has no `@core`
 * path alias). Keep the union in sync with the core status engine.
 */
export type GpuLinkStatus = "resolved" | "broken" | "anchor-missing" | "unresolved";

/** One graph node after the adapter has normalised `GraphData`. */
export interface GpuNode {
  /** stable id: file path, or `unresolved:<name>`, or `tag:` / `attachment:` */
  id: string;
  label: string;
  /** false = linked but missing (rendered translucent, like GraphView) */
  resolved: boolean;
  /** connection count, drives radius */
  degree: number;
  /** optional colour group override (`#rrggbb`), resolved by the adapter */
  groupColor?: string;
  /** Folder-mode only: this is a folder super-node; value is the normalized folder key. */
  folderId?: string;
  /** Folder-mode only: number of docs aggregated under this folder node. */
  docCount?: number;
  /** Folder-mode only: number of direct child folders under this node. */
  childFolders?: number;
  /** Folder-mode only: depth relative to the focus root (root = 0). */
  depth?: number;
  /** Folder-mode only: the unattributable-target pseudo bucket. */
  pseudo?: boolean;
}

/** Folder-mode representative edge kind, mirrors the Canvas2D folder edge model. */
export type GpuEdgeKind = "doc" | "folder" | "doc-folder" | "internal";

/** One edge addressed by node indices so the renderer never touches strings. */
export interface GpuEdge {
  source: number;
  target: number;
  /** T-070 broken edge: points at a missing / unresolved target */
  broken: boolean;
  /** Folder-mode representative edge kind (absent on ordinary doc edges). */
  edgeKind?: GpuEdgeKind;
  /** References folded into this representative edge (1 on a plain doc edge). */
  count?: number;
  /** Folder-mode three-state status; defaults to `resolved` on plain edges. */
  status?: GpuLinkStatus;
  /** Folder-mode: source and target are the same visible folder (internal loop). */
  internal?: boolean;
  /** Arrow direction: 1 = source→target, -1 = target→source, 0 / absent = none. */
  arrowDir?: 1 | -1 | 0;
  /** #387: AsciiDoc `include::` assembly edge, drawn in its own dotted bucket. */
  include?: boolean;
}

/** What the renderer consumes. */
export interface GpuGraph {
  nodes: GpuNode[];
  edges: GpuEdge[];
}

/** Camera: `k` screen px per world unit, world point (x, y) at the viewport centre. */
export interface CameraState {
  x: number;
  y: number;
  k: number;
}

export interface WorldBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Tunables of the deterministic layout. All defaults come from `LAYOUT_DEFAULTS`. */
export interface LayoutOptions {
  /** fixed seed; identical input + seed ⇒ bit-identical positions */
  seed: number;
  /** preferred edge length, world units */
  linkDistance: number;
  /** repulsion strength (positive number, applied as repulsion) */
  charge: number;
  /** pull toward the origin */
  gravity: number;
  /** cells per axis at the initial spread; the grid is rebuilt every tick */
  gridTarget: number;
  /** Barnes–Hut opening angle */
  theta: number;
  /** hard tick cap used by `stepUntil` */
  maxTicks: number;
  /** alpha decay per tick */
  alphaDecay: number;
  /** Optional repulsion cutoff radius (world units). When set (> 0), pairs/clusters
   *  strictly beyond this distance exert zero repulsion — prevents long-range
   *  Coulomb "hollow shell" equilibrium where isolated nodes form an empty ring. */
  repelCutoff?: number;
  /** Spring stiffness multiplier on top of the fixed `SPRING_K`; 1 = default.
   *  Maps the CPU `forces.linkForce` pref (0..1) onto this scale. */
  springStrength?: number;
  /** Radial envelope pull strength (0 = off). Maps the CPU `forces.circle` pref. */
  radial?: number;
  /** Radial envelope target radius (world units); weak spring pulls nodes toward it. */
  radialRadius?: number;
}

export const LAYOUT_DEFAULTS: LayoutOptions = Object.freeze({
  seed: 0x9e3779b9,
  // Physical balance of the unified RepulsionKernel (shared by main thread and pool):
  // link=84, charge=100, gravity=0.0032 measured on the 601/173 fixture, the 150-leaf
  // star, a sparse 640/120 vault and the real 643-node Blueprint vault topology —
  // Barnes–Hut theta=1.2 (RMS force error vs exact O(N^2) < 2%, verified in tests), mean
  // nearest-neighbour spacing ~24.4 world units, 0% node-disc overlap on the sparse 640/120 fixtures,
  // star maxR < 6*link and 601-node bbox well inside (6*link, 20*link).
  linkDistance: 84,
  charge: 100,
  gravity: 0.0032,
  gridTarget: 96,
  theta: 1.2,
  maxTicks: 300,
  alphaDecay: 0.03,
  springStrength: 1,
  radial: 0,
  radialRadius: 120,
});

/** Mutable layout state. Positions live in typed arrays indexed like `GpuGraph.nodes`. */
export interface LayoutState {
  readonly count: number;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly invMass: Float32Array;
  readonly radius: Float32Array;
  readonly options: LayoutOptions;
  /** 1 → 0 as the simulation settles */
  alpha(): number;
  /** true once alpha <= 1/alphaDecay-ish floor; callers stop ticking */
  settled(): boolean;
  /** Merge live force/option changes without rebuilding the graph; refreshes the
   *  shared repulsion kernel's options. */
  setOptions(patch: Partial<LayoutOptions>): void;
  /** Reheat the settled/idle simulation: reset alpha to 1, clear the settled flag
   *  and resume ticking. Used when force parameters change in place. */
  reheat(alpha?: number): void;
  /** one deterministic tick */
  step(): void;
  /** narrowed local tick over the given node indices; absent on lightweight holders */
  stepLocal?(active: Int32Array): void;
  /** restore alpha exactly after a bounded local wake window */
  setAlpha?(alpha: number): void;
  /** run `ticks` steps (capped by `maxTicks`) */
  stepUntil(ticks: number): void;
  bounds(): WorldBounds;
  /** fingerprint of positions rounded to 1e-3 — used by tests to prove determinism */
  fingerprint(): string;
  /** last-tick phase wall time, ms; absent on lightweight holders. */
  readonly lastStageMs?: {
    buildGridMs: number;
    buildQuadtreeMs: number;
    repulsionMs: number;
    springsMs: number;
    integrateMs: number;
    totalMs: number;
  };
}

/** Spatial index used for hover / click / box select. Rebuildable in O(n). */
export interface PickIndex {
  readonly count: number;
  /** index of the node under (wx, wy) within `radius`, or -1 */
  pickAt(wx: number, wy: number, radius: number): number;
  /** indices whose world position falls inside the box */
  boxSelect(minX: number, minY: number, maxX: number, maxY: number): number[];
  /** world-space radius of node `i` at camera k (screen radius is k-independent cap) */
  radiusOf(i: number): number;
}

/** Label LOD decision input, kept pure for tests. */
export interface LodInput {
  camera: CameraState;
  viewport: { width: number; height: number };
  /** node indices currently hovered / selected / anchor */
  hovered: number | null;
  selected: number | null;
  anchor: number | null;
  /** nodes with the largest degree, pre-sorted by the caller */
  ranked: readonly number[];
  /** hard cap on labels drawn per frame */
  maxLabels: number;
  /** zoom at which labels start appearing */
  threshold: number;
}

export interface RenderSelection {
  hovered: number | null;
  selected: number | null;
  anchor: number | null;
  /** indices inside the active box selection */
  boxed: readonly number[];
}

export interface RendererStats {
  nodes: number;
  edges: number;
  /** edges actually submitted this frame (equals `edges` when culling is off) */
  edgesDrawn?: number;
  drawCalls: number;
  /** CPU-side frame time measured by the caller, ms */
  frameMs: number;
  /** GPU renderer string, `unknown` when unavailable */
  gpu: string;
}

/** Palette pulled from the app's CSS custom properties (same names GraphView uses). */
export interface GraphPalette {
  bg: string;
  node: string;
  nodeHover: string;
  nodeSelected: string;
  link: string;
  broken: string;
  unresolved: string;
  tag: string;
  attachment: string;
  label: string;
}

/** Capability probe result shown in the degradation banner. */
export interface GpuCapability {
  webgl2: boolean;
  /** max texture edge reported by the driver; 0 when unknown */
  maxTexture: number;
  /** approximate device memory guard (bytes) used before allocating VBOs */
  budgetBytes: number;
  reason?: "no-webgl2" | "no-float-texture" | "memory" | "program-link" | "context-lost";
  renderer?: string;
}
