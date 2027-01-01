/**
 * Graph view persisted prefs (R78, ㊵) — type + validation + localStorage, split
 * out of GraphView so the parse/clamp logic is unit-testable (and probe-driven).
 *
 * Backward compatible: an old `{mode,depth,showAll}` blob (or any missing/corrupt
 * field) falls back to the defaults below — forces/display simply default in.
 */
import type { GraphNode, GraphEdge, LinkRefStatus } from "@core/types";
import { parseGroupRules, type GraphGroupRule } from "./graphGroupRules";

export interface GraphForces {
  /** pull toward the origin (forceCenter strength) */
  center: number;
  /** R276: radial force strength that pulls the graph into a circular envelope */
  circle: number;
  /** node repulsion magnitude (applied as a NEGATIVE forceManyBody strength) */
  repel: number;
  /** link strength (forceLink strength) */
  linkForce: number;
  /** ideal edge length (forceLink distance) */
  linkDistance: number;
}
export interface GraphDisplay {
  /** node-radius multiplier */
  nodeSize: number;
  /** base edge stroke width (css px, before zoom division) */
  linkThickness: number;
  /** zoom level above which all labels show (and fade-in anchor) */
  labelThreshold: number;
  /** draw directional arrowheads on edges */
  arrows: boolean;
  /** R99: show tags as their own (green) nodes, linked to the notes that use them */
  tags: boolean;
  /** R101: show attachments as their own (yellow) nodes, linked to the notes referencing them */
  attachments: boolean;
}
/** #324 P1: three-state edge filter for the CPU global/local graph.
 *  `resolved` folds resolved + anchor-missing (effective), matching the folder-mode
 *  three-state legend. */
export type GraphStatusFilter = "all" | "resolved" | "broken" | "unresolved";
/** #324 P1: degree-based node filter. */
export type GraphDegreeFilter = "all" | "outgoing" | "incoming" | "orphan";

export interface GraphFilters {
  /** show notes with no connections (degree 0). Obsidian default: ON */
  orphans: boolean;
  /** show ONLY existing files — hide linked-but-missing (unresolved) notes.
   *  Obsidian default: OFF (non-existent linked notes are shown) */
  existingOnly: boolean;
  /** #324 P1: keep only edges of this three-state verdict. `all` = no status filter. */
  statusFilter: GraphStatusFilter;
  /** #324 P1: keep only nodes matching this degree profile. `all` defers to the
   *  `orphans` checkbox above. */
  degreeFilter: GraphDegreeFilter;
}

/** #324 P1: edge verdict bucket shared by the CPU graph's status filter and the
 *  shortest-path hop list. `anchor-missing` counts as effective (resolved). */
export type GraphEdgeStatus = "resolved" | "broken" | "unresolved";

/** Map a reference-check status (with the plain getGraph `kind: "broken"` fallback)
 *  onto the three-state bucket used by the CPU graph. Pure. */
export function edgeStatusBucket(
  status: LinkRefStatus | undefined,
  edgeKind: string | undefined,
): GraphEdgeStatus {
  if (status === "broken") return "broken";
  if (status === "unresolved") return "unresolved";
  if (status === "resolved" || status === "anchor-missing") return "resolved";
  return edgeKind === "broken" ? "broken" : "resolved";
}

/** Stable map key for a (source, target) edge. */
export function edgeKey(source: string, target: string): string {
  return `${source}${"\u0000"}${target}`;
}

/**
 * #387: split include-assembly edges out of the ordinary link edge list so they
 * can be drawn as an independent dotted bucket. Pure; when `includeKeys` is
 * empty every edge stays `normal` (zero regression).
 */
export function partitionIncludeEdges<E extends { source: string; target: string }>(
  edges: readonly E[],
  includeKeys: ReadonlySet<string>,
): { normal: E[]; include: E[] } {
  if (includeKeys.size === 0) return { normal: [...edges], include: [] };
  const normal: E[] = [];
  const include: E[] = [];
  for (const e of edges) {
    (includeKeys.has(edgeKey(e.source, e.target)) ? include : normal).push(e);
  }
  return { normal, include };
}
/** R90 (㊵): a colour group — nodes matching `query` are filled with `color`.
 *  `query` supports `path:<folder>` (folder prefix on the node path) or bare text
 *  (case-insensitive substring on the node label). `color` is `#rrggbb`. */
export interface GraphGroup {
  query: string;
  color: string;
}

