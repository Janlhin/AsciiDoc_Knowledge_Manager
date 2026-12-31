/**
 * T-063 #19 — viewport culling: coarse block grid over the node positions.
 *
 * Per-frame O(n) work is the hotspot we must avoid at 100k nodes. Nodes are
 * bucketed once into coarse world-space cells; each occupied cell becomes a
 * {@link CullBlock} holding a contiguous packed index range plus its bounding
 * box. The per-frame pass only walks the blocks (orders of magnitude fewer
 * than nodes) and tests block bounds against the camera's world rectangle.
 *
 * The packed order also lets the renderer submit one instanced draw per visible
 * block via `drawElementsInstancedBaseInstance`, so offscreen nodes are never
 * sent to the GPU.
 *
 * Edges use the same grid. Each segment is assigned to the cell that contains
 * its midpoint and its axis-aligned bounding box widens that cell's bounds, so
 * a long segment can only ever make its block *more* likely to be drawn — never
 * less. The per-frame pass therefore drops only edges whose block intersects
 * nothing on screen, and the visible picture for a given graph stays identical.
 * Edge neighbours inside a block are reordered once at build time, which is what
 * turns a per-block visibility result into a contiguous `drawElements` range.
 *
 * Pure: no DOM, no WebGL, no React imports.
 */
import type { CameraState, GpuEdge, GpuGraph } from "./types";
import { nodeRadius } from "./geometry";

