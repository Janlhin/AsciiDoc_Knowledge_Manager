/**
 * T-063 (C): standalone GPU graph view.
 *
 * Owns the React shell: toolbar/HUD, pointer + wheel interaction, the rAF render
 * loop, label overlay, capability probe and the visible degradation path. The
 * layout kernel (behind the async client), picking index, camera math, LOD and
 * WebGL renderer come from the frozen modules in this directory; this file never
 * reimplements them.
 *
 * Motion layer (#19): layout ticks and render frames are decoupled. The
 * {@link MotionController} owns the interpolation clock; per frame the view
 * hands the renderer one scalar (`u_t`) and the GPU mixes `from` → `to`. CPU
 * work per frame is O(1) plus a coarse block-grid visibility walk — no per-node
 * JS interpolation, no springs. Picking and labels read display positions, so
 * "where you see it is where you can click it".
 *
 * Layout runs through `createAsyncLayout`: the handle ticks (worker when
 * possible, main thread otherwise) and pushes positions to `handle.targets`;
 * the render loop only renders, it never steps the simulation on the main
 * thread. Layout tick time is excluded from frame-time stats.
 *
 * Degradation contract: if the renderer cannot be created, reports a non-empty
 * `capability.reason`, or loses its context, a visible banner explains why and
 * the same tab falls back to the plain Canvas2D `GraphView`. No blank screen,
 * no silent failure.
 *
 * Dev/E2E only: when `location.search` carries `gpu-bench=1`, a `window.__adkmGpuBench`
 * hook is attached for synthetic-graph frame timing. It is not attached in the
 * ordinary production path. Bench overrides (`benchWorkerCount`, `benchTier`,
 * `benchSab=off`) are parsed into `LayoutClientOptions` and passed to the layout
 * client; production without those params is unchanged.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useApp } from "@app/AppContext";
import { useI18n, type I18nKey } from "@core/i18n";
import { reducedMotion, watchReducedMotion } from "@core/motion";
import { useStore } from "@core/store";
import { excludedRaw } from "@core/excludedFiles";
import {
  DEFAULT_PREFS,
  GRAPH_RANGES,
  formatSliderValue,
  loadPrefs,
  savePrefs,
  sliderFillPercent,
  type GraphForces,
  type GraphGroup,
  type GraphPrefs,
} from "../graphPrefs";
import { GraphView } from "../GraphView";
import { buildGpuGraph, countsOf, isNoteNodeId } from "./model";
import {
  buildGpuFolderGraph,
  folderEntriesFromGraphEdges,
  folderKeyOfNodeId,
  type GpuFolderResult,
} from "./folderModel";
import type { FolderEntry } from "../folderGraph";
import type { ReferenceReport } from "@core/referenceReport";
import { useFolderEdgeSync } from "../folderEdgeSync";
import { mapForcesToOptions } from "./forceMapping";
import { createAsyncLayout, type AsyncLayoutHandle } from "./layout-client";
import type {
  LayoutClientOptions,
  LayoutMode,
  LayoutStats,
} from "./layout-api";
import { createPickIndex, type PositionSource } from "./picking";
import {
  fitBounds,
  panBy,
  screenToWorld,
  worldToScreen,
  zoomAtCursor,
} from "./camera";
import { selectLabels } from "./lod";
import { placeLabels, type LabelCandidate } from "./labelLayout";
import { GpuGraphRenderer, type VisualTier } from "./renderer";
import { MotionController, WAKE_INTERPOLATION_MS } from "./motion";
import {
  buildBlockLayout,
  maxNodeRadius,
  refreshBlockBounds,
  refreshEdgeBounds,
  visibleBlocks,
  visibleEdgeBlocks,
  visibleEdgeCount,
  visibleNodeCount,
  type BlockLayout,
} from "./culling";
import { summarizeFrames } from "./frameStats";
import type {
  CameraState,
  GpuCapability,
  GpuEdge,
  GpuGraph,
  GpuNode,
  GraphPalette,
  LayoutOptions,
  LodInput,
  PickIndex,
  RenderSelection,
} from "./types";
import "./gpu-graph.scss";

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 6;
const FIT_PADDING = 40;
const CLICK_SLOP = 4;
const MAX_LABELS = 64;
/** label overlay metrics: 11px text, at most two lines, 140px before wrapping */
const LABEL_LINE_HEIGHT = 12;
const LABEL_MAX_LINES = 2;
const LABEL_MAX_WIDTH = 140;
/** consecutive automatic recovery attempts before the manual button returns */
const MAX_AUTO_RECOVERIES = 3;
/** how long to wait for `webglcontextrestored` before counting a failure */
const RECOVERY_TIMEOUT_MS = 3000;
/** rebuild the CPU picking index on this many layout ticks, whichever comes first. */
const PICK_REBUILD_EVERY = 30;
/** sampling stride when checking whether positions drifted past the pick radius. */
const PICK_SAMPLE = 12;
/** a sampled node moving more than this many world units triggers an index rebuild. */
const PICK_MOVE_PX = 1.5;
/** rolling frame-time window for the HUD (frames). */
const FRAME_WINDOW = 120;
/** HUD refresh cadence (ms); frame samples keep accumulating between refreshes. */
const HUD_REFRESH_MS = 500;
/** Camera fit tween duration (ms); collapses to a hard jump under reduced motion. */
const FIT_EASE_MS = 400;

const FALLBACK_PALETTE: GraphPalette = {
  bg: "#262626",
  node: "#8b7cf6",
  nodeHover: "#9d90f8",
  nodeSelected: "#8b7cf6",
  link: "#444444",
  broken: "#e06c75",
  unresolved: "#8b7cf680",
  tag: "#3aa655",
  attachment: "#e0b341",
  label: "#dadada",
};

const REASON_KEYS: Record<NonNullable<GpuCapability["reason"]>, I18nKey> = {
  "no-webgl2": "app.gpuReasonNoWebgl2",
  "no-float-texture": "app.gpuReasonNoFloatTexture",
  memory: "app.gpuReasonMemory",
  "program-link": "app.gpuReasonProgramLink",
  "context-lost": "app.gpuReasonContextLost",
};

function readPalette(el: HTMLElement | null): GraphPalette {
  if (!el) return FALLBACK_PALETTE;
  const cs = getComputedStyle(el);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    bg: v("--bg-app", FALLBACK_PALETTE.bg),
    node: v("--accent", FALLBACK_PALETTE.node),
    nodeHover: v("--accent-hover", FALLBACK_PALETTE.nodeHover),
    nodeSelected: v("--accent", FALLBACK_PALETTE.nodeSelected),
    link: v("--border-strong", FALLBACK_PALETTE.link),
    broken: v("--danger", FALLBACK_PALETTE.broken),
    unresolved: v("--link-unresolved", FALLBACK_PALETTE.unresolved),
    tag: v("--graph-tag", FALLBACK_PALETTE.tag),
    attachment: v("--graph-attachment", FALLBACK_PALETTE.attachment),
    label: v("--text-normal", FALLBACK_PALETTE.label),
  };
}

/* ---------- dev/E2E benchmark hook types (not part of the production path) ---------- */

/** Frame-timing summary produced by the benchmark hook. */
export interface BenchResult {
  nodes: number;
  edges: number;
  frames: number;
  /** raw per-frame intervals, ms, in sample order */
  samples: number[];
  medianMs: number;
  p95Ms: number;
  p99Ms: number;
  onePercentLowMs: number;
  fps: number;
  gpu: string;
  dpr: number;
  width: number;
  height: number;
  mode: LayoutMode;
}

/** Synthetic-graph benchmark API attached only when `gpu-bench=1` is set. */
export interface GpuBench {
  /** build a seeded synthetic graph and route it through the real layout + renderer path. */
  load(nodes: number, edges: number, seed?: number): Promise<void>;
  /** warm up, then sample `frames` rAF intervals and resolve the timing summary. */
  run(frames?: number): Promise<BenchResult>;
  /** stop the benchmark layout without tearing it down. */
  stop(): void;
}

declare global {
  interface Window {
    __adkmGpuBench?: GpuBench;
  }
}

/** xorshift32 RNG for synthetic bench graphs; never touches `Math.random`. */
function benchRng(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    s >>>= 0;
    return s / 4294967296;
  };
}

/**
 * Parse bench-only layout overrides from the URL. Returns `undefined` unless
 * `gpu-bench=1` is set, so the production path passes no client options at all.
 */
function readBenchOptions(): LayoutClientOptions | undefined {
  if (typeof window === "undefined") return undefined;
  const params = new URLSearchParams(window.location.search);
  if (params.get("gpu-bench") !== "1") return undefined;
  const opts: LayoutClientOptions = {};
  const workers = Number(params.get("benchWorkerCount"));
  if (Number.isFinite(workers) && workers > 0) {
    opts.forceWorkers = Math.min(8, Math.max(1, Math.round(workers)));
  }
  const tier = params.get("benchTier");
  if (tier === "S" || tier === "A" || tier === "B" || tier === "C") {
    opts.forceTier = tier;
  }
  if (params.get("benchSab") === "off") opts.sab = false;
  return opts;
}