/** #324 P3: time dimension mode. `off` = no time coloring/filtering;
 *  `color` = tint nodes by recency (recent / older / unknown);
 *  `filter` = keep only nodes modified within the recent window (unknown kept). */
export type GraphTimeMode = "off" | "color" | "filter";

export interface GraphTimePrefs {
  mode: GraphTimeMode;
  /** recent window in days; older nodes are "older" (filtered out in `filter` mode). */
  recentDays: number;
}

/** #324 P3: deterministic community/color-band detection toggle. */
export interface GraphClusterPrefs {
  enabled: boolean;
}

/** #324 P3: statistics insights panel state (collapsed + Top-N degree size). */
export interface GraphInsightsPrefs {
  collapsed: boolean;
  topN: number;
}

export interface GraphPrefs {
  mode: "global" | "local" | "folder";
  /** R103: local-mode BFS depth (hops from the anchor), 1–5 (Obsidian range). */
  depth: number;
  /** R103: in local mode, follow outgoing links (anchor → notes it links to). default on. */
  outgoing: boolean;
  /** R103: in local mode, follow incoming links (notes that link to the anchor). default on. */
  incoming: boolean;
  /** R110: in local mode, show links BETWEEN neighbours (not just to the anchor). default on. */
  neighborLinks: boolean;
  /** Folder mode: max folder depth drawn (root = 0, top-level = 1). default 1. */
  folderDepth: number;
  /** Folder mode: draw same-folder references as thin internal edges. default on. */
  folderInternal: boolean;
  /** Folder mode: hide directories with no notes in their subtree. default on. */
  folderHideEmpty: boolean;
  /** Folder mode: hide the unattributable-target pseudo bucket. default off. */
  folderHidePseudo: boolean;
  showAll: boolean;
  forces: GraphForces;
  display: GraphDisplay;
  filters: GraphFilters;
  groups: GraphGroup[];
  /** #324 P2: colour-group rules (preset + custom). Legacy `groups` migrates in. */
  groupRules: GraphGroupRule[];
  /** #324 P3: time dimension (color by recency / recent-window filter). */
  time: GraphTimePrefs;
  /** #324 P3: deterministic community/color-band detection. */
  clusters: GraphClusterPrefs;
  /** #324 P3: statistics insights panel. */
  insights: GraphInsightsPrefs;
  /** #388: draw `include::` composition edges. Default OFF (zero regression). */
  includeEdges: boolean;
  /** #387: draw AsciiDoc `include::` assembly edges as their own dotted bucket.
   *  Default OFF for zero regression (old blobs + fresh prefs stay unchanged). */
}


/** Upper bound for the persisted folder depth cap (toolbar offers 1–5 plus full depth). */
export const FOLDER_DEPTH_MAX = 8;

/** Slider ranges (also the clamp bounds for parseGraphPrefs). */
export const GRAPH_RANGES = {
  center: { min: 0, max: 0.3, step: 0.01 },
  circle: { min: 0, max: 0.25, step: 0.01 },
  repel: { min: 20, max: 600, step: 10 },
  linkForce: { min: 0, max: 1, step: 0.05 },
  linkDistance: { min: 20, max: 200, step: 5 },
  nodeSize: { min: 0.5, max: 3, step: 0.1 },
  linkThickness: { min: 0.5, max: 4, step: 0.5 },
  labelThreshold: { min: 0.3, max: 2, step: 0.1 },
} as const;

/** #324 P3: time-window + insights panel clamp bounds. */
export const GRAPH_TIME_RANGES = {
  recentDays: { min: 1, max: 365 },
  topN: { min: 5, max: 50 },
} as const;

/** Selectable recent-day windows offered in the time settings row. */
export const TIME_DAY_OPTIONS: readonly number[] = [7, 30, 90, 180];

/** Thumb-centre fill percentage (0..100) for the custom graph range track (#274). */
export function sliderFillPercent(value: number, range: { min: number; max: number }): string {
  if (range.max <= range.min) return "0";
  const pct = ((value - range.min) / (range.max - range.min)) * 100;
  return String(Math.min(100, Math.max(0, pct)));
}

/** Display a slider value at the precision implied by its step, without float noise (#274). */
export function formatSliderValue(value: number, step: number): string {
  const decimals = (String(step).split(".")[1] ?? "").length;
  return value.toFixed(decimals);
}

