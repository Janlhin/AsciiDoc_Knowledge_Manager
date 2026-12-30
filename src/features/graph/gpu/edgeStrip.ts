/**
 * T-063 phase-3 — pure instanced-edge geometry for the GPU renderer.
 *
 * When the display prefs ask for a stroke wider than 1 CSS px or directional
 * arrowheads, the renderer moves off the default `GL_LINES` channel (which
 * ANGLE clamps to 1 px) onto an instanced triangle/quad channel. This module
 * holds the pure layout decisions that channel shares with its unit tests:
 * per-edge instance layout, quad / arrowhead topology, and the endpoint
 * snapshot the renderer refreshes on every layout tick.
 *
 * No DOM / WebGL / React imports here.
 */
import type { GpuEdge, GpuNode } from "./types";
import { edgeVisualWidth, isAggregatedKind } from "./edgeStyle";
import { nodeRadius } from "./geometry";

/**
 * Floats per edge instance in the instanced edge buffer:
 *   [0] sx, [1] sy   source world position (refreshed each tick)
 *   [2] tx, [3] ty   target world position (refreshed each tick)
 *   [4] halfWidthCss stroke half-width in CSS px (static)
 *   [5] arrowDir     1 = source→target, -1 = target→source, 0 = none (static)
 *   [6] targetRadius target disc radius, world (static, clears the glyph)
 *   [7] hot          1 when hovered / selected (lit) (static)
 */
export const EDGE_INSTANCE_STRIDE = 8;

/** One quad corner pair for the strip: two triangles, same layout as node quads. */
export const STRIP_QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

/** Unit quad corners reused by every strip instance (mirrors the node quad). */
export const STRIP_QUAD_CORNERS = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);

/** Arrowhead triangle vertex order: tip, base-left, base-right. */
export const ARROW_VERT_ORDER = [0, 1, 2] as const;

/**
 * Per-edge static descriptors baked at `setGraph`: slot pair, visual half-width,
 * arrow direction and target radius. The dynamic endpoint positions are filled
 * by the renderer from the packed node position buffer on every tick.
 */
export interface EdgeInstanceStatic {
  source: number;
  target: number;
  halfWidthCss: number;
  arrowDir: number;
  targetRadius: number;
  hot: boolean;
}

/**
 * Split edges into normal / broken buckets (mirrors the renderer's LINES
 * buckets) and compute the static descriptors for each. Edges whose endpoint
 * slots are out of range are dropped, matching `packNodeInstances`.
 */
export function buildEdgeInstances(
  edges: readonly GpuEdge[],
  nodes: readonly GpuNode[],
  thickness: number,
  nodeSize: number,
): { normal: EdgeInstanceStatic[]; broken: EdgeInstanceStatic[] } {
  const normal: EdgeInstanceStatic[] = [];
  const broken: EdgeInstanceStatic[] = [];
  for (const edge of edges) {
    if (!(edge.source >= 0 && edge.source < nodes.length)) continue;
    if (!(edge.target >= 0 && edge.target < nodes.length)) continue;
    const count = edge.count && edge.count > 0 ? edge.count : 1;
    const halfWidthCss = edgeVisualWidth({
      thickness,
      count,
      kind: edge.edgeKind,
      hot: false,
    }) / 2;
    const targetNode = nodes[edge.target];
    const targetRadius = targetNode ? nodeRadius(targetNode.degree, nodeSize) : 0;
    const descriptor: EdgeInstanceStatic = {
      source: edge.source,
      target: edge.target,
      halfWidthCss,
      arrowDir: edge.arrowDir ?? 0,
      targetRadius,
      hot: false,
    };
    (edge.broken ? broken : normal).push(descriptor);
  }
  return { normal, broken };
}

/**
 * Fill the dynamic endpoint coordinates into an instance Float32Array.
 * `pairs` are the packed slot pairs that match `descriptors` in order; the
 * packed position array supplies the world coordinates.
 */
export function fillEdgeInstanceCoords(
  instances: Float32Array,
  descriptors: readonly EdgeInstanceStatic[],
  pairs: Uint32Array,
  positions: Float32Array,
): void {
  for (let i = 0; i < descriptors.length; i++) {
    const base = i * EDGE_INSTANCE_STRIDE;
    const s = pairs[i * 2] ?? descriptors[i].source;
    const t = pairs[i * 2 + 1] ?? descriptors[i].target;
    instances[base] = positions[s * 2] ?? 0;
    instances[base + 1] = positions[s * 2 + 1] ?? 0;
    instances[base + 2] = positions[t * 2] ?? 0;
    instances[base + 3] = positions[t * 2 + 1] ?? 0;
  }
}

/** Bake the static descriptor fields into an instance array (static slots). */
export function fillEdgeInstanceStatic(
  instances: Float32Array,
  descriptors: readonly EdgeInstanceStatic[],
): void {
  for (let i = 0; i < descriptors.length; i++) {
    const d = descriptors[i];
    const base = i * EDGE_INSTANCE_STRIDE;
    instances[base + 4] = d.halfWidthCss;
    instances[base + 5] = d.arrowDir;
    instances[base + 6] = d.targetRadius;
    instances[base + 7] = d.hot ? 1 : 0;
  }
}

/** Count of aggregated (folder) edges among the descriptors, for tests / stats. */
export function aggregatedCount(edges: readonly GpuEdge[]): number {
  return edges.filter((e) => isAggregatedKind(e.edgeKind)).length;
}