/**
 * Optional visual intensity override (`gpuVisual=off|S|A|B|C`). Without it the
 * renderer follows the capability grade reported by the layout handle.
 */
function readVisualOverride(): VisualTier | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("gpuVisual");
  if (value === "off" || value === "S" || value === "A" || value === "B" || value === "C") {
    return value;
  }
  return null;
}

/** HUD snapshot refreshed on the HUD cadence, not per frame. */
interface HudInfo {
  workers: number;
  cores: number;
  sab: boolean;
  wasm: boolean;
  tier: string;
  tierReason: string;
  frozen: boolean;
  medianMs: number;
  p95Ms: number;
  p99Ms: number;
  onePercentLowMs: number;
  visible: number;
  total: number;
  visibleEdges: number;
  totalEdges: number;
}

const EMPTY_HUD: HudInfo = {
  workers: 0,
  cores: 0,
  sab: false,
  wasm: false,
  tier: "C",
  tierReason: "",
  frozen: false,
  medianMs: 0,
  p95Ms: 0,
  p99Ms: 0,
  onePercentLowMs: 0,
  visible: 0,
  total: 0,
  visibleEdges: 0,
  totalEdges: 0,
};

type Status = "checking" | "ready" | "recovering" | "fallback";

type DragState =
  | { kind: "node"; index: number; moved: boolean; woke: boolean; startSX: number; startSY: number }
  | { kind: "pan"; moved: boolean; startSX: number; startSY: number; origin: CameraState }
  | { kind: "box"; startSX: number; startSY: number };

/** Reactive reduced-motion store hook (issue #328, unified in #368). */
function useSystemReducedMotion(): boolean {
  useEffect(() => watchReducedMotion(), []);
  return useStore(reducedMotion);
}