// frozen (incl. nested) so the parse/reset paths that hand back DEFAULT_PREFS by
// reference can never be mutated into corrupting the defaults (review nit).
export const DEFAULT_PREFS: GraphPrefs = Object.freeze({
  mode: "global",
  depth: 1,
  // both directions on = the prior undirected local BFS (zero regression)
  outgoing: true,
  incoming: true,
  // neighbour-to-neighbour links shown = prior behaviour (zero regression)
  neighborLinks: true,
  // folder mode: only root-level folders expanded by default; same-folder thin edges on
  folderDepth: 1,
  folderInternal: true,
  folderHideEmpty: true,
  folderHidePseudo: false,
  showAll: false,
  forces: Object.freeze({ center: 0.06, circle: 0.06, repel: 200, linkForce: 0.5, linkDistance: 70 }),
  display: Object.freeze({ nodeSize: 1, linkThickness: 1, labelThreshold: 0.8, arrows: false, tags: false, attachments: false }),
  // defaults = "show everything" (zero regression vs the pre-R84 unfiltered graph)
  filters: Object.freeze({ orphans: true, existingOnly: false, statusFilter: "all", degreeFilter: "all" }),
  // no colour groups by default → every resolved node keeps the accent (zero regression)
  groups: Object.freeze([]) as unknown as GraphGroup[],
  groupRules: Object.freeze([]) as unknown as GraphGroupRule[],
  time: Object.freeze({ mode: "off", recentDays: 30 }),
  clusters: Object.freeze({ enabled: false }),
  insights: Object.freeze({ collapsed: false, topN: 10 }),
  includeEdges: false,
}) as GraphPrefs;

/** #323 visual-density preset: a one-shot bundle of force + display tuning.
 *  The preset name is not persisted; applying a preset just writes its values
 *  into `forces`/`display` like any other slider tweak. */
export type GraphDensityPreset = "compact" | "balanced" | "spacious";

/** Force/display values each density preset patches. All values sit inside
 *  {@link GRAPH_RANGES}; `balanced` mirrors {@link DEFAULT_PREFS} exactly. */
export interface GraphDensityPresetValues {
  forces: GraphForces;
  display: Pick<GraphDisplay, "nodeSize" | "linkThickness" | "labelThreshold">;
}

export const GRAPH_DENSITY_PRESETS: Record<GraphDensityPreset, GraphDensityPresetValues> = {
  compact: {
    forces: { center: 0.06, circle: 0.06, repel: 120, linkForce: 0.5, linkDistance: 55 },
    display: { nodeSize: 0.85, linkThickness: 0.9, labelThreshold: 0.9 },
  },
  balanced: {
    forces: { ...DEFAULT_PREFS.forces },
    display: { ...DEFAULT_PREFS.display },
  },
  spacious: {
    forces: { center: 0.06, circle: 0.06, repel: 320, linkForce: 0.5, linkDistance: 95 },
    display: { nodeSize: 1.1, linkThickness: 1.1, labelThreshold: 0.7 },
  },
};

/** Patch `forces`/`display` with a density preset, leaving mode, filters and
 *  colour groups untouched. Pure; returns a new prefs object. */