/** One coarse cell: a contiguous packed range + its world bounding box. */
export interface CullBlock {
  /** first packed instance index. */
  base: number;
  /** packed instance count in this block. */
  count: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** One coarse cell of edges: a contiguous range in the reordered index buffer. */
export interface EdgeBlock {
  /** first edge ordinal in the reordered bucket (not a node index). */
  base: number;
  /** edge count in this block; the GL element count is `2 × count`. */
  count: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Edge blocks per draw bucket (normal / broken / include keep their own colour pass). */
export interface EdgeBuckets {
  normal: EdgeBlock[];
  broken: EdgeBlock[];
  include: EdgeBlock[];
}

/** `graph.edges` ordinals in block order, per bucket. */
export interface EdgeOrder {
  normal: Int32Array;
  broken: Int32Array;
  include: Int32Array;
}

/** The coarse grid shared by node and edge blocks. */
export interface BlockGrid {
  minX: number;
  minY: number;
  cellSize: number;
  cols: number;
  rows: number;
}

/** Packing produced at graph build; renderer + pick mapping both read it. */
export interface BlockLayout {
  /** original node index → packed instance index. */
  perm: Int32Array;
  /** packed instance index → original node index. */
  invPerm: Int32Array;
  blocks: CullBlock[];
  /** grid the blocks were cut from; edge blocks reuse it. */
  grid: BlockGrid;
  /** the edge arrays the block order refers to. */
  edges: readonly GpuEdge[];
  /** edge ordinals in block order (what `packNodeInstances` must upload). */
  edgeOrder: EdgeOrder;
  /** edge blocks per bucket, aligned with {@link EdgeOrder}. */
  edgeBlocks: EdgeBuckets;
}

const MIN_CELL = 1;

/** Largest node radius (world units) across the graph, used as cull padding. */
export function maxNodeRadius(graph: GpuGraph, nodeSize: number): number {
  let max = 0;
  for (const node of graph.nodes) {
    const r = nodeRadius(node.degree, nodeSize);
    if (r > max) max = r;
  }
  return max;
}

/**
 * Bucket nodes into row-major coarse cells and pack them block by block.
 * Positions are read from the supplied display/target arrays; the layout they
 * came from does not matter to the culler.
 */
export function buildBlockLayout(
  x: Float32Array,
  y: Float32Array,
  graph: GpuGraph,
  nodeSize = 1,
): BlockLayout {
  const n = graph.nodes.length;
  const perm = new Int32Array(n);
  const invPerm = new Int32Array(n);
  const blocks: CullBlock[] = [];

  if (n === 0) {
    return {
      perm,
      invPerm,
      blocks,
      grid: { minX: 0, minY: 0, cellSize: MIN_CELL, cols: 1, rows: 1 },
      edges: graph.edges,
      edgeOrder: { normal: new Int32Array(0), broken: new Int32Array(0), include: new Int32Array(0) },
      edgeBlocks: { normal: [], broken: [], include: [] },
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const xi = x[i] ?? 0;
    const yi = y[i] ?? 0;
    if (xi < minX) minX = xi;
    if (xi > maxX) maxX = xi;
    if (yi < minY) minY = yi;
    if (yi > maxY) maxY = yi;
  }
  if (!Number.isFinite(minX)) {
    minX = minY = maxX = maxY = 0;
  }

  const pad = maxNodeRadius(graph, nodeSize);
  const cellSize = Math.max(MIN_CELL, pad * 2);
  const cols = Math.max(1, Math.ceil((maxX - minX) / cellSize));
  const rows = Math.max(1, Math.ceil((maxY - minY) / cellSize));

  const head = new Int32Array(cols * rows).fill(-1);
  const next = new Int32Array(n).fill(-1);
  const grid: BlockGrid = { minX, minY, cellSize, cols, rows };
  const cellOf = (xi: number, yi: number): number => cellIndex(grid, xi, yi);
  for (let i = 0; i < n; i++) {
    const cell = cellOf(x[i] ?? 0, y[i] ?? 0);
    next[i] = head[cell];
    head[cell] = i;
  }

  let packed = 0;
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const headIdx = head[cx + cy * cols];
      if (headIdx < 0) continue;
      let minBx = Infinity;
      let minBy = Infinity;
      let maxBx = -Infinity;
      let maxBy = -Infinity;
      let count = 0;
      for (let j = headIdx; j >= 0; j = next[j]) {
        perm[j] = packed;
        invPerm[packed] = j;
        packed++;
        count++;
        const xi = x[j] ?? 0;
        const yi = y[j] ?? 0;
        if (xi < minBx) minBx = xi;
        if (xi > maxBx) maxBx = xi;
        if (yi < minBy) minBy = yi;
        if (yi > maxBy) maxBy = yi;
      }
      blocks.push({
        base: packed - count,
        count,
        minX: minBx,
        minY: minBy,
        maxX: maxBx,
        maxY: maxBy,
      });
    }
  }
  const { edgeOrder, edgeBlocks } = buildEdgeOrder(graph, x, y, grid);
  return { perm, invPerm, blocks, grid, edges: graph.edges, edgeOrder, edgeBlocks };
}

/** Row-major cell index of a world point inside `grid`, clamped to its extent. */
function cellIndex(grid: BlockGrid, px: number, py: number): number {
  const size = Math.max(MIN_CELL, grid.cellSize);
  const cx = Math.min(grid.cols - 1, Math.max(0, Math.floor((px - grid.minX) / size)));
  const cy = Math.min(grid.rows - 1, Math.max(0, Math.floor((py - grid.minY) / size)));
  return cx + cy * grid.cols;
}

/** Accumulator for one bucket while the order is being built. */
interface EdgeCell {
  cell: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  ordinals: number[];
}

/**
 * Assign every segment to the grid cell holding its midpoint and emit both the
 * block table and the matching edge order. Segments whose ends fall outside the
 * node array are dropped, exactly like `packNodeInstances` drops them, so the
 * order and the uploaded index buffer stay in lockstep.
 */
export function buildEdgeOrder(
  graph: GpuGraph,
  x: Float32Array,
  y: Float32Array,
  grid: BlockGrid,
): { edgeOrder: EdgeOrder; edgeBlocks: EdgeBuckets } {
  const n = graph.nodes.length;
  const cells = {
    normal: new Map<number, EdgeCell>(),
    broken: new Map<number, EdgeCell>(),
    include: new Map<number, EdgeCell>(),
  };

  for (let e = 0; e < graph.edges.length; e++) {
    const edge = graph.edges[e];
    const s = edge.source;
    const t = edge.target;
    if (!(s >= 0 && s < n && t >= 0 && t < n)) continue;
    const sx = x[s] ?? 0;
    const sy = y[s] ?? 0;
    const tx = x[t] ?? 0;
    const ty = y[t] ?? 0;
    const cell = cellIndex(grid, (sx + tx) / 2, (sy + ty) / 2);
    const bucket = edge.include ? cells.include : edge.broken ? cells.broken : cells.normal;
    let acc = bucket.get(cell);
    if (!acc) {
      acc = {
        cell,
        minX: Infinity,
        minY: Infinity,
        maxX: -Infinity,
        maxY: -Infinity,
        ordinals: [],
      };
      bucket.set(cell, acc);
    }
    acc.ordinals.push(e);
    if (sx < acc.minX) acc.minX = sx;
    if (sx > acc.maxX) acc.maxX = sx;
    if (sy < acc.minY) acc.minY = sy;
    if (sy > acc.maxY) acc.maxY = sy;
    if (tx < acc.minX) acc.minX = tx;
    if (tx > acc.maxX) acc.maxX = tx;
    if (ty < acc.minY) acc.minY = ty;
    if (ty > acc.maxY) acc.maxY = ty;
  }

  const emit = (bucket: Map<number, EdgeCell>): { order: Int32Array; blocks: EdgeBlock[] } => {
    const sorted = [...bucket.values()].sort((a, b) => a.cell - b.cell);
    const order = new Int32Array(sorted.reduce((sum, c) => sum + c.ordinals.length, 0));
    const blocks: EdgeBlock[] = [];
    let cursor = 0;
    for (const c of sorted) {
      order.set(c.ordinals, cursor);
      blocks.push({
        base: cursor,
        count: c.ordinals.length,
        minX: c.minX,
        minY: c.minY,
        maxX: c.maxX,
        maxY: c.maxY,
      });
      cursor += c.ordinals.length;
    }
    return { order, blocks };
  };

  const normal = emit(cells.normal);
  const broken = emit(cells.broken);
  const include = emit(cells.include);
  return {
    edgeOrder: { normal: normal.order, broken: broken.order, include: include.order },
    edgeBlocks: { normal: normal.blocks, broken: broken.blocks, include: include.blocks },
  };
}

/**
 * Refresh each block's bounding box from the current display positions.
 *
 * The packed permutation is intentionally left untouched: rebuilding it would
 * require re-uploading every node/edge buffer just to move a few bounds. This
 * is O(n) and should run only at low-frequency settle/drag-end points, never
 * per frame. Without this refresh, blocks keep the bounds from the initial
 * build and nodes that drift outside them disappear from the culled draw.
 */
export function refreshBlockBounds(layout: BlockLayout, x: Float32Array, y: Float32Array): void {
  for (const block of layout.blocks) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let p = block.base; p < block.base + block.count; p++) {
      const i = layout.invPerm[p] ?? 0;
      const xi = x[i] ?? 0;
      const yi = y[i] ?? 0;
      if (xi < minX) minX = xi;
      if (xi > maxX) maxX = xi;
      if (yi < minY) minY = yi;
      if (yi > maxY) maxY = yi;
    }
    block.minX = minX;
    block.minY = minY;
    block.maxX = maxX;
    block.maxY = maxY;
  }
}

