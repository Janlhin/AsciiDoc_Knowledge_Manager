/**
 * T-063 phase-3 — pure edge visual model for the GPU graph.
 *
 * Shared geometry / style decisions that the renderer and the unit tests agree
 * on, mirroring the Canvas2D `GraphView` edge paint: aggregated folder edges
 * scale their width with the folded reference count, hover/selection lights the
 * stroke, and an optional directional arrowhead sits just outside the target
 * node disc. No DOM / WebGL / React imports here.
 */
import { edgeStyleForStatus, type EdgeDash, type EdgeTone } from "../folderGraph";
import type { GpuEdgeKind } from "./types";

/** Inputs for the visual edge width. */
export interface EdgeWidthInput {
  /** Base link thickness pref (CSS px, before zoom division). */
  thickness: number;
  /** References folded into this representative edge (1 on a plain doc edge). */
  count: number;
  /** Representative edge kind; aggregated kinds scale with count. */
  kind: GpuEdgeKind | undefined;
  /** Hovered / selected edge (lit, slightly wider). */
  hot?: boolean;
}

/** True when the edge aggregates multiple references (folder / doc-folder). */
export function isAggregatedKind(kind: GpuEdgeKind | undefined): boolean {
  return kind === "folder" || kind === "doc-folder";
}

/**
 * Visual edge width (world/CSS px before zoom division). Mirrors GraphView:
 * aggregated edges widen with `log10(count+1)` capped at +2; the plain line is
 * lit wider when hot. Inputs are clamped so a bad pref never feeds NaN/negative.
 */
export function edgeVisualWidth(input: EdgeWidthInput): number {
  const base = Number.isFinite(input.thickness) && input.thickness > 0 ? input.thickness : 1;
  const count = Number.isFinite(input.count) && input.count > 0 ? input.count : 1;
  const aggregated = isAggregatedKind(input.kind);
  const countScale = aggregated ? 1 + Math.min(2, Math.log10(count + 1)) : 1;
  const hotScale = input.hot ? 1.5 : 1;
  return base * countScale * hotScale;
}

/** Re-export the status → stroke-style mapping (kept in the shared folder layer). */
export function edgeToneDash(status: string): { dash: EdgeDash; tone: EdgeTone } {
  return edgeStyleForStatus(status as Parameters<typeof edgeStyleForStatus>[0]);
}

/** World-space triangle for one arrowhead. `tip` sits at the target node edge. */
export interface ArrowHeadGeometry {
  /** Triangle tip (world space). */
  tip: { x: number; y: number };
  /** Left base corner (world space). */
  baseLeft: { x: number; y: number };
  /** Right base corner (world space). */
  baseRight: { x: number; y: number };
}

/** Inputs for {@link arrowHeadGeometry}. */
export interface ArrowHeadInput {
  /** Source endpoint (world space). */
  ax: number;
  ay: number;
  /** Target endpoint (world space). */
  bx: number;
  by: number;
  /** Radius of the target node disc (world units), so the glyph clears it. */
  targetRadius: number;
  /** Arrowhead length in world units along the segment. */
  size: number;
  /** Arrow direction: 1 = source→target (tip at b), -1 = target→source (tip at a). */
  dir: 1 | -1 | 0;
}

const MIN_SEGMENT = 1e-3;

/**
 * Compute the arrowhead triangle in world space. The tip is placed just outside
 * the tip-side node disc; the two base corners splay perpendicular to the
 * segment. Returns `null` for a degenerate segment or when `dir` is 0 (no arrow).
 */
export function arrowHeadGeometry(input: ArrowHeadInput): ArrowHeadGeometry | null {
  if (input.dir === 0) return null;
  const tipIsB = input.dir === 1;
  const sx = tipIsB ? input.ax : input.bx;
  const sy = tipIsB ? input.ay : input.by;
  const tx = tipIsB ? input.bx : input.ax;
  const ty = tipIsB ? input.by : input.ay;

  const dx = tx - sx;
  const dy = ty - sy;
  const len = Math.hypot(dx, dy);
  if (len < MIN_SEGMENT) return null;

  const ux = dx / len;
  const uy = dy / len;
  const radius = Math.max(0, input.targetRadius);
  const size = Number.isFinite(input.size) && input.size > 0 ? input.size : 5;

  // Tip sits just outside the tip-side disc along the segment; never inside the
  // tail node, and never past the segment end on a very short edge.
  const tipDist = Math.min(Math.max(radius, len - radius), len);
  const tip = { x: sx + ux * tipDist, y: sy + uy * tipDist };
  // Base sits one `size` back from the tip, perpendicular splay ≈ 0.5·size.
  const back = size;
  const splay = size * 0.5;
  const bx = tip.x - ux * back;
  const by = tip.y - uy * back;
  const perpX = -uy;
  const perpY = ux;
  return {
    tip,
    baseLeft: { x: bx + perpX * splay, y: by + perpY * splay },
    baseRight: { x: bx - perpX * splay, y: by - perpY * splay },
  };
}