export function applyDensityPreset(
  prefs: GraphPrefs,
  preset: GraphDensityPreset,
): GraphPrefs {
  const p = GRAPH_DENSITY_PRESETS[preset] ?? GRAPH_DENSITY_PRESETS.balanced;
  return {
    ...prefs,
    forces: { ...p.forces },
    display: { ...prefs.display, ...p.display },
  };
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

const STATUS_FILTERS: readonly GraphStatusFilter[] = ["all", "resolved", "broken", "unresolved"];
const DEGREE_FILTERS: readonly GraphDegreeFilter[] = ["all", "outgoing", "incoming", "orphan"];
const TIME_MODES: readonly GraphTimeMode[] = ["off", "color", "filter"];

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

const PREFS_KEY = "geode.graphPrefs";

function num(v: unknown, fallback: number, range: { min: number; max: number }): number {
  return typeof v === "number" && Number.isFinite(v)
    ? Math.min(range.max, Math.max(range.min, v))
    : fallback;
}

/** Validate + clamp a raw localStorage string (or null) into a GraphPrefs.
 *  Any missing/out-of-range field falls back to its default. */
export function parseGraphPrefs(raw: string | null): GraphPrefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const f = (p.forces ?? {}) as Record<string, unknown>;
    const d = (p.display ?? {}) as Record<string, unknown>;
    const fl = (p.filters ?? {}) as Record<string, unknown>;
    const tm = (p.time ?? {}) as Record<string, unknown>;
    const cl = (p.clusters ?? {}) as Record<string, unknown>;
    const insp = (p.insights ?? {}) as Record<string, unknown>;
    const D = DEFAULT_PREFS;
    // R90: keep only well-formed groups (string query + #rrggbb color); cap the
    // count so a corrupt blob can't blow up the settings list / draw batching.
    const legacyGroups: GraphGroup[] = Array.isArray(p.groups)
      ? (p.groups as unknown[])
          .filter(
            (g): g is GraphGroup =>
              !!g &&
              typeof (g as GraphGroup).query === "string" &&
              HEX_RE.test((g as GraphGroup).color),
          )
          .map((g) => ({ query: g.query, color: g.color }))
          .slice(0, 24)
      : [];
    return {
      // #324 P3: old blobs have no time/clusters/insights → defaults (off / off / expanded)
      time: {
        mode: oneOf(tm.mode, TIME_MODES, D.time.mode),
        recentDays: Math.round(num(tm.recentDays, D.time.recentDays, GRAPH_TIME_RANGES.recentDays)),
      },
      clusters: { enabled: cl.enabled === true },
      insights: {
        collapsed: insp.collapsed === true,
        topN: Math.round(num(insp.topN, D.insights.topN, GRAPH_TIME_RANGES.topN)),
      },
      mode: p.mode === "local" ? "local" : p.mode === "folder" ? "folder" : "global",
      // R103: depth 1–5 (old blobs stored 1|2; clamp + round any out-of-range value)
      depth: typeof p.depth === "number" && Number.isFinite(p.depth)
        ? Math.min(5, Math.max(1, Math.round(p.depth)))
        : 1,
      // R103: default ON unless explicitly false (old blobs without the keys → both on)
      outgoing: p.outgoing !== false,
      incoming: p.incoming !== false,
      neighborLinks: p.neighborLinks !== false,
      // #271: folder depth cap 1–8 (toolbar 1–5 + dynamic full depth), default 1
      folderDepth: typeof p.folderDepth === "number" && Number.isFinite(p.folderDepth)
        ? Math.min(FOLDER_DEPTH_MAX, Math.max(1, Math.round(p.folderDepth)))
        : 1,
      folderInternal: p.folderInternal !== false,
      folderHideEmpty: p.folderHideEmpty !== false,
      folderHidePseudo: p.folderHidePseudo === true,
      showAll: p.showAll === true,
      forces: {
        center: num(f.center, D.forces.center, GRAPH_RANGES.center),
        circle: num(f.circle, D.forces.circle, GRAPH_RANGES.circle),
        repel: num(f.repel, D.forces.repel, GRAPH_RANGES.repel),
        linkForce: num(f.linkForce, D.forces.linkForce, GRAPH_RANGES.linkForce),
        linkDistance: num(f.linkDistance, D.forces.linkDistance, GRAPH_RANGES.linkDistance),
      },
      display: {
        nodeSize: num(d.nodeSize, D.display.nodeSize, GRAPH_RANGES.nodeSize),
        linkThickness: num(d.linkThickness, D.display.linkThickness, GRAPH_RANGES.linkThickness),
        labelThreshold: num(d.labelThreshold, D.display.labelThreshold, GRAPH_RANGES.labelThreshold),
        arrows: d.arrows === true,
        tags: d.tags === true,
        attachments: d.attachments === true,
      },
      filters: {
        // default ON unless explicitly false; old blobs (no `filters`) keep "show all"
        orphans: fl.orphans !== false,
        existingOnly: fl.existingOnly === true,
        // #324 P1: new filter dimensions default to "all" (old blobs → unfiltered)
        statusFilter: oneOf(fl.statusFilter, STATUS_FILTERS, D.filters.statusFilter),
        degreeFilter: oneOf(fl.degreeFilter, DEGREE_FILTERS, D.filters.degreeFilter),
      },
      // R90: keep only well-formed groups (string query + #rrggbb color); cap the
      // count so a corrupt blob can't blow up the settings list / draw batching.
      // #324 P2: legacy groups also seed the new rule list when `groupRules` is absent.
      groups: legacyGroups,
      groupRules: parseGroupRules(p.groupRules, legacyGroups, p.groupRules !== undefined),
      includeEdges: p.includeEdges === true,
      // #387: old blobs without the key keep assembly edges OFF (zero regression).
    };
  } catch {
    return DEFAULT_PREFS; // corrupt → defaults
  }
}

/**
 * R90 (㊵): the colour a resolved node should be filled with — the first group
 * whose query matches, else `defaultColor`. Pure (exported for the probe).
 * `path:<folder>` matches the node path's folder prefix; bare text is a
 * case-insensitive substring match on the node label (basename).
 */
