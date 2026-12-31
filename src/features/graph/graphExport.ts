/**
 * #324 P2: export the CURRENTLY VISIBLE subgraph as SVG / PNG / adjacency JSON.
 *
 * Pure builders + a small canvas painter; no new dependency. Only the nodes and
 * edges the view has actually rendered (post-filter, post-sample) are exported.
 * Edges carry the three-state verdict (effective / broken / unresolved); nodes
 * keep their resolved flag and a coarse kind (note / tag / attachment / folder /
 * unresolved).
 *
 * SVG markup and JSON are generated directly; PNG is painted onto a caller
 * supplied 2D canvas (the view's offscreen export canvas) and encoded by the
 * caller via `canvas.toBlob`. No animation is introduced (`prefers-reduced-motion`
 * is irrelevant to a static snapshot).
 */
import {
  ATTACHMENT_PREFIX,
  edgeStatusBucket,
  TAG_PREFIX,
  type GraphEdgeStatus,
} from "./graphPrefs";

export type ExportNodeKind = "note" | "tag" | "attachment" | "folder" | "unresolved";

export interface ExportNode {
  id: string;
  label: string;
  kind: ExportNodeKind;
  resolved: boolean;
  degree: number;
  x: number;
  y: number;
}

export interface ExportEdge {
  source: string;
  target: string;
  /** three-state verdict; `"none"` when the edge carries no usable status. */
  status: GraphEdgeStatus | "none";
  directed: true;
  count?: number;
}

export interface ExportGraph {
  meta: {
    format: "adkm-graph-export";
    version: 1;
    exportedAt: string;
    nodeCount: number;
    edgeCount: number;
  };
  nodes: ExportNode[];
  edges: ExportEdge[];
  adjacency: Record<string, string[]>;
}

/** Minimal structural shape the exporter reads from the rendered state. */
export interface ExportSourceNode {
  id: string;
  label: string;
  resolved: boolean;
  degree: number;
  x?: number;
  y?: number;
  nodeKind?: "folder" | "doc";
}
export interface ExportSourceLink {
  source: string | number | ExportSourceNode;
  target: string | number | ExportSourceNode;
  kind?: "broken";
  linkKind?: "folder" | "doc" | "doc-folder" | "internal" | "member";
  status?: string;
  count?: number;
}

const PALETTE = {
  bg: "#262626",
  text: "#dadada",
  accent: "#8b7cf6",
  tag: "#3aa655",
  attachment: "#e0b341",
  folder: "#6b6b6b",
  unresolved: "#8b7cf6",
  broken: "#e06c75",
  edge: "#444444",
} as const;

function nodeKind(node: ExportSourceNode): ExportNodeKind {
  if (node.id.startsWith(TAG_PREFIX)) return "tag";
  if (node.id.startsWith(ATTACHMENT_PREFIX)) return "attachment";
  if (node.nodeKind === "folder") return "folder";
  if (!node.resolved) return "unresolved";
  return "note";
}

/** Resolve a link endpoint to an id (object datum after simulation join). */
function endpointId(end: string | number | ExportSourceNode): string | null {
  if (typeof end === "object") return end && typeof end.id === "string" ? end.id : null;
  return end === null || end === undefined ? null : String(end);
}

/**
 * Build the visible export model from rendered nodes/links. Layout-only
 * `member` edges and dangling endpoints are dropped. Pure; does not mutate input.
 */
export function buildExportGraph(
  nodes: readonly ExportSourceNode[],
  links: readonly ExportSourceLink[],
  exportedAt = new Date().toISOString(),
): ExportGraph {
  const kept = new Map<string, ExportNode>();
  for (const n of nodes) {
    kept.set(n.id, {
      id: n.id,
      label: n.label,
      kind: nodeKind(n),
      resolved: n.resolved,
      degree: n.degree,
      x: n.x ?? 0,
      y: n.y ?? 0,
    });
  }

  const edges: ExportEdge[] = [];
  const adjacency: Record<string, string[]> = {};
  for (const l of links) {
    if (l.linkKind === "member") continue;
    const source = endpointId(l.source);
    const target = endpointId(l.target);
    if (!source || !target || !kept.has(source) || !kept.has(target)) continue;
    const status = edgeStatusBucket(undefined, l.kind);
    edges.push({
      source,
      target,
      status:
        l.status === "resolved" || l.status === "broken" || l.status === "unresolved"
          ? l.status
          : status,
      directed: true,
      ...(typeof l.count === "number" && l.count > 1 ? { count: l.count } : {}),
    });
    (adjacency[source] ??= []).push(target);
  }

  return {
    meta: {
      format: "adkm-graph-export",
      version: 1,
      exportedAt,
      nodeCount: kept.size,
      edgeCount: edges.length,
    },
    nodes: [...kept.values()],
    edges,
    adjacency,
  };
}