/**
 * Blocks whose bounding box (expanded by `pad`) intersects the camera's world
 * rectangle. O(blocks), never O(n).
 */
export function visibleBlocks(
  layout: BlockLayout,
  cam: CameraState,
  viewport: { width: number; height: number },
  pad: number,
): CullBlock[] {
  if (layout.blocks.length === 0) return [];
  const halfW = viewport.width / 2 / Math.max(cam.k, 1e-6);
  const halfH = viewport.height / 2 / Math.max(cam.k, 1e-6);
  const loX = cam.x - halfW - pad;
  const hiX = cam.x + halfW + pad;
  const loY = cam.y - halfH - pad;
  const hiY = cam.y + halfH + pad;

  const out: CullBlock[] = [];
  for (const block of layout.blocks) {
    if (block.maxX < loX || block.minX > hiX || block.maxY < loY || block.minY > hiY) {
      continue;
    }
    out.push(block);
  }
  return out;
}

/** Count of nodes inside the visible block set (for the HUD / bench hit rate). */
export function visibleNodeCount(blocks: readonly CullBlock[]): number {
  let total = 0;
  for (const block of blocks) total += block.count;
  return total;
}

/**
 * Edge blocks whose bounding box intersects the camera's world rectangle.
 *
 * The block box is the union of its segments' boxes, so this is a conservative
 * test: a segment is never dropped while any part of it is on screen. O(blocks).
 */
export function visibleEdgeBlocks(
  blocks: readonly EdgeBlock[],
  cam: CameraState,
  viewport: { width: number; height: number },
  pad = 0,
): EdgeBlock[] {
  if (blocks.length === 0) return [];
  const halfW = viewport.width / 2 / Math.max(cam.k, 1e-6);
  const halfH = viewport.height / 2 / Math.max(cam.k, 1e-6);
  const loX = cam.x - halfW - pad;
  const hiX = cam.x + halfW + pad;
  const loY = cam.y - halfH - pad;
  const hiY = cam.y + halfH + pad;

  const out: EdgeBlock[] = [];
  for (const block of blocks) {
    if (block.maxX < loX || block.minX > hiX || block.maxY < loY || block.minY > hiY) {
      continue;
    }
    out.push(block);
  }
  return out;
}

/** Edges inside the visible block set (HUD / bench hit rate). */
export function visibleEdgeCount(blocks: readonly EdgeBlock[]): number {
  let total = 0;
  for (const block of blocks) total += block.count;
  return total;
}

/**
 * Refresh edge block boxes from the current display positions, mirroring
 * {@link refreshBlockBounds}: the order stays fixed, only the bounds move. O(m),
 * settle/drag-end only — an unrefreshed box would cull edges that have drifted
 * off their build-time box.
 */
export function refreshEdgeBounds(
  layout: BlockLayout,
  x: Float32Array,
  y: Float32Array,
): void {
  const { edgeBlocks, edgeOrder, edges } = layout;
  const buckets: Array<[EdgeBlock[], Int32Array]> = [
    [edgeBlocks.normal, edgeOrder.normal],
    [edgeBlocks.broken, edgeOrder.broken],
    [edgeBlocks.include, edgeOrder.include],
  ];
  for (const [blocks, order] of buckets) {
    for (const block of blocks) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let p = block.base; p < block.base + block.count; p++) {
        const edge = edges[order[p] ?? 0];
        if (!edge) continue;
        const sx = x[edge.source] ?? 0;
        const sy = y[edge.source] ?? 0;
        const tx = x[edge.target] ?? 0;
        const ty = y[edge.target] ?? 0;
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
        if (tx < minX) minX = tx;
        if (tx > maxX) maxX = tx;
        if (ty < minY) minY = ty;
        if (ty > maxY) maxY = ty;
      }
      block.minX = minX;
      block.minY = minY;
      block.maxX = maxX;
      block.maxY = maxY;
    }
  }
}