export function nodeGroupColor(
  node: { id: string; label: string },
  groups: readonly GraphGroup[],
  defaultColor: string,
): string {
  for (const g of groups) {
    const q = g.query.trim();
    if (!q) continue;
    if (q.startsWith("path:")) {
      const folder = q.slice(5).trim().replace(/^\/+|\/+$/g, "");
      if (folder && node.id.startsWith(folder + "/")) return g.color;
    } else if (node.label.toLowerCase().includes(q.toLowerCase())) {
      return g.color;
    }
  }
  return defaultColor;
}

/** R276: per-node radial target radius for the circle force. Hub nodes get a
 *  smaller radius (pulled inward), leaves get a larger radius (pushed outward),
 *  so the settled graph forms a filled circular cloud rather than a hollow ring.
 *  Pure; exported for the probe.
 */
export function circleTargetRadius(
  node: { degree: number },
  nodeCount: number,
  maxDegree: number,
): number {
  const base = Math.min(720, Math.max(160, 40 + Math.sqrt(nodeCount) * 12));
  const degreeWeight = maxDegree > 0 ? Math.sqrt(node.degree) / Math.sqrt(maxDegree) : 0;
  return base * (0.45 + 0.55 * (1 - Math.max(0, Math.min(1, degreeWeight))));
}

/**
 * R84 (㊵): pure client-side graph filtering — drop unresolved (linked-but-missing)
 * nodes when `existingOnly`, then apply the #324 P1 three-state + degree filters.
 * Orphan-ness is computed AFTER existingOnly so a note linked only to missing notes
 * becomes an orphan (matches Obsidian). Pure; does not mutate input.
 *
 * `edgeStatus` (optional) maps `edgeKey(source, target)` to the three-state verdict;
 * edges without an entry fall back to their plain `kind` (`"broken"`). Exported
 * for the probe + unit testability.
 */
export function applyGraphFilters<
  N extends { id: string; resolved: boolean },
  E extends { source: string; target: string; kind?: string },
>(
  nodes: readonly N[],
  edges: readonly E[],
  filters: GraphFilters,
  edgeStatus?: ReadonlyMap<string, GraphEdgeStatus>,
): { nodes: N[]; edges: E[] } {
  let n: readonly N[] = nodes;
  let e: readonly E[] = edges;

  if (filters.existingOnly) {
    n = n.filter((x) => x.resolved);
    const keep = new Set(n.map((x) => x.id));
    e = e.filter((x) => keep.has(x.source) && keep.has(x.target));
  }

  // #324 P1: three-state edge filter (effective / broken / unresolved).
  if (filters.statusFilter !== "all") {
    e = e.filter((x) => {
      const bucket =
        edgeStatus?.get(edgeKey(x.source, x.target)) ?? edgeStatusBucket(undefined, x.kind);
      return bucket === filters.statusFilter;
    });
  }

  // degree over the current kept edge set
  const outgoing = new Set<string>();
  const incoming = new Set<string>();
  const deg = new Map<string, number>();
  for (const x of e) {
    outgoing.add(x.source);
    incoming.add(x.target);
    deg.set(x.source, (deg.get(x.source) ?? 0) + 1);
    deg.set(x.target, (deg.get(x.target) ?? 0) + 1);
  }

  // #324 P1: degree-based node filter. `all` defers to the legacy `orphans` toggle.
  if (filters.degreeFilter === "outgoing") {
    n = n.filter((x) => outgoing.has(x.id));
  } else if (filters.degreeFilter === "incoming") {
    n = n.filter((x) => incoming.has(x.id));
  } else if (filters.degreeFilter === "orphan") {
    n = n.filter((x) => (deg.get(x.id) ?? 0) === 0);
  } else if (!filters.orphans) {
    n = n.filter((x) => (deg.get(x.id) ?? 0) > 0); // orphans have no edges → edges stay valid
  }

  const keep = new Set(n.map((x) => x.id));
  e = e.filter((x) => keep.has(x.source) && keep.has(x.target));
  return { nodes: [...n], edges: [...e] };
}

/**
 * R99/R101: shared builder for an "aux" half of the graph — one resolved node per
 * map key (id `prefix+key`, label via `labelOf`, degree = # of kept referencing notes)
 * + a note→key edge for every (note, key) pair whose note is in `keptNotes` (so
 * excluded/filtered notes don't drag an aux node in). `resolved: true` so the
 * existing-files-only filter keeps them. Pure. The only thing tags (R99) and
 * attachments (R101) vary is the id prefix + how the key maps to a label.
 */