export function GpuGraphView() {
  const app = useApp();
  const t = useI18n();
  const revision = useStore(app.metadata.revision);
  const lastActiveFile = useStore(app.workspace.lastActiveFile);
  useStore(excludedRaw);

  const reducedMotion = useSystemReducedMotion();


  const [prefs, setPrefs] = useState<GraphPrefs>(() => {
    const initial = loadPrefs();
    return initial.mode === "local" || initial.mode === "folder"
      ? initial
      : { ...initial, mode: "global" };
  });
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<Status>("checking");
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  const [boxed, setBoxed] = useState<number[]>([]);
  const [hudFps, setHudFps] = useState(0);
  const [hud, setHud] = useState<HudInfo>(EMPTY_HUD);
  const [retryTick, setRetryTick] = useState(0);
  const visualOverrideRef = useRef<VisualTier | null>(readVisualOverride());
  const [visualTier, setVisualTier] = useState<VisualTier>(visualOverrideRef.current ?? "A");
  const visualTierRef = useRef<VisualTier>(visualTier);
  visualTierRef.current = visualTier;
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Folder-mode: folders the user has unfolded (their subtree stays visible). */
  const [expandedFolders, setExpandedFolders] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const expandedRef = useRef<ReadonlySet<string>>(expandedFolders);
  expandedRef.current = expandedFolders;
  /** Three-state reference report (folder-mode edges); null until the check runs. */
  const [report, setReport] = useState<ReferenceReport | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelRef = useRef<HTMLCanvasElement | null>(null);

  const rendererRef = useRef<GpuGraphRenderer | null>(null);
  const handleRef = useRef<AsyncLayoutHandle | null>(null);
  const pickRef = useRef<PickIndex | null>(null);
  const motionRef = useRef<MotionController | null>(null);
  const blockLayoutRef = useRef<BlockLayout | null>(null);
  const cameraRef = useRef<CameraState>({ x: 0, y: 0, k: 1 });
  /** Active camera fit tween; null when no eased fit is in flight. */
  const cameraTweenRef = useRef<{
    active: boolean;
    from: CameraState;
    to: CameraState;
    startAt: number;
    raf: number;
  } | null>(null);
  const sizeRef = useRef({ width: 1, height: 1, dpr: 1 });
  const selectionRef = useRef<RenderSelection>({
    hovered: null,
    selected: null,
    anchor: null,
    boxed: [],
  });
  const dragRef = useRef<DragState | null>(null);
  const hoverRef = useRef<number | null>(null);
  const rankedRef = useRef<number[]>([]);
  const settledRef = useRef(false);
  /**
   * View-level repaint gate (F-03). Starts `true` so the first frame draws;
   * cleared once a frame has been submitted. Every state that can change the
   * picture — layout tick, camera move, hover/selection/box, resize, context
   * restore, reduced-motion switch, graph/prefs/theme change — sets it back to
   * `true`. While it stays `false` and the motion layer is at rest, the loop
   * skips `render()` and `drawLabels()` entirely instead of redrawing the same
   * frame 60 times a second.
   */
  const dirtyRef = useRef(true);
  const interactedRef = useRef(false);
  /** one-shot programmatic auto-fit armed per rebuilt layout; never sets interactedRef. */
  const autoFitRef = useRef(true);
  const fitToCameraRef = useRef<(() => boolean) | null>(null);
  const firstBuildRef = useRef(true);
  const rafRef = useRef(0);
  /** pending `webglcontextrestored` watchdog */
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** consecutive failed automatic recoveries (reset by a successful one) */
  const recoveryFailuresRef = useRef(0);
  const fpsRef = useRef({ frames: 0, windowStart: 0, fps: 0 });

  const pickTickRef = useRef(0);
  const pickSnapRef = useRef<{ x: Float32Array; y: Float32Array } | null>(null);
  /** rewind scratch arrays (original order), reused per tick to avoid allocation. */
  const rewindRef = useRef<{
    fromX: Float32Array;
    fromY: Float32Array;
    toX: Float32Array;
    toY: Float32Array;
  } | null>(null);
  const frameTimesRef = useRef<number[]>([]);
  const hudClockRef = useRef(0);
  const benchOptsRef = useRef<LayoutClientOptions | undefined>(readBenchOptions());
  const benchRef = useRef<{ graph: GpuGraph | null; handle: AsyncLayoutHandle | null }>({
    graph: null,
    handle: null,
  });
  /** detach handle subscription installed by the bench hook. */
  const benchOffTickRef = useRef<(() => void) | null>(null);
  /**
   * Bench-owned motion / culling / rewind state, kept apart from the shared
   * refs so the production layout effect's cleanup (which nulls the shared
   * refs when the real graph rebuilds) cannot wipe a running bench session.
   */
  const benchMotionRef = useRef<MotionController | null>(null);
  const benchBlockLayoutRef = useRef<BlockLayout | null>(null);
  const benchRewindRef = useRef<{
    fromX: Float32Array;
    fromY: Float32Array;
    toX: Float32Array;
    toY: Float32Array;
  } | null>(null);
  /** mirror of the reduced-motion flag for the mount-once bench effect. */
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const [graph, setGraph] = useState<GpuGraph>({ nodes: [], edges: [] });
  const displayGraphRef = useRef<GpuGraph>({ nodes: [], edges: [] });
  const prefsRef = useRef(prefs);
  const paletteRef = useRef<GraphPalette>(FALLBACK_PALETTE);
  prefsRef.current = prefs;

  useEffect(() => savePrefs(prefs), [prefs]);

  // Subscribe to the three-state reference report (folder-mode edges). Guarded
  // for hosts that do not publish the store; the hook keeps the report fresh in
  // the background and falls back to neutral metadata-graph edges meanwhile.
  const reportStore = app.workspace.referenceReport;
  useEffect(() => {
    if (!reportStore) return;
    setReport(reportStore.get());
    return reportStore.subscribe(() => setReport(reportStore.get()));
  }, [reportStore]);
  const folderEdgeSync = useFolderEdgeSync(app, prefs.mode, revision, report);

  /* ---------- rebuild the real-data graph on index / prefs / anchor change ---------- */

  /**
   * Signature of everything `buildGpuGraph` actually reads. Display-only knobs
   * (node size, label threshold) are excluded so dragging a slider repaints the
   * existing layout instead of tearing it down and re-running the simulation.
   */
  const graphSignature = useMemo(() => {
    // Forces map onto the layout kernel in place (setOptions + reheat), so a
    // force-pref change must NOT rebuild the graph. Display-only knobs are
    // excluded the same way; filters / groups / local mode still shape the set.
    const { display, forces: _forces, ...rest } = prefs;
    return JSON.stringify({
      ...rest,
      display: { ...display, nodeSize: 0, labelThreshold: 0, linkThickness: 0, arrows: false },
    });
  }, [prefs]);

  useEffect(() => {
    const current = prefsRef.current;
    const rawGraph = app.metadata.getGraph();
    let built: GpuGraph;
    if (current.mode === "folder") {
      // Start from the shared filtered graph (exclude / orphans / existing-only),
      // then hand the plain resolved notes to the folder aggregator. Tag /
      // attachment aux halves are stripped: a folder node rolls up vault notes.
      const base = buildGpuGraph({
        graph: rawGraph,
        tagMap: app.metadata.getTagMap(),
        attachmentMap: app.metadata.getAttachmentMap(),
        prefs: current,
        anchorId: null,
        includeEdges: current.includeEdges && typeof app.metadata.getIncludeEdges === "function"
          ? app.metadata.getIncludeEdges().map((e) => ({ source: e.from, target: e.to }))
          : [],
      });
      const notes = base.nodes
        .filter((n) => n.resolved && isNoteNodeId(n.id))
        .map((n) => ({ id: n.id, label: n.label, resolved: n.resolved, degree: n.degree }));
      const entries: FolderEntry[] = report
        ? report.entries.map((e) => ({
            sourcePath: e.path,
            target: e.target,
            status: e.status,
          }))
        : folderEntriesFromGraphEdges(rawGraph.edges);
      const folder: GpuFolderResult = buildGpuFolderGraph({
        notes,
        entries,
        expanded: expandedRef.current,
        depthCap: current.folderDepth,
        showInternal: current.folderInternal,
        hidePseudo: current.folderHidePseudo,
        hideEmptyFolders: current.folderHideEmpty,
        resolveTarget: (target, sourcePath) =>
          app.metadata.resolveByKind({ target, kind: "wikilink", from: 0, to: 0 }, sourcePath),
      });
      built = folder.graph;
    } else {
      built = buildGpuGraph({
        graph: rawGraph,
        tagMap: app.metadata.getTagMap(),
        attachmentMap: app.metadata.getAttachmentMap(),
        prefs: current,
        anchorId: current.mode === "local" ? lastActiveFile : null,
        includeEdges: current.includeEdges && typeof app.metadata.getIncludeEdges === "function"
          ? app.metadata.getIncludeEdges().map((e) => ({ source: e.from, target: e.to }))
          : [],
      });
    }
    setGraph(built);
  }, [app, revision, lastActiveFile, graphSignature, expandedFolders, report]);

  /* ---------- client-side search filter on top of the built graph ---------- */

  const displayGraph = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return graph;
    const remap = new Map<number, number>();
    graph.nodes.forEach((n, i) => {
      if (n.label.toLowerCase().includes(q)) remap.set(i, remap.size);
    });
    const nodes = graph.nodes.filter((_, i) => remap.has(i));
    const edges = graph.edges
      .filter((e) => remap.has(e.source) && remap.has(e.target))
      .map((e) => ({
        ...e,
        source: remap.get(e.source) ?? 0,
        target: remap.get(e.target) ?? 0,
      }));
    return { nodes, edges };
  }, [graph, query]);
  displayGraphRef.current = displayGraph;

  /* ---------- picking index helpers (built from display positions) ---------- */

  const rebuildPick = useCallback((handle: AsyncLayoutHandle, graphData: GpuGraph) => {
    const count = graphData.nodes.length;
    const snapX = new Float32Array(count);
    const snapY = new Float32Array(count);
    const motion = motionRef.current;
    const now = performance.now();
    if (motion && motion.count === count) {
      motion.snapshotDisplay(now, snapX, snapY);
    } else if (handle.targets.count === count) {
      snapX.set(handle.targets.x);
      snapY.set(handle.targets.y);
    }
    const source: PositionSource = { count, x: snapX, y: snapY };
    pickRef.current = createPickIndex(source, graphData, prefsRef.current.display.nodeSize);
    pickSnapRef.current = { x: snapX, y: snapY };
  }, []);

  /**
   * Packed block membership is fixed at build time, but its bounding boxes are
   * not. After the layout moves nodes, refresh those boxes in place; no repack
   * or GPU re-upload is needed. O(n), run at settle only.
   */
  const refreshCullBounds = useCallback((handle: AsyncLayoutHandle) => {
    const layout = blockLayoutRef.current;
    if (!layout) return;
    const count = handle.targets.count;
    const motion = motionRef.current;
    let x = handle.targets.x;
    let y = handle.targets.y;
    if (motion && motion.count === count) {
      // Bounds must describe what is currently drawn, not the settled target
      // that the interpolation has not reached yet.
      const sx = new Float32Array(count);
      const sy = new Float32Array(count);
      motion.snapshotDisplay(performance.now(), sx, sy);
      x = sx;
      y = sy;
    }
    refreshBlockBounds(layout, x, y);
    refreshEdgeBounds(layout, x, y);
  }, []);

  /* ---------- async layout + pick index follow the displayed graph ---------- */

  useEffect(() => {
    // Match Canvas2D's forceManyBody().distanceMax(420) on vault-sized graphs.
    // Without it every degree-0 note keeps repelling the whole core and settles
    // on a huge circular shell: auto-fit then zooms far out, nodes become tiny
    // uniform beads and all labels drop below the LOD threshold. Very large
    // graphs skip the cutoff so Barnes-Hut keeps pruning aggressively.
    const forceOpts = mapForcesToOptions(prefsRef.current.forces);
    const layoutOpts: Partial<LayoutOptions> = {
      ...forceOpts,
      ...(displayGraph.nodes.length <= 4096 ? { repelCutoff: 420 } : {}),
    };
    const handle = createAsyncLayout(displayGraph, layoutOpts, benchOptsRef.current);
    handleRef.current = handle;
    pickTickRef.current = 0;
    settledRef.current = false;
    // Each rebuilt graph gets one fresh settle auto-fit; user wheel/pan/fit before
    // settle still overrides it via interactedRef. Programmatic fit never burns it.
    autoFitRef.current = true;
    interactedRef.current = false;

    const count = displayGraph.nodes.length;
    const targets = handle.targets ?? {
      count,
      x: new Float32Array(count),
      y: new Float32Array(count),
      version: 0,
    };
    const motion = new MotionController(
      count,
      targets,
      performance.now(),
      // Initial value only. The live switch is owned by the dedicated effect
      // below, so this effect must not re-run (and rebuild the async layout)
      // when the OS preference flips.
      { reducedMotion: reducedMotionRef.current },
    );
    motionRef.current = motion;

    blockLayoutRef.current = buildBlockLayout(
      targets.x,
      targets.y,
      displayGraph,
      prefsRef.current.display.nodeSize,
    );

    rewindRef.current = {
      fromX: new Float32Array(count),
      fromY: new Float32Array(count),
      toX: new Float32Array(count),
      toY: new Float32Array(count),
    };
    rebuildPick(handle, displayGraph);

    const offTick = handle.onTick(() => {
      pickTickRef.current += 1;
      // A layout tick moves positions: the pending frame must redraw.
      dirtyRef.current = true;
      const now = performance.now();
      const rewind = rewindRef.current;
      if (rewind) {
        motion.syncTargets(
          targets,
          now,
          targets.localWake ? WAKE_INTERPOLATION_MS : undefined,
        );
        motion.fillRewind(rewind.fromX, rewind.fromY, rewind.toX, rewind.toY);
        rendererRef.current?.rewind?.(rewind.fromX, rewind.fromY, rewind.toX, rewind.toY);
      }
      if (pickTickRef.current % PICK_REBUILD_EVERY === 0) {
        rebuildPick(handle, displayGraphRef.current);
        refreshCullBounds(handle);
        return;
      }
      const snap = pickSnapRef.current;
      if (snap && count > 0) {
        const stride = Math.max(1, Math.floor(count / PICK_SAMPLE));
        let drifted = false;
        for (let i = 0; i < count; i += stride) {
          const dx = motion.displayX(i, now) - snap.x[i];
          const dy = motion.displayY(i, now) - snap.y[i];
          if (Math.abs(dx) > PICK_MOVE_PX || Math.abs(dy) > PICK_MOVE_PX) {
            drifted = true;
            break;
          }
        }
        if (drifted) rebuildPick(handle, displayGraphRef.current);
      }
    });

    handle.start();
    rankedRef.current = displayGraph.nodes
      .map((n, i) => [i, n.degree] as const)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([i]) => i);
    rendererRef.current?.setBlockLayout?.(blockLayoutRef.current);
    rendererRef.current?.setGraph(displayGraph);
    rendererRef.current?.setLayout(handle.layout);
    if (firstBuildRef.current) {
      cameraRef.current = { x: 0, y: 0, k: 1 };
      firstBuildRef.current = false;
    }
    // A rebuilt graph (or rewound positions) always needs a fresh frame.
    dirtyRef.current = true;

    return () => {
      offTick();
      handle.destroy();
      handleRef.current = null;
      pickRef.current = null;
      pickSnapRef.current = null;
      motionRef.current = null;
      blockLayoutRef.current = null;
      rewindRef.current = null;
    };
    // `reducedMotion` is intentionally absent: it is read once through
    // `reducedMotionRef` above, and the dedicated effect below applies live
    // switches. Re-running this effect on that toggle would tear down and
    // rebuild the async layout instead of snapping to the target positions.
  }, [displayGraph, rebuildPick, refreshCullBounds]);

  /* ---------- reduced-motion live switch ---------- */

  const applyVisualTier = useCallback((cpuTier: string) => {
    const grade: VisualTier =
      cpuTier === "S" || cpuTier === "A" || cpuTier === "B" || cpuTier === "C" ? cpuTier : "C";
    const next = visualOverrideRef.current ?? grade;
    if (next !== visualTierRef.current) {
      visualTierRef.current = next;
      setVisualTier(next);
      dirtyRef.current = true;
    }
    rendererRef.current?.setVisualTier?.(next);
  }, []);

  useEffect(() => {
    motionRef.current?.setReducedMotion(reducedMotion, performance.now());
    // A camera tween in flight must be cancelled when reduced motion turns on,
    // so the camera snaps to the fit target instead of gliding.
    if (reducedMotion) {
      const tween = cameraTweenRef.current;
      if (tween) {
        cancelAnimationFrame(tween.raf);
        tween.active = false;
        cameraTweenRef.current = null;
      }
    }
    // The switch snaps (or releases) the interpolation: repaint the frame.
    dirtyRef.current = true;
  }, [reducedMotion]);

  // Display-only prefs (node size, tags/attachments, mode) refill the meta
  // buffer or reshuffle which nodes show; any such change wakes an idle loop.
  useEffect(() => {
    dirtyRef.current = true;
  }, [prefs]);

  /* ---------- viewport measurement (shared by creation and resize) ---------- */

  // A new renderer starts with a zero logical viewport and renders nothing until
  // resize() runs. Run the measurement when a renderer is created as well as on
  // size/DPR changes, so first mount and retry/context restoration both get a
  // viewport even when the backing store keeps its current size.
  const measure = useCallback(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const rect = container.getBoundingClientRect();
    // Ignore degenerate 0×0 / hidden container rects: never poison sizeRef to 1×1
    // (which would clamp fitBounds to MIN_K and fit to a bogus viewport).
    if (rect.width < 2 || rect.height < 2) return;
    const w = rect.width;
    const h = rect.height;
    const dpr = window.devicePixelRatio || 1;
    sizeRef.current = { width: w, height: h, dpr };
    const pxW = Math.round(w * dpr);
    const pxH = Math.round(h * dpr);
    const changed = canvas.width !== pxW || canvas.height !== pxH;
    const renderer = rendererRef.current;
    if (renderer) {
      // The renderer updates its logical viewport unconditionally and keeps
      // the same no-op guard around backing-store writes.
      renderer.resize(w, h, dpr);
    } else if (changed) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    if (changed) {
      if (labelRef.current) {
        labelRef.current.width = pxW;
        labelRef.current.height = pxH;
      }
      // The reset buffers must not reach the compositor as a black frame, and
      // the label overlay lost its backing store too: flag a repaint frame.
      dirtyRef.current = true;
      renderer?.render();
    }
    // If the layout already settled while the container was hidden/unmeasured,
    // fit once a real viewport size becomes available.
    if (settledRef.current && !interactedRef.current && autoFitRef.current) {
      fitToCameraRef.current?.();
    }
  }, []);

  /* ---------- fallback bookkeeping ---------- */

  const enterFallback = useCallback((reason: GpuCapability["reason"] | string) => {
    const renderer = rendererRef.current;
    if (renderer) {
      renderer.destroy();
      rendererRef.current = null;
    }
    setFallbackReason(typeof reason === "string" ? reason : "no-webgl2");
    setStatus("fallback");
  }, []);

  /* ---------- renderer creation (once per mount; re-runnable via retry) ---------- */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let renderer: GpuGraphRenderer | null = null;

    /**
     * Recovery ladder for a lost context: keep the renderer and let the
     * browser's `webglcontextrestored` rebuild it in place (picture identical,
     * no layout restart). Only when that path fails repeatedly do we rebuild
     * the renderer, and only after that do we hand the user the manual button.
     */
    const retryAfterFailedRecovery = () => {
      const failures = recoveryFailuresRef.current + 1;
      recoveryFailuresRef.current = failures;
      if (failures >= MAX_AUTO_RECOVERIES) {
        recoveryFailuresRef.current = 0;
        enterFallback("context-lost");
        return;
      }
      setStatus("checking");
      setRetryTick((n) => n + 1);
    };

    const clearRecoveryTimer = () => {
      if (recoveryTimerRef.current !== null) {
        clearTimeout(recoveryTimerRef.current);
        recoveryTimerRef.current = null;
      }
    };

    const onLost = () => {
      if (recoveryTimerRef.current !== null) return;
      setStatus("recovering");
      // A context that never comes back would otherwise leave a frozen canvas;
      // treat the silence as a failed attempt.
      recoveryTimerRef.current = setTimeout(() => {
        recoveryTimerRef.current = null;
        retryAfterFailedRecovery();
      }, RECOVERY_TIMEOUT_MS);
    };

    const onRestored = () => {
      clearRecoveryTimer();
      recoveryFailuresRef.current = 0;
      setStatus("ready");
      // The restored context rebuilt every GL object: the next frame must draw.
      dirtyRef.current = true;
      measure();
    };

    const onRestoreFailed = () => {
      clearRecoveryTimer();
      retryAfterFailedRecovery();
    };

    try {
      renderer = new GpuGraphRenderer(canvas, {
        onContextLost: onLost,
        onContextRestored: onRestored,
        onContextRestoreFailed: onRestoreFailed,
      });
    } catch {
      enterFallback("no-webgl2");
      return;
    }
    if (!renderer.available || renderer.capability.reason) {
      const reason = renderer.capability.reason ?? "no-webgl2";
      renderer.destroy();
      renderer = null;
      enterFallback(reason);
      return;
    }
    rendererRef.current = renderer;
    paletteRef.current = readPalette(containerRef.current ?? canvas);
    renderer.setPalette(paletteRef.current);
    renderer.setBlockLayout?.(blockLayoutRef.current);
    renderer.setGraph(displayGraphRef.current);
    if (handleRef.current) renderer.setLayout(handleRef.current.layout);
    renderer.setCamera(cameraRef.current);
    renderer.setSelection(selectionRef.current);
    renderer.setVisualTier?.(visualTierRef.current);
    renderer.setReducedMotion?.(reducedMotionRef.current);
    measure();
    setStatus("ready");
    return () => {
      clearRecoveryTimer();
      renderer?.destroy();
      rendererRef.current = null;
    };
    // retry bumps the effect to probe a fresh renderer after a failed recovery
  }, [retryTick, enterFallback, measure]);

  /* ---------- pointer / wheel helpers ---------- */

  const localPoint = (e: PointerEvent | WheelEvent) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    const left = rect?.left ?? 0;
    const top = rect?.top ?? 0;
    return { sx: e.clientX - left, sy: e.clientY - top };
  };

  const pickAt = (sx: number, sy: number): number => {
    const renderer = rendererRef.current;
    let hit = renderer?.pick(sx, sy) ?? -1;
    if (hit >= 0) return hit;
    const world = screenToWorld(cameraRef.current, sizeRef.current, sx, sy);
    return pickRef.current?.pickAt(world.x, world.y, Math.max(6, 6 / Math.max(cameraRef.current.k, 0.05))) ?? -1;
  };

  const openNode = (index: number) => {
    const node = displayGraphRef.current.nodes[index];
    if (!node || !node.resolved || !isNoteNodeId(node.id)) return;
    app.workspace.openFile(node.id);
  };

  /** Folder-mode: unfold / fold a folder super-node (no file tab opens). */
  const toggleFolder = (index: number) => {
    const node = displayGraphRef.current.nodes[index];
    const key = node?.folderId ?? folderKeyOfNodeId(node?.id ?? "");
    if (!key) return;
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  /** A picked node that is a folder super-node toggles its fold; notes open. */
  const activateNode = (index: number) => {
    const node = displayGraphRef.current.nodes[index];
    if (node && node.folderId !== undefined) {
      toggleFolder(index);
      return;
    }
    openNode(index);
  };

  const cancelCameraTween = useCallback(() => {
    const tween = cameraTweenRef.current;
    if (tween) {
      cancelAnimationFrame(tween.raf);
      tween.active = false;
      cameraTweenRef.current = null;
    }
  }, []);

  /**
   * Eased camera move to `target`. Under reduced motion it lands immediately.
   * The shared render loop reads `cameraRef` every frame, so the tween only
   * mutates the ref; no per-node work is scheduled here.
   */
  const fitWithEase = useCallback(
    (target: CameraState) => {
      cancelCameraTween();
      if (reducedMotionRef.current) {
        cameraRef.current = target;
        dirtyRef.current = true;
        return;
      }
      const from = { ...cameraRef.current };
      const tween = {
        active: true,
        from,
        to: { ...target },
        startAt: performance.now(),
        raf: 0,
      };
      cameraTweenRef.current = tween;
      const tick = () => {
        const t = Math.min(1, (performance.now() - tween.startAt) / FIT_EASE_MS);
        const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        cameraRef.current = {
          x: from.x + (target.x - from.x) * e,
          y: from.y + (target.y - from.y) * e,
          k: from.k + (target.k - from.k) * e,
        };
        dirtyRef.current = true;
        if (t < 1) {
          tween.raf = requestAnimationFrame(tick);
        } else {
          tween.active = false;
          cameraTweenRef.current = null;
        }
      };
      tween.raf = requestAnimationFrame(tick);
    },
    [cancelCameraTween],
  );

  /** Programmatic settle fit: applies once per armed layout WITHOUT marking user interaction. */
  const fitToCamera = useCallback((): boolean => {
    const layout = handleRef.current?.layout ?? null;
    if (!layout) return false;
    if (sizeRef.current.width < 2 || sizeRef.current.height < 2) return false;
    fitWithEase(fitBounds(layout.bounds(), sizeRef.current, FIT_PADDING));
    autoFitRef.current = false;
    dirtyRef.current = true;
    return true;
  }, [fitWithEase]);

  useEffect(() => {
    fitToCameraRef.current = fitToCamera;
  }, [fitToCamera]);

  /** Explicit user fit (toolbar button / double-click): fit and mark this layout user-owned. */
  const fitView = useCallback(() => {
    fitToCamera();
    interactedRef.current = true;
    autoFitRef.current = false;
    dirtyRef.current = true;
  }, [fitToCamera]);

  /* ---------- prefs mutation helpers (CPU-compatible persistence) ---------- */

  /** Force-pref change: remap onto the live kernel and reheat in place — no graph rebuild. */
  const setForce = useCallback((key: keyof GraphForces, v: number) => {
    setPrefs((p) => ({ ...p, forces: { ...p.forces, [key]: v } }));
    const next = { ...prefsRef.current.forces, [key]: v };
    const handle = handleRef.current;
    if (handle) {
      handle.setOptions(mapForcesToOptions(next));
      handle.reheat();
    }
    dirtyRef.current = true;
  }, []);

  const setDisplay = useCallback(
    (key: keyof GraphPrefs["display"], v: number | boolean) => {
      setPrefs((p) => ({ ...p, display: { ...p.display, [key]: v } }));
      dirtyRef.current = true;
    },
    [],
  );

  const setFilter = useCallback((key: keyof GraphPrefs["filters"], v: boolean) => {
    setPrefs((p) => ({ ...p, filters: { ...p.filters, [key]: v } }));
  }, []);

  const setGroups = useCallback((groups: GraphGroup[]) => {
    setPrefs((p) => ({ ...p, groups }));
    dirtyRef.current = true;
  }, []);

  const addGroup = useCallback(() => {
    setGroups([...prefsRef.current.groups, { query: "", color: "#e5534b" }]);
  }, [setGroups]);

  const updateGroup = useCallback(
    (index: number, patch: Partial<GraphGroup>) => {
      setGroups(prefsRef.current.groups.map((g, gi) => (gi === index ? { ...g, ...patch } : g)));
    },
    [setGroups],
  );

  const removeGroup = useCallback(
    (index: number) => {
      setGroups(prefsRef.current.groups.filter((_, gi) => gi !== index));
    },
    [setGroups],
  );

  const resetSettings = useCallback(() => {
    setPrefs((p) => ({
      ...p,
      forces: { ...DEFAULT_PREFS.forces },
      display: { ...DEFAULT_PREFS.display },
    }));
    const handle = handleRef.current;
    if (handle) {
      handle.setOptions(mapForcesToOptions(DEFAULT_PREFS.forces));
      handle.reheat();
    }
    dirtyRef.current = true;
  }, []);

  const slider = (
    testid: string,
    labelKey: Parameters<typeof t>[0],
    range: { min: number; max: number; step: number },
    value: number,
    onChange: (v: number) => void,
  ) => (
    <label className="gpu-slider gpu-slider-column">
      <span className="gpu-slider-row">
        <span className="gpu-slider-label">{t(labelKey)}</span>
        <span className="gpu-slider-value" data-testid={`${testid}-value`}>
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

  /* ---------- interaction listeners ---------- */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const { sx, sy } = localPoint(e);
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* pointer already gone */
      }
      if (e.shiftKey) {
        dragRef.current = { kind: "box", startSX: sx, startSY: sy };
        return;
      }
      const hit = pickAt(sx, sy);
      if (hit >= 0) {
        dragRef.current = { kind: "node", index: hit, moved: false, woke: false, startSX: sx, startSY: sy };
        selectionRef.current.selected = hit;
      } else {
        dragRef.current = {
          kind: "pan",
          moved: false,
          startSX: sx,
          startSY: sy,
          origin: { ...cameraRef.current },
        };
      }
      // Selection changed (or a pan/box is starting): wake the idle loop.
      dirtyRef.current = true;
    };

    const onPointerMove = (e: PointerEvent) => {
      const { sx, sy } = localPoint(e);
      const d = dragRef.current;
      if (d) {
        // A pan, a node drag or a rubber-band box all move what is drawn.
        dirtyRef.current = true;
        const dx = sx - d.startSX;
        const dy = sy - d.startSY;
        if (d.kind === "node") {
          if (Math.abs(dx) > CLICK_SLOP || Math.abs(dy) > CLICK_SLOP) {
            d.moved = true;
            interactedRef.current = true;
            autoFitRef.current = false;
          }
          // request a 1–2 hop neighbourhood relayout once per drag (#20 pool).
          if (d.moved && !d.woke) {
            d.woke = true;
            settledRef.current = false;
            handleRef.current?.wake([d.index]);
          }
          const world = screenToWorld(cameraRef.current, sizeRef.current, sx, sy);
          handleRef.current?.pin(d.index, world.x, world.y);
          motionRef.current?.pinDisplay(d.index, world.x, world.y);
          rendererRef.current?.pinDisplay?.(d.index, world.x, world.y);
        } else if (d.kind === "pan") {
          if (Math.abs(dx) > CLICK_SLOP || Math.abs(dy) > CLICK_SLOP) d.moved = true;
          cameraRef.current = panBy(d.origin, dx, dy);
          interactedRef.current = true;
          autoFitRef.current = false;
        } else {
          const w0 = screenToWorld(cameraRef.current, sizeRef.current, d.startSX, d.startSY);
          const w1 = screenToWorld(cameraRef.current, sizeRef.current, sx, sy);
          const box =
            pickRef.current?.boxSelect(
              Math.min(w0.x, w1.x),
              Math.min(w0.y, w1.y),
              Math.max(w0.x, w1.x),
              Math.max(w0.y, w1.y),
            ) ?? [];
          selectionRef.current.boxed = box;
          setBoxed(box);
        }
        return;
      }
      const hit = pickAt(sx, sy);
      hoverRef.current = hit >= 0 ? hit : null;
      selectionRef.current.hovered = hoverRef.current;
      // Hover highlight changed: wake the idle loop.
      dirtyRef.current = true;
    };

    const onPointerUp = (e: PointerEvent) => {
      const d = dragRef.current;
      dragRef.current = null;
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {
        /* fine */
      }
      if (d?.kind === "node") {
        handleRef.current?.unpin(d.index);
        if (d.moved) {
          const handle = handleRef.current;
          if (handle) rebuildPick(handle, displayGraphRef.current);
        } else {
          activateNode(d.index);
        }
      }
      dirtyRef.current = true;
    };

    const onPointerLeave = () => {
      if (dragRef.current) return;
      hoverRef.current = null;
      selectionRef.current.hovered = null;
      dirtyRef.current = true;
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { sx, sy } = localPoint(e);
      const factor = Math.exp(-e.deltaY * 0.0015);
      const next = zoomAtCursor(cameraRef.current, factor, sx, sy, sizeRef.current);
      next.k = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next.k));
      cameraRef.current = next;
      interactedRef.current = true;
      autoFitRef.current = false;
      // Zoom moves the camera: wake the idle loop.
      dirtyRef.current = true;
    };

    const onDblClick = () => fitView();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        selectionRef.current.boxed = [];
        setBoxed([]);
        dirtyRef.current = true;
      }
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener("pointerleave", onPointerLeave);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("dblclick", onDblClick);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("dblclick", onDblClick);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [fitView, rebuildPick]);

  /* ---------- resize (dpr-aligned canvases) ---------- */

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(container);
    }
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [status, measure]);

  /* ---------- theme changes re-read CSS vars ---------- */

  useEffect(() => {
    const off = app.events.on("theme:changed", () => {
      paletteRef.current = readPalette(containerRef.current);
      rendererRef.current?.setPalette(paletteRef.current);
      dirtyRef.current = true;
    });
    return off;
  }, [app]);

  /* ---------- label overlay (display positions, not targets) ---------- */

  const drawLabels = () => {
    const labelCanvas = labelRef.current;
    const handle = handleRef.current;
    if (!labelCanvas || !handle) return;
    const ctx = labelCanvas.getContext("2d");
    if (!ctx) return;
    const { width, height, dpr } = sizeRef.current;
    const now = performance.now();
    const motion = motionRef.current;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const lodInput: LodInput = {
      camera: cameraRef.current,
      viewport: { width, height },
      hovered: hoverRef.current,
      selected: selectionRef.current.selected,
      anchor: null,
      ranked: rankedRef.current,
      maxLabels: MAX_LABELS,
      threshold: prefsRef.current.display.labelThreshold,
    };
    const ids = selectLabels(lodInput, handle.layout, displayGraphRef.current);
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillStyle = paletteRef.current.label;

    // `selectLabels` already returns hovered / selected / anchor first, so its
    // order is the placement priority: a kept label never loses its box to a
    // lower-ranked neighbour.
    const candidates: LabelCandidate[] = [];
    for (const i of ids) {
      const node = displayGraphRef.current.nodes[i];
      if (!node) continue;
      const dx = motion ? motion.displayX(i, now) : handle.layout.x[i];
      const dy = motion ? motion.displayY(i, now) : handle.layout.y[i];
      const pt = worldToScreen(cameraRef.current, sizeRef.current, dx, dy);
      candidates.push({ index: i, text: node.label, sx: pt.x, sy: pt.y });
    }
    const placed = placeLabels(candidates, {
      viewport: { width, height },
      measure: (text) => ctx.measureText(text).width,
      lineHeight: LABEL_LINE_HEIGHT,
      maxWidth: LABEL_MAX_WIDTH,
      maxLines: LABEL_MAX_LINES,
    });

    ctx.textBaseline = "top";
    for (const label of placed) {
      for (let line = 0; line < label.lines.length; line++) {
        ctx.fillText(label.lines[line], label.x, label.y + line * LABEL_LINE_HEIGHT + 1);
      }
    }
  };

  /* ---------- rAF loop: render only; the async handle owns the simulation ---------- */

  useEffect(() => {
    let cancelled = false;
    let prev = performance.now();
    let prevMotionActive = false;

    const loop = () => {
      if (cancelled) return;
      const renderer = rendererRef.current;
      const bench = benchRef.current;
      const handle = bench.handle ?? handleRef.current;
      const now = performance.now();
      let frameDrawn = false;

      if (renderer && handle) {
        if (!settledRef.current && handle.settled()) {
          settledRef.current = true;
          handle.stop();
          // #57: positions are final, so refresh the block-cull bounds and the
          // display-position pick index before the camera moves.
          refreshCullBounds(handle);
          rebuildPick(handle, displayGraphRef.current);
          // #68/#77: the settled bbox is neither centered at the origin nor 1:1
          // with the viewport. Bbox-fit once here, matching GraphView's first
          // settle, unless the user already panned/zoomed/fit manually.
          if (!interactedRef.current && autoFitRef.current) {
            if (sizeRef.current.width < 2 || sizeRef.current.height < 2) measure();
            fitToCamera();
          }
          // The final settled frame must be drawn even if the motion layer was
          // already at rest when the settle fired.
          dirtyRef.current = true;
        }

        const motion = benchMotionRef.current ?? motionRef.current;
        // Keep drawing while the motion layer is still interpolating (intro
        // fade or a rewind). Once it has reached its end state, only an explicit
        // state change — the dirty flag — wakes another frame; an idle loop then
        // skips `render()` and `drawLabels()` instead of redrawing the same
        // picture every rAF (F-03).
        const motionActive = !!motion && !motion.settled(now);
        if (prevMotionActive && !motionActive && settledRef.current) {
          // Interpolation has just finished gliding onto the final targets: refresh
          // block-cull bounds and the pick index on the exact final display
          // positions (settle-time refresh above reads the initial rewind frame).
          refreshCullBounds(handle);
          rebuildPick(handle, displayGraphRef.current);
          dirtyRef.current = true;
        }
        prevMotionActive = motionActive;
        const needsRender = dirtyRef.current || motionActive;

        if (needsRender) {
          dirtyRef.current = false;
          frameDrawn = true;
          const t = motion ? motion.t(now) : 1;
          const intro = motion ? motion.introAlpha(now) : 1;
          renderer.setMotion?.(t, intro);

          // coarse block-grid cull: O(blocks) per frame, never O(n).
          const blockLayout = benchBlockLayoutRef.current ?? blockLayoutRef.current;
          const graphData = bench.graph ?? displayGraphRef.current;
          const pad = maxNodeRadius(graphData, prefsRef.current.display.nodeSize);
          const visible = blockLayout
            ? visibleBlocks(blockLayout, cameraRef.current, sizeRef.current, pad)
            : null;
          const visibleEdgeSet = blockLayout
            ? {
                normal: visibleEdgeBlocks(blockLayout.edgeBlocks.normal, cameraRef.current, sizeRef.current),
                broken: visibleEdgeBlocks(blockLayout.edgeBlocks.broken, cameraRef.current, sizeRef.current),
                include: visibleEdgeBlocks(blockLayout.edgeBlocks.include, cameraRef.current, sizeRef.current),
              }
            : null;
          renderer.setVisibleBlocks?.(visible);
          renderer.setVisibleEdgeBlocks?.(visibleEdgeSet);
          // Display size is a meta-buffer refill, so it can change mid-layout
          // without restarting the simulation.
          renderer.setNodeScale?.(prefsRef.current.display.nodeSize);
          renderer.setLinkThickness?.(prefsRef.current.display.linkThickness);
          renderer.setArrows?.(prefsRef.current.display.arrows);
          renderer.setCamera(cameraRef.current);
          renderer.setSelection(selectionRef.current);
          renderer.render();

          // Label overlay reads the same display positions as the GL frame.
          drawLabels();

          // HUD: rolling frame-time window + engine stats, refreshed on a cadence.
          const dt = now - prev;
          if (dt > 0 && dt < 1000) {
            frameTimesRef.current.push(dt);
            if (frameTimesRef.current.length > FRAME_WINDOW) {
              frameTimesRef.current.shift();
            }
          }
          hudClockRef.current += dt;
          if (hudClockRef.current >= HUD_REFRESH_MS) {
            hudClockRef.current = 0;
            const summary = summarizeFrames(frameTimesRef.current);
            const rawStats = typeof handle.stats === "function" ? handle.stats() : null;
            const stats: LayoutStats = rawStats ?? {
              workers: 0,
              cores: 0,
              sab: false,
              wasm: false,
              tier: "C",
              tierReason: "",
              frozen: false,
              tickMedianMs: 0,
              tickP95Ms: 0,
              tickCount: 0,
              queueDepth: 0,
              droppedTicks: 0,
            };
            applyVisualTier(stats.tier);
            const visibleCount = visible ? visibleNodeCount(visible) : graphData.nodes.length;
            const visibleEdgeCountNow = visibleEdgeSet
              ? visibleEdgeCount(visibleEdgeSet.normal) + visibleEdgeCount(visibleEdgeSet.broken)
              : graphData.edges.length;
            setHud({
              workers: stats.workers,
              cores: stats.cores,
              sab: stats.sab,
              wasm: stats.wasm,
              tier: stats.tier,
              tierReason: stats.tierReason,
              frozen: stats.frozen,
              medianMs: summary.medianMs,
              p95Ms: summary.p95Ms,
              p99Ms: summary.p99Ms,
              onePercentLowMs: summary.onePercentLowMs,
              visible: visibleCount,
              total: graphData.nodes.length,
              visibleEdges: visibleEdgeCountNow,
              totalEdges: graphData.edges.length,
            });
          }
        }
      }
      prev = now;

      // FPS counts only actually submitted frames; idle skip frames must not
      // inflate it. After an idle gap the sample window starts fresh so the
      // first frame on wake is not measured against a stale clock.
      if (frameDrawn) {
        const fps = fpsRef.current;
        if (fps.windowStart !== 0 && now - fps.windowStart > 2000) {
          fps.frames = 0;
          fps.windowStart = now;
        }
        fps.frames += 1;
        if (fps.windowStart === 0) fps.windowStart = now;
        if (now - fps.windowStart >= 1000) {
          fps.fps = Math.round((fps.frames * 1000) / (now - fps.windowStart));
          fps.frames = 0;
          fps.windowStart = now;
          setHudFps(fps.fps);
        }
      }
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------- dev/E2E benchmark hook (gated behind `gpu-bench=1`) ---------- */

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("gpu-bench") !== "1") return;

    const nextFrame = () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });

    const load = async (nodeCount: number, edgeCount: number, seed = 1): Promise<void> => {
      const rng = benchRng(seed);
      const safeNodes = Math.max(0, Math.floor(nodeCount));
      const nodes: GpuNode[] = [];
      const degree = new Array<number>(safeNodes).fill(0);
      for (let i = 0; i < safeNodes; i++) {
        nodes.push({ id: `bench:node-${i}`, label: `bench ${i}`, resolved: true, degree: 0 });
      }
      const edges: GpuEdge[] = [];
      const safeEdges = Math.max(0, Math.floor(edgeCount));
      for (let e = 0; e < safeEdges; e++) {
        if (safeNodes === 0) break;
        const a = Math.floor(rng() * safeNodes);
        let b = Math.floor(rng() * safeNodes);
        if (b === a) b = (b + 1) % safeNodes;
        edges.push({ source: a, target: b, broken: false });
        degree[a] += 1;
        degree[b] += 1;
      }
      nodes.forEach((n, i) => {
        n.degree = degree[i];
      });
      const benchGraph: GpuGraph = { nodes, edges };

      benchRef.current.handle?.destroy();
      const benchHandle = createAsyncLayout(benchGraph, undefined, benchOptsRef.current);
      benchRef.current = { graph: benchGraph, handle: benchHandle };
      benchHandle.start();
      wireBench(benchGraph, benchHandle);
    };

    /**
     * Wire the synthetic bench graph through the same motion / culling / pick
     * path the production layout uses, so HUD visible/total and the block-grid
     * cull ratio are measured on the rendered graph rather than an empty one.
     */
    const wireBench = (benchGraph: GpuGraph, benchHandle: AsyncLayoutHandle): void => {
      const count = benchGraph.nodes.length;
      const targets = benchHandle.targets ?? {
        count,
        x: new Float32Array(count),
        y: new Float32Array(count),
        version: 0,
      };
      const motion = new MotionController(
        count,
        targets,
        performance.now(),
        { reducedMotion: reducedMotionRef.current },
      );
      motionRef.current = motion;
      benchMotionRef.current = motion;
      const blockLayout = buildBlockLayout(
        targets.x,
        targets.y,
        benchGraph,
        prefsRef.current.display.nodeSize,
      );
      blockLayoutRef.current = blockLayout;
      benchBlockLayoutRef.current = blockLayout;
      const rewind = {
        fromX: new Float32Array(count),
        fromY: new Float32Array(count),
        toX: new Float32Array(count),
        toY: new Float32Array(count),
      };
      rewindRef.current = rewind;
      benchRewindRef.current = rewind;
      handleRef.current = benchHandle;
      displayGraphRef.current = benchGraph;
      rebuildPick(benchHandle, benchGraph);
      rankedRef.current = benchGraph.nodes
        .map((n, i) => [i, n.degree] as const)
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .map(([i]) => i);

      if (benchOffTickRef.current) {
        benchOffTickRef.current();
        benchOffTickRef.current = null;
      }
      const offTick = benchHandle.onTick(() => {
        dirtyRef.current = true;
        const now = performance.now();
        const rewind = benchRewindRef.current;
        if (rewind) {
          motion.syncTargets(
            targets,
            now,
            targets.localWake ? WAKE_INTERPOLATION_MS : undefined,
          );
          motion.fillRewind(rewind.fromX, rewind.fromY, rewind.toX, rewind.toY);
          rendererRef.current?.rewind?.(rewind.fromX, rewind.fromY, rewind.toX, rewind.toY);
        }
        // Bench does not hover/pick: skip the per-tick CPU index rebuild that
        // the production path throttles to every PICK_REBUILD_EVERY ticks.
      });
      benchOffTickRef.current = offTick;

      rendererRef.current?.setBlockLayout?.(blockLayout);
      rendererRef.current?.setGraph(benchGraph);
      rendererRef.current?.setLayout(benchHandle.layout);
    };

    const run = async (frames = 300): Promise<BenchResult> => {
      const { graph: benchGraph, handle: benchHandle } = benchRef.current;
      if (!benchGraph || !benchHandle) throw new Error("bench: call load() before run()");
      const renderer = rendererRef.current;

      for (let i = 0; i < 30; i++) await nextFrame();

      const samples: number[] = [];
      let prev = performance.now();
      const sampleCount = Math.max(1, Math.floor(frames));
      for (let i = 0; i < sampleCount; i++) {
        await nextFrame();
        const now = performance.now();
        samples.push(now - prev);
        prev = now;
      }
      const summary = summarizeFrames(samples);
      const gpu = renderer?.capability.renderer ?? "unknown";
      const { width, height, dpr } = sizeRef.current;
      return {
        nodes: benchGraph.nodes.length,
        edges: benchGraph.edges.length,
        frames: samples.length,
        samples,
        medianMs: summary.medianMs,
        p95Ms: summary.p95Ms,
        p99Ms: summary.p99Ms,
        onePercentLowMs: summary.onePercentLowMs,
        fps: summary.medianMs > 0 ? Math.round(1000 / summary.medianMs) : 0,
        gpu,
        dpr,
        width,
        height,
        mode: benchHandle.mode,
      };
    };

    const stop = (): void => {
      benchRef.current.handle?.stop();
    };

    const api: GpuBench = { load, run, stop };
    window.__adkmGpuBench = api;

    return () => {
      delete window.__adkmGpuBench;
      if (benchOffTickRef.current) {
        benchOffTickRef.current();
        benchOffTickRef.current = null;
      }
      benchRef.current.handle?.destroy();
      benchRef.current = { graph: null, handle: null };
      benchMotionRef.current = null;
      benchBlockLayoutRef.current = null;
      benchRewindRef.current = null;
    };
  }, [rebuildPick]);

  // Read-only E2E probe (mirrors GraphView's __geodeGraphCamera / __geodeFolderGraph):
  // reports current display-interpolated positions and camera without mutating state.
  useEffect(() => {
    const g = globalThis as unknown as {
      __geodeGpuGraph?: () => Record<string, unknown> | null;
    };
    g.__geodeGpuGraph = () => {
      const handle = handleRef.current;
      if (!handle || status === "fallback") return null;
      const motion = motionRef.current;
      const now = performance.now();
      const count = displayGraphRef.current.nodes.length;
      const xs = new Float32Array(count);
      const ys = new Float32Array(count);
      if (motion && motion.count === count) {
        motion.snapshotDisplay(now, xs, ys);
      } else {
        for (let i = 0; i < count; i++) {
          xs[i] = handle.layout.x[i];
          ys[i] = handle.layout.y[i];
        }
      }
      return {
        status,
        mode: prefsRef.current.mode,
        settled: settledRef.current,
        interacted: interactedRef.current,
        camera: { ...cameraRef.current },
        cameraTweening: cameraTweenRef.current?.active ?? false,
        size: { width: sizeRef.current.width, height: sizeRef.current.height },
        nodeSize: prefsRef.current.display.nodeSize,
        prefs: { ...prefsRef.current },
        nodes: displayGraphRef.current.nodes.map((n, i) => ({ id: n.id, degree: n.degree, x: xs[i], y: ys[i] })),
        edges: displayGraphRef.current.edges.map((e) => ({ source: e.source, target: e.target, broken: e.broken })),
      };
    };
    return () => {
      delete g.__geodeGpuGraph;
    };
  }, [status]);

  // Cancel any in-flight camera tween on unmount.
  useEffect(() => {
    return () => {
      const tween = cameraTweenRef.current;
      if (tween) cancelAnimationFrame(tween.raf);
    };
  }, []);

  /* ---------- render ---------- */

  const counts = countsOf(displayGraph);
  const reasonText = fallbackReason
    ? t(REASON_KEYS[fallbackReason as NonNullable<GpuCapability["reason"]>] ?? "app.gpuReasonUnknown")
    : t("app.gpuReasonUnknown");

  const onRetry = () => {
    setFallbackReason(null);
    setStatus("checking");
    setRetryTick((n) => n + 1);
  };

  const sabText = hud.sab ? "on" : "off";
  const wasmText = hud.wasm ? "on" : "off";

  return (
    <div
      className="gpu-graph-view"
      data-gpu-graph-view={status}
      data-gpu-graph-nodes={counts.nodes}
      data-gpu-visual-tier={visualTier}
    >
      {status === "fallback" && (
        <div className="gpu-fallback-banner" role="alert" data-testid="gpu-fallback-banner">
          <span className="gpu-fallback-title">{t("app.gpuFallbackTitle")}</span>
          <span className="gpu-fallback-reason">{reasonText}</span>
          <button type="button" data-testid="gpu-retry" onClick={onRetry}>
            {t("app.gpuRetry")}
          </button>
        </div>
      )}
      {status !== "fallback" && (
        <div ref={containerRef} className="gpu-stage">
          <div className="gpu-toolbar" data-testid="gpu-toolbar">
            <div className="gpu-mode-toggle">
              <button
                type="button"
                className={prefs.mode === "global" ? "is-active" : ""}
                data-testid="gpu-mode-global"
                onClick={() => setPrefs((p) => ({ ...p, mode: "global" }))}
              >
                {t("graph.global")}
              </button>
              <button
                type="button"
                className={prefs.mode === "local" ? "is-active" : ""}
                data-testid="gpu-mode-local"
                onClick={() => setPrefs((p) => ({ ...p, mode: "local" }))}
              >
                {t("graph.local")}
              </button>
              <button
                type="button"
                className={prefs.mode === "folder" ? "is-active" : ""}
                data-testid="gpu-mode-folder"
                onClick={() => setPrefs((p) => ({ ...p, mode: "folder" }))}
              >
                {t("graph.folder")}
              </button>
            </div>
            <input
              className="gpu-search"
              data-testid="gpu-search"
              placeholder={t("app.gpuSearch")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className={settingsOpen ? "gpu-settings-btn is-active" : "gpu-settings-btn"}
              data-testid="gpu-settings"
              title={t("graph.settings")}
              aria-pressed={settingsOpen}
              onClick={() => setSettingsOpen((open) => !open)}
            >
              ⚙
            </button>
            <button
              type="button"
              className="gpu-fit-btn"
              data-testid="gpu-fit"
              onClick={fitView}
              title={t("app.gpuResetView")}
            >
              {t("app.gpuResetView")}
            </button>
            <div className="gpu-hud" data-testid="gpu-hud">
              <span>
                {t("app.gpuNodes")}: {counts.nodes}
              </span>
              <span>
                {t("app.gpuEdges")}: {counts.edges}
              </span>
              <span>
                {t("app.gpuFps")}: {hudFps}
              </span>
              <span data-testid="gpu-hud-layout" className="gpu-hud-detail gpu-hud-detail-layout">
                workers {hud.workers} · 核 {hud.cores} · SAB {sabText} · WASM {wasmText} ·{" "}
                {hud.tier}
                {hud.tierReason ? ` (${hud.tierReason})` : ""}
              </span>
              <span data-testid="gpu-hud-frametime" className="gpu-hud-detail gpu-hud-detail-frametime">
                med {hud.medianMs.toFixed(1)} / p95 {hud.p95Ms.toFixed(1)} / p99{" "}
                {hud.p99Ms.toFixed(1)} / 1% {hud.onePercentLowMs.toFixed(1)} ms · visible{" "}
                {hud.visible}/{hud.total}
              </span>
              <span data-testid="gpu-hud-visible-edges" className="gpu-hud-detail gpu-hud-detail-frametime">
                edges visible {hud.visibleEdges}/{hud.totalEdges}
              </span>
              {prefs.mode === "folder" && folderEdgeSync.computing && (
                <span data-testid="gpu-folder-computing" className="gpu-hud-detail gpu-hud-detail-frametime">
                  {t("graph.folderEdgesComputing")}
                </span>
              )}
              {boxed.length > 0 && (
                <span className="gpu-hud-detail gpu-hud-detail-frametime">
                  {t("app.gpuBoxCount", { n: String(boxed.length) })}
                </span>
              )}
            </div>
          </div>
          {settingsOpen && (
            <div className="gpu-settings-panel" data-testid="gpu-settings-panel">
              <div className="gpu-settings-group">
                <span className="gpu-settings-heading">{t("graph.forces")}</span>
                {slider("gpu-force-center", "graph.forceCenter", GRAPH_RANGES.center, prefs.forces.center, (v) => setForce("center", v))}
                {slider("gpu-force-circle", "graph.forceCircle", GRAPH_RANGES.circle, prefs.forces.circle, (v) => setForce("circle", v))}
                {slider("gpu-force-repel", "graph.forceRepel", GRAPH_RANGES.repel, prefs.forces.repel, (v) => setForce("repel", v))}
                {slider("gpu-force-link", "graph.forceLink", GRAPH_RANGES.linkForce, prefs.forces.linkForce, (v) => setForce("linkForce", v))}
                {slider("gpu-force-link-distance", "graph.linkDistance", GRAPH_RANGES.linkDistance, prefs.forces.linkDistance, (v) => setForce("linkDistance", v))}
              </div>
              <div className="gpu-settings-group">
                <span className="gpu-settings-heading">{t("graph.display")}</span>
                {slider("gpu-node-size", "graph.nodeSize", GRAPH_RANGES.nodeSize, prefs.display.nodeSize, (v) => setDisplay("nodeSize", v))}
                {slider("gpu-link-thickness", "graph.linkThickness", GRAPH_RANGES.linkThickness, prefs.display.linkThickness, (v) => setDisplay("linkThickness", v))}
                {slider("gpu-label-threshold", "graph.textFade", GRAPH_RANGES.labelThreshold, prefs.display.labelThreshold, (v) => setDisplay("labelThreshold", v))}
                <label className="gpu-toggle">
                  <input type="checkbox" data-testid="gpu-arrows" checked={prefs.display.arrows} onChange={(e) => setDisplay("arrows", e.target.checked)} />
                  <span>{t("graph.arrows")}</span>
                </label>
                <label className="gpu-toggle">
                  <input type="checkbox" data-testid="gpu-tags" checked={prefs.display.tags} onChange={(e) => setDisplay("tags", e.target.checked)} />
                  <span>{t("graph.showTags")}</span>
                </label>
                <label className="gpu-toggle">
                  <input type="checkbox" data-testid="gpu-attachments" checked={prefs.display.attachments} onChange={(e) => setDisplay("attachments", e.target.checked)} />
                  <span>{t("graph.showAttachments")}</span>
                </label>
                <label className="gpu-toggle">
                  <input type="checkbox" data-testid="gpu-include-edges" checked={prefs.includeEdges} onChange={(e) => setPrefs((p) => ({ ...p, includeEdges: e.target.checked }))} />
                  <span>{t("graph.showIncludeEdges")}</span>
                </label>
              </div>
              {prefs.mode === "local" && (
                <div className="gpu-settings-group">
                  <span className="gpu-settings-heading">{t("graph.localLinks")}</span>
                  <label className="gpu-toggle">
                    <input type="checkbox" data-testid="gpu-local-outgoing" checked={prefs.outgoing} onChange={(e) => setPrefs((p) => ({ ...p, outgoing: e.target.checked }))} />
                    <span>{t("graph.localOutgoing")}</span>
                  </label>
                  <label className="gpu-toggle">
                    <input type="checkbox" data-testid="gpu-local-incoming" checked={prefs.incoming} onChange={(e) => setPrefs((p) => ({ ...p, incoming: e.target.checked }))} />
                    <span>{t("graph.localIncoming")}</span>
                  </label>
                  <label className="gpu-toggle">
                    <input type="checkbox" data-testid="gpu-local-neighbor" checked={prefs.neighborLinks} onChange={(e) => setPrefs((p) => ({ ...p, neighborLinks: e.target.checked }))} />
                    <span>{t("graph.localNeighbor")}</span>
                  </label>
                  <select
                    className="gpu-depth-select"
                    data-testid="gpu-depth"
                    value={prefs.depth}
                    onChange={(e) => setPrefs((p) => ({ ...p, depth: Number(e.target.value) }))}
                  >
                    {[1, 2, 3, 4, 5].map((n) => (
                      <option key={n} value={n}>
                        {t("graph.depthLevel", { n: String(n) })}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {prefs.mode === "folder" && (
                <div className="gpu-settings-group">
                  <span className="gpu-settings-heading">{t("graph.folder")}</span>
                  <label className="gpu-toggle">
                    <input type="checkbox" data-testid="gpu-folder-internal" checked={prefs.folderInternal} onChange={(e) => setPrefs((p) => ({ ...p, folderInternal: e.target.checked }))} />
                    <span>{t("graph.folderInternal")}</span>
                  </label>
                  <label className="gpu-toggle">
                    <input type="checkbox" data-testid="gpu-folder-hide-empty" checked={prefs.folderHideEmpty} onChange={(e) => setPrefs((p) => ({ ...p, folderHideEmpty: e.target.checked }))} />
                    <span>{t("graph.folderHideEmpty")}</span>
                  </label>
                  <label className="gpu-toggle">
                    <input type="checkbox" data-testid="gpu-folder-hide-pseudo" checked={prefs.folderHidePseudo} onChange={(e) => setPrefs((p) => ({ ...p, folderHidePseudo: e.target.checked }))} />
                    <span>{t("graph.folderHidePseudo")}</span>
                  </label>
                  <select
                    className="gpu-depth-select"
                    data-testid="gpu-folder-depth"
                    value={prefs.folderDepth}
                    onChange={(e) => setPrefs((p) => ({ ...p, folderDepth: Number(e.target.value) }))}
                  >
                    {[1, 2, 3, 4, 5].map((n) => (
                      <option key={n} value={n}>
                        {t("graph.folderExpandTo", { n: String(n) })}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="gpu-settings-group">
                <span className="gpu-settings-heading">{t("graph.filters")}</span>
                <label className="gpu-toggle">
                  <input type="checkbox" data-testid="gpu-filter-existing" checked={prefs.filters.existingOnly} onChange={(e) => setFilter("existingOnly", e.target.checked)} />
                  <span>{t("graph.filterExisting")}</span>
                </label>
                <label className="gpu-toggle">
                  <input type="checkbox" data-testid="gpu-filter-orphans" checked={prefs.filters.orphans} onChange={(e) => setFilter("orphans", e.target.checked)} />
                  <span>{t("graph.filterOrphans")}</span>
                </label>
              </div>
              <div className="gpu-settings-group">
                <span className="gpu-settings-heading">{t("graph.groups")}</span>
                {prefs.groups.map((group, i) => (
                  <div className="gpu-group-row" key={i}>
                    <input
                      type="color"
                      data-testid="gpu-group-color"
                      value={group.color}
                      onChange={(e) => updateGroup(i, { color: e.target.value })}
                    />
                    <input
                      type="text"
                      data-testid="gpu-group-query"
                      placeholder={t("graph.groupQuery")}
                      value={group.query}
                      onChange={(e) => updateGroup(i, { query: e.target.value })}
                    />
                    <button
                      type="button"
                      data-testid="gpu-group-remove"
                      title={t("graph.groupRemove")}
                      onClick={() => removeGroup(i)}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <button type="button" className="gpu-group-add" data-testid="gpu-group-add" onClick={addGroup}>
                  {t("graph.groupAdd")}
                </button>
              </div>
              <button type="button" className="gpu-settings-reset" data-testid="gpu-settings-reset" onClick={resetSettings}>
                {t("graph.resetSettings")}
              </button>
            </div>
          )}
          <canvas ref={canvasRef} className="gpu-canvas" data-testid="gpu-canvas" />
          <canvas ref={labelRef} className="gpu-label-layer" data-testid="gpu-labels" />
        </div>
      )}
      {status === "fallback" && <GraphView />}
    </div>
  );
}