/** Pretty-print the export model as adjacency-list JSON. */
export function exportAdjacencyJson(graph: ExportGraph): string {
  return JSON.stringify(graph, null, 2);
}

/* ------------------------------------------------------------------ */
/* SVG                                                                 */
/* ------------------------------------------------------------------ */

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function boundsOf(nodes: readonly ExportNode[]): Bounds | null {
  if (nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x);
    maxY = Math.max(maxY, n.y);
  }
  return { minX, minY, maxX, maxY };
}

const STATUS_STROKE: Record<GraphEdgeStatus | string, string | undefined> = {
  resolved: PALETTE.edge,
  broken: PALETTE.broken,
  unresolved: PALETTE.unresolved,
};
const STATUS_DASH: Record<GraphEdgeStatus | string, string | undefined> = {
  resolved: undefined,
  broken: "6,4",
  unresolved: "2,4",
};

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface SvgOptions {
  width?: number;
  height?: number;
  bg?: string;
  /** include node labels in the SVG (default on). */
  labels?: boolean;
}

/**
 * Render the graph to a standalone SVG string. Coordinates are fit to the
 * requested viewBox preserving aspect ratio; empty graphs emit a labelled
 * placeholder frame. No animation, no external references.
 */
export function exportSvg(graph: ExportGraph, opts: SvgOptions = {}): string {
  const width = opts.width ?? 800;
  const height = opts.height ?? 600;
  const bg = opts.bg ?? PALETTE.bg;
  const labels = opts.labels !== false;
  const b = boundsOf(graph.nodes);
  const pad = 40;

  let tx = 0;
  let ty = 0;
  let scale = 1;
  if (b) {
    const w = Math.max(1, b.maxX - b.minX);
    const h = Math.max(1, b.maxY - b.minY);
    scale = Math.min((width - pad * 2) / w, (height - pad * 2) / h, 2);
    tx = pad - b.minX * scale + ((width - pad * 2) - w * scale) / 2;
    ty = pad - b.minY * scale + ((height - pad * 2) - h * scale) / 2;
  }
  const px = (x: number) => x * scale + tx;
  const py = (y: number) => y * scale + ty;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
  );
  parts.push(`<rect width="${width}" height="${height}" fill="${bg}"/>`);

  if (!b) {
    parts.push(
      `<text x="${width / 2}" y="${height / 2}" fill="${PALETTE.text}" font-size="14" text-anchor="middle">No visible nodes</text>`,
    );
    parts.push("</svg>");
    return parts.join("\n");
  }

  for (const e of graph.edges) {
    const a = graph.nodes.find((n) => n.id === e.source);
    const z = graph.nodes.find((n) => n.id === e.target);
    if (!a || !z) continue;
    const stroke = STATUS_STROKE[e.status] ?? PALETTE.edge;
    const dash = e.status === "none" ? undefined : STATUS_DASH[e.status];
    parts.push(
      `<line x1="${px(a.x).toFixed(1)}" y1="${py(a.y).toFixed(1)}" x2="${px(z.x).toFixed(1)}" y2="${py(z.y).toFixed(1)}" stroke="${stroke}" stroke-width="1.2"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`,
    );
  }

  const radius = 6;
  for (const n of graph.nodes) {
    const fill =
      n.kind === "tag"
        ? PALETTE.tag
        : n.kind === "attachment"
          ? PALETTE.attachment
          : n.kind === "folder"
            ? PALETTE.folder
            : n.kind === "unresolved"
              ? bg
              : PALETTE.accent;
    const stroke = n.kind === "unresolved" ? PALETTE.unresolved : "none";
    parts.push(
      `<circle cx="${px(n.x).toFixed(1)}" cy="${py(n.y).toFixed(1)}" r="${radius}" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="1.5"` : ""}/>`,
    );
    if (labels) {
      parts.push(
        `<text x="${(px(n.x) + radius + 3).toFixed(1)}" y="${(py(n.y) + 3).toFixed(1)}" fill="${PALETTE.text}" font-size="10">${escapeXml(n.label)}</text>`,
      );
    }
  }
  parts.push("</svg>");
  return parts.join("\n");
}

/* ------------------------------------------------------------------ */
/* PNG (canvas painter)                                                */
/* ------------------------------------------------------------------ */

export interface CanvasPaintOptions extends SvgOptions {
  /** node radius in px (default 6). */
  radius?: number;
}

/**
 * Paint the graph onto a 2D context, mirroring the SVG layout. The caller owns
 * the canvas and encoding (`canvas.toBlob`). No animation is scheduled here.
 */
export function renderGraphToCanvas(
  canvas: HTMLCanvasElement,
  graph: ExportGraph,
  opts: CanvasPaintOptions = {},
): void {
  const width = opts.width ?? 1600;
  const height = opts.height ?? 1000;
  const bg = opts.bg ?? PALETTE.bg;
  const radius = opts.radius ?? 6;
  const labels = opts.labels !== false;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  const b = boundsOf(graph.nodes);
  if (!b) {
    ctx.fillStyle = PALETTE.text;
    ctx.font = "14px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("No visible nodes", width / 2, height / 2);
    return;
  }

  const pad = 60;
  const w = Math.max(1, b.maxX - b.minX);
  const h = Math.max(1, b.maxY - b.minY);
  const scale = Math.min((width - pad * 2) / w, (height - pad * 2) / h, 2);
  const tx = pad - b.minX * scale + ((width - pad * 2) - w * scale) / 2;
  const ty = pad - b.minY * scale + ((height - pad * 2) - h * scale) / 2;
  const px = (x: number) => x * scale + tx;
  const py = (y: number) => y * scale + ty;

  ctx.lineWidth = 1.2;
  for (const e of graph.edges) {
    const a = graph.nodes.find((n) => n.id === e.source);
    const z = graph.nodes.find((n) => n.id === e.target);
    if (!a || !z) continue;
    ctx.strokeStyle = STATUS_STROKE[e.status] ?? PALETTE.edge;
    ctx.setLineDash(
      e.status === "broken" ? [6, 4] : e.status === "unresolved" ? [2, 4] : [],
    );
    ctx.beginPath();
    ctx.moveTo(px(a.x), py(a.y));
    ctx.lineTo(px(z.x), py(z.y));
    ctx.stroke();
  }
  ctx.setLineDash([]);

  ctx.font = "10px sans-serif";
  ctx.textAlign = "left";
  for (const n of graph.nodes) {
    const fill =
      n.kind === "tag"
        ? PALETTE.tag
        : n.kind === "attachment"
          ? PALETTE.attachment
          : n.kind === "folder"
            ? PALETTE.folder
            : n.kind === "unresolved"
              ? bg
              : PALETTE.accent;
    ctx.beginPath();
    ctx.arc(px(n.x), py(n.y), radius, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    if (n.kind === "unresolved") {
      ctx.strokeStyle = PALETTE.unresolved;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    if (labels) {
      ctx.fillStyle = PALETTE.text;
      ctx.fillText(n.label, px(n.x) + radius + 3, py(n.y) + 3);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Filename + download                                                 */
/* ------------------------------------------------------------------ */

const ILLEGAL_FILE_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;

/** Sanitize a user-facing download filename; falls back when empty. */
export function safeFileName(base: string, fallback: string): string {
  const clean = String(base ?? "")
    .replace(ILLEGAL_FILE_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, 120) || fallback;
}

/**
 * Trigger a browser download for a blob. Object URL is revoked after a delay so
 * the anchor download has time to start. No-op outside a browser (tests).
 */
export function downloadBlob(blob: Blob, filename: string): void {
  if (typeof document === "undefined") return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