function buildAuxGraph(
  map: Map<string, Set<string>>,
  keptNotes: Set<string>,
  prefix: string,
  labelOf: (key: string) => string,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  for (const [key, paths] of map) {
    let degree = 0;
    for (const path of paths) {
      if (!keptNotes.has(path)) continue;
      edges.push({ source: path, target: prefix + key });
      degree++;
    }
    if (degree > 0) nodes.push({ id: prefix + key, label: labelOf(key), resolved: true, degree });
  }
  return { nodes, edges };
}

/**
 * R110 (㊵ 续): the edges rendered for a graph — kept iff BOTH endpoints are in the
 * displayed node set, and (local mode, `neighborLinks` OFF, anchor present) only those
 * INCIDENT to the anchor — i.e. hide links between two non-anchor neighbours (Obsidian's
 * "Neighbor links" off = show just the anchor's star). `neighborLinks` ON or no anchor
 * (global mode) → all kept edges (zero regression). Pure (exported for the probe + rebuild).
 */
export function localEdges<E extends { source: string; target: string }>(
  edges: readonly E[],
  keptIds: ReadonlySet<string>,
  anchor: string | null,
  neighborLinks: boolean,
): E[] {
  const within = edges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target));
  if (neighborLinks || anchor === null) return within;
  return within.filter((e) => e.source === anchor || e.target === anchor);
}

/**
 * R103 (㊵ 续续续续续): the set of node ids reachable from `anchor` within `depth` hops,
 * following edges in the enabled directions — `outgoing` walks source→target (notes the
 * anchor links to), `incoming` walks target→source (notes that link to the anchor). Both
 * on = the prior undirected local BFS (zero regression); both off = just the anchor.
 * `anchor` is always included. Pure (exported for the probe + the local-mode rebuild).
 */
export function localSubgraph(
  edges: readonly { source: string; target: string }[],
  anchor: string,
  depth: number,
  dirs: { outgoing: boolean; incoming: boolean },
): Set<string> {
  const out = new Map<string, string[]>();
  const inc = new Map<string, string[]>();
  for (const e of edges) {
    (out.get(e.source) ?? out.set(e.source, []).get(e.source)!).push(e.target);
    (inc.get(e.target) ?? inc.set(e.target, []).get(e.target)!).push(e.source);
  }
  const visited = new Set<string>([anchor]);
  let frontier = [anchor];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      const neighbors: string[] = [];
      if (dirs.outgoing) neighbors.push(...(out.get(id) ?? []));
      if (dirs.incoming) neighbors.push(...(inc.get(id) ?? []));
      for (const nb of neighbors) {
        if (!visited.has(nb)) {
          visited.add(nb);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return visited;
}

/** R99: tag node ids are prefixed (mirrors the `unresolved:` id-encoding convention)
 *  so consumers (draw, hover) can tell a tag node from a note without a shape change. */
export const TAG_PREFIX = "tag:";

/** R99 (㊵ 续续续): the tag half of the graph — one green node per tag (label `#<name>`),
 *  note→tag edges for kept notes. See buildAuxGraph. */
export function buildTagGraph(
  tagMap: Map<string, Set<string>>,
  keptNotes: Set<string>,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  return buildAuxGraph(tagMap, keptNotes, TAG_PREFIX, (tag) => "#" + tag);
}

/** R101: attachment node ids are prefixed (mirrors `tag:`/`unresolved:`) so draw/click
 *  can tell an attachment from a note; the suffix is the real vault path, so openNode
 *  strips the prefix to open the actual file. */
export const ATTACHMENT_PREFIX = "attachment:";

/** R101 (㊵ 续续续续): the attachment half of the graph — one yellow node per referenced
 *  attachment (label = basename), note→attachment edges for kept notes. The map's keys
 *  are real vault paths (metadata.getAttachmentMap). See buildAuxGraph. */
export function buildAttachmentGraph(
  attachmentMap: Map<string, Set<string>>,
  keptNotes: Set<string>,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  return buildAuxGraph(attachmentMap, keptNotes, ATTACHMENT_PREFIX, (p) =>
    p.slice(p.lastIndexOf("/") + 1),
  );
}

export function loadPrefs(): GraphPrefs {
  try {
    return parseGraphPrefs(localStorage.getItem(PREFS_KEY));
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(p: GraphPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable — fine */
  }
}
