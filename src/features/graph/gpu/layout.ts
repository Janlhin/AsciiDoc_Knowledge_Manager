/**
 * GPU graph view — deterministic force-directed layout kernel (pure TS).
 *
 * No DOM / WebGL / React: positions live in preallocated typed arrays and a tick
 * allocates nothing on the heap. Randomness is confined to the seeded xorshift32
 * disk initialisation; every later force step is a fixed index loop, so the same
 * graph + seed reproduces bit-identical positions (proven by `fingerprint()`).
 *
 * Force model per tick:
 *  - near field: a uniform spatial grid rebuilt every tick; direct pair
 *    repulsion plus node-radius overlap separation in the 3×3 neighbourhood;
 *  - far field: an iterative Barnes–Hut quadtree using flat typed arrays,
 *    skipping leaf occupants already handled by the near-field grid;
 *  - springs along edges with a soft over-length constraint, weak pull toward
 *    the origin, degree-weighted inertial mass, semi-implicit integration with
 *    per-node adaptive damping, and alpha decay / local reheat.
 */
import { LAYOUT_DEFAULTS } from "./types";
import type { GpuGraph, LayoutOptions, LayoutState, WorldBounds } from "./types";
import {
  ALPHA_MIN,
  COLLISION_K,
  EPS2,
  MAX_STEP_FACTOR,
  SOFT_EDGE_FACTOR,
  SOFT_EDGE_K,
  SOFT_EDGE_MAX_EXCESS,
  SPRING_K,
  adaptiveDamping,
  nodeCollisionRadius,
  nodeInvMass,
} from "./layout/physics";

/**
 * Wall time of the last tick split by kernel phase, milliseconds. All zeros
 * when the environment exposes no `performance` timer.
 */
export interface StageTiming {
  buildGridMs: number;
  buildQuadtreeMs: number;
  repulsionMs: number;
  springsMs: number;
  integrateMs: number;
  totalMs: number;
}

function zeroStageTiming(): StageTiming {
  return { buildGridMs: 0, buildQuadtreeMs: 0, repulsionMs: 0, springsMs: 0, integrateMs: 0, totalMs: 0 };
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : 0;
}

/** xorshift32 state boxed so the stream never touches `Math.random`. */
interface Rng {
  s: number;
}

function nextUniform(rng: Rng): number {
  let x = rng.s;
  x ^= (x << 13) >>> 0;
  x ^= x >>> 17;
  x ^= (x << 5) >>> 0;
  rng.s = x >>> 0;
  return rng.s / 4294967296;
}

/** max leaf capacity in the Barnes–Hut tree. */
const Q_LEAF_CAP = 8;
/** recursion depth guard for degenerate clustered input. */
const Q_MAX_DEPTH = 40;

class LayoutImpl implements LayoutState {
  readonly count: number;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly options: LayoutOptions;

  /** edge endpoints, pre-extracted into flat typed arrays. */
  private readonly es: Int32Array;
  private readonly et: Int32Array;
  /** per-node repulsion mass (degree + 1). */
  private readonly mass: Float32Array;
  /** per-node reciprocal inertial mass and collision radius. */
  private readonly invMass: Float32Array;
  private readonly radius: Float32Array;
  /** incident edges per node for local wake ticks (CSR). */
  private readonly edgeStart: Int32Array;
  private readonly edgeList: Int32Array;

  private alphaVal: number;
  private settledFlag: boolean;

  /** wall time of the most recent tick, split by phase; see {@link StageTiming}. */
  readonly lastStageMs: StageTiming = zeroStageTiming();

  /** force accumulators, zeroed at the start of every tick. */
  private readonly ax: Float32Array;
  private readonly ay: Float32Array;

  // uniform grid, rebuilt every tick
  private cols = 1;
  private rows = 1;
  private cellSize = 1;
  /** squared direct-repulsion cutoff; closer pairs are the grid's job, farther ones the BH tree's. */
  private near2 = 1;
  private minX = 0;
  private minY = 0;
  private maxX = 0;
  private maxY = 0;
  private readonly cellCount: Int32Array;
  private readonly cellStart: Int32Array;
  private readonly cursor: Int32Array;
  private readonly order: Int32Array;
  private readonly cellOf: Int32Array;

  // flat Barnes–Hut pool, allocated once at construction
  private pool = 0;
  private readonly qCX: Float32Array;
  private readonly qCY: Float32Array;
  private readonly qSize: Float32Array;
  private readonly qComX: Float32Array;
  private readonly qComY: Float32Array;
  private readonly qMass: Float32Array;
  private readonly qChild: Int32Array;
  private readonly qLeaf: Int32Array;
  private readonly qLeafN: Uint8Array;
  private readonly qIsLeaf: Uint8Array;
  private readonly walkStack: Int32Array;
  private qRoot = 0;

  constructor(graph: GpuGraph, opts?: Partial<LayoutOptions>) {
    const n = graph.nodes.length;
    this.count = n;
    this.options = { ...LAYOUT_DEFAULTS, ...(opts ?? {}) };

    this.x = new Float32Array(n);
    this.y = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.ax = new Float32Array(n);
    this.ay = new Float32Array(n);
    this.mass = new Float32Array(n);
    this.invMass = new Float32Array(n);
    this.radius = new Float32Array(n);

    this.es = new Int32Array(graph.edges.length);
    this.et = new Int32Array(graph.edges.length);
    for (let e = 0; e < graph.edges.length; e++) {
      this.es[e] = graph.edges[e].source;
      this.et[e] = graph.edges[e].target;
    }
    for (let i = 0; i < n; i++) {
      const degree = graph.nodes[i].degree;
      this.mass[i] = degree + 1;
      this.invMass[i] = nodeInvMass(degree);
      this.radius[i] = nodeCollisionRadius(degree);
    }

    // incident-edge CSR for narrowed local ticks
    const edgeDeg = new Int32Array(n);
    for (let e = 0; e < this.es.length; e++) {
      edgeDeg[this.es[e]]++;
      edgeDeg[this.et[e]]++;
    }
    this.edgeStart = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) this.edgeStart[i + 1] = this.edgeStart[i] + edgeDeg[i];
    this.edgeList = new Int32Array(this.edgeStart[n]);
    const edgeCursor = this.edgeStart.slice(0, n);
    for (let e = 0; e < this.es.length; e++) {
      this.edgeList[edgeCursor[this.es[e]]++] = e;
      this.edgeList[edgeCursor[this.et[e]]++] = e;
    }

    // seeded disk spread: angle uniform, radius sqrt-uniform so the area fills evenly
    const seed = this.options.seed >>> 0;
    const rng: Rng = { s: seed === 0 ? LAYOUT_DEFAULTS.seed >>> 0 : seed };
    const spread = this.options.linkDistance * Math.sqrt(Math.max(n, 1)) * 0.5;
    const TAU = Math.PI * 2;
    for (let i = 0; i < n; i++) {
      const angle = nextUniform(rng) * TAU;
      const radius = spread * Math.sqrt(nextUniform(rng));
      this.x[i] = Math.cos(angle) * radius;
      this.y[i] = Math.sin(angle) * radius;
    }

    // worst-case cell count: occupancy target n/3 plus the +1 rim from ceil();
    // gridTarget² is kept as the floor for small graphs.
    const targetCells = Math.ceil(this.count / 3);
    const cellSlots = Math.max(
      this.options.gridTarget * this.options.gridTarget,
      targetCells + 2 * Math.ceil(Math.sqrt(targetCells)) + 16,
    );
    this.cellCount = new Int32Array(cellSlots);
    this.cellStart = new Int32Array(cellSlots);
    this.cursor = new Int32Array(cellSlots);
    this.order = new Int32Array(n);
    this.cellOf = new Int32Array(n);

    const poolCap = Math.ceil((4 * n) / Q_LEAF_CAP) + 16;
    this.qCX = new Float32Array(poolCap);
    this.qCY = new Float32Array(poolCap);
    this.qSize = new Float32Array(poolCap);
    this.qComX = new Float32Array(poolCap);
    this.qComY = new Float32Array(poolCap);
    this.qMass = new Float32Array(poolCap);
    this.qChild = new Int32Array(poolCap * 4);
    this.qLeaf = new Int32Array(poolCap * Q_LEAF_CAP);
    this.qLeafN = new Uint8Array(poolCap);
    this.qIsLeaf = new Uint8Array(poolCap);
    this.walkStack = new Int32Array(4 * Q_MAX_DEPTH + 8);

    this.alphaVal = 1;
    this.settledFlag = false;
  }

  alpha(): number {
    return this.alphaVal;
  }

  settled(): boolean {
    return this.settledFlag;
  }

  /** Inject local heat for a local neighbourhood relayout, then resume ticks. */
  reheat(alpha: number): void {
    this.alphaVal = Math.max(this.alphaVal, Math.max(ALPHA_MIN, Math.min(1, alpha)));
    this.settledFlag = false;
  }

  /** Restore alpha exactly after a bounded local wake window. */
  setAlpha(alpha: number): void {
    this.alphaVal = Math.max(ALPHA_MIN, Math.min(1, alpha));
  }

  /** Narrowed local tick; shares the exact same force model and reduction order. */
  stepLocal(active: Int32Array): void {
    this.step(active);
  }

  stepUntil(ticks: number): void {
    const limit = Math.min(ticks, this.options.maxTicks);
    for (let k = 0; k < limit; k++) {
      if (this.settledFlag) return;
      this.step();
    }
  }

  bounds(): WorldBounds {
    return {
      minX: this.minX,
      minY: this.minY,
      maxX: this.maxX,
      maxY: this.maxY,
    };
  }

  fingerprint(): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < this.count; i++) {
      const a = Math.round(this.x[i] * 1000);
      const b = Math.round(this.y[i] * 1000);
      h1 = Math.imul(h1 ^ (a >>> 0), 0x01000193) >>> 0;
      h1 = Math.imul(h1 ^ (b >>> 0), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (a >>> 0), 0x85ebca6b) >>> 0;
      h2 = Math.imul(h2 ^ (b >>> 0), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  /** One deterministic tick; `active` narrows forces and integration to a local set. */
  step(active?: Int32Array): void {
    if (this.settledFlag) return;
    const o = this.options;
    this.alphaVal = Math.max(this.alphaVal * (1 - o.alphaDecay), ALPHA_MIN);
    if (this.alphaVal <= ALPHA_MIN) this.settledFlag = true;

    const n = this.count;
    this.ax.fill(0);
    this.ay.fill(0);

    const tTotal = nowMs();
    let t0 = nowMs();
    this.computeBounds();
    this.buildGrid();
    const tGrid = nowMs();
    this.buildQuadtree();
    const tTree = nowMs();

    if (active) {
      for (let k = 0; k < active.length; k++) this.applyRepulsion(active[k]);
    } else {
      for (let i = 0; i < n; i++) this.applyRepulsion(i);
    }
    const tRep = nowMs();

    // edge springs: one pass over the flat edge list, or incident edges of the active set
    const softLimit = o.linkDistance * SOFT_EDGE_FACTOR;
    const maxExcess = o.linkDistance * SOFT_EDGE_MAX_EXCESS;
    if (active) {
      for (let k = 0; k < active.length; k++) {
        const u = active[k];
        for (let p = this.edgeStart[u]; p < this.edgeStart[u + 1]; p++) {
          this.applyEdge(this.edgeList[p], softLimit, maxExcess);
        }
      }
    } else {
      for (let e = 0; e < this.es.length; e++) this.applyEdge(e, softLimit, maxExcess);
    }
    const tSprings = nowMs();

    // gravity toward the origin, then semi-implicit integration with adaptive damping
    const g = o.gravity;
    const alpha = this.alphaVal;
    const maxStep = o.linkDistance * MAX_STEP_FACTOR;
    const integrateNode = (i: number): void => {
      let fx = this.ax[i];
      let fy = this.ay[i];
      if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
        fx = 0;
        fy = 0;
      }
      fx = fx * this.invMass[i] - g * this.x[i];
      fy = fy * this.invMass[i] - g * this.y[i];
      const damp = adaptiveDamping(this.vx[i], this.vy[i], this.mass[i] - 1, o.linkDistance);
      let vx = this.vx[i] * damp + fx * alpha;
      let vy = this.vy[i] * damp + fy * alpha;
      const speed = Math.sqrt(vx * vx + vy * vy);
      if (speed > maxStep) {
        const k = maxStep / speed;
        vx *= k;
        vy *= k;
      }
      this.vx[i] = vx;
      this.vy[i] = vy;
      const nx = this.x[i] + vx;
      const ny = this.y[i] + vy;
      this.x[i] = Number.isFinite(nx) ? nx : 0;
      this.y[i] = Number.isFinite(ny) ? ny : 0;
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        this.vx[i] = 0;
        this.vy[i] = 0;
      }
    };
    if (active) {
      for (let k = 0; k < active.length; k++) integrateNode(active[k]);
    } else {
      for (let i = 0; i < n; i++) integrateNode(i);
    }
    const tIntegrate = nowMs();

    const timing = this.lastStageMs;
    timing.buildGridMs = tGrid - t0;
    timing.buildQuadtreeMs = tTree - tGrid;
    timing.repulsionMs = tRep - tTree;
    timing.springsMs = tSprings - tRep;
    timing.integrateMs = tIntegrate - tSprings;
    timing.totalMs = tIntegrate - tTotal;
  }

  private applyEdge(e: number, softLimit: number, maxExcess: number): void {
    const s = this.es[e];
    const t = this.et[e];
    let dx = this.x[t] - this.x[s];
    let dy = this.y[t] - this.y[s];
    let d2 = dx * dx + dy * dy;
    if (d2 < EPS2) {
      // coincident ends: deterministic nudge by index order, no randomness
      dx = 1e-3;
      dy = 1e-3;
      d2 = dx * dx + dy * dy;
    }
    const d = Math.sqrt(d2);
    let f = SPRING_K * (d - this.options.linkDistance);
    if (d > softLimit) {
      f += SOFT_EDGE_K * Math.min(d - softLimit, maxExcess);
    }
    const fx = (dx / d) * f;
    const fy = (dy / d) * f;
    this.ax[s] += fx;
    this.ay[s] += fy;
    this.ax[t] -= fx;
    this.ay[t] -= fy;
  }

  // ---------------------------------------------------------------- grid --

  private computeBounds(): void {
    const n = this.count;
    if (n === 0) {
      this.minX = this.minY = this.maxX = this.maxY = 0;
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const xi = this.x[i];
      const yi = this.y[i];
      if (xi < minX) minX = xi;
      if (xi > maxX) maxX = xi;
      if (yi < minY) minY = yi;
      if (yi > maxY) maxY = yi;
    }
    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;
  }

  private buildGrid(): void {
    const o = this.options;
    const bw = Math.max(this.maxX - this.minX, 1e-6);
    const bh = Math.max(this.maxY - this.minY, 1e-6);
    // size cells so average occupancy stays bounded (~3 nodes/cell); otherwise
    // the 3×3 neighbour scan grows quadratically with node count.
    const targetCells = Math.max(1, Math.ceil(this.count / 3));
    const span = Math.max(bw, bh);
    const cs = Math.max(o.linkDistance * 0.5, span / Math.sqrt(targetCells));
    this.cellSize = cs;
    const cutoff = 2 * o.linkDistance;
    this.near2 = cutoff * cutoff;
    const cols = Math.max(1, Math.ceil(bw / cs));
    const rows = Math.max(1, Math.ceil(bh / cs));
    this.cols = cols;
    this.rows = rows;

    const cells = cols * rows;
    this.cellCount.fill(0, 0, cells);
    for (let i = 0; i < this.count; i++) {
      const cx = Math.min(cols - 1, Math.floor((this.x[i] - this.minX) / cs));
      const cy = Math.min(rows - 1, Math.floor((this.y[i] - this.minY) / cs));
      const c = cx + cy * cols;
      this.cellOf[i] = c;
      this.cellCount[c]++;
    }
    let acc = 0;
    for (let c = 0; c < cells; c++) {
      this.cellStart[c] = acc;
      acc += this.cellCount[c];
    }
    // second pass: scatter node indices into the per-cell ordered run
    this.cursor.set(this.cellStart.subarray(0, cells));
    for (let i = 0; i < this.count; i++) {
      this.order[this.cursor[this.cellOf[i]]++] = i;
    }
  }

  private applyRepulsion(i: number): void {
    const xi = this.x[i];
    const yi = this.y[i];
    const cs = this.cellSize;
    const cols = this.cols;
    const rows = this.rows;
    const charge = this.options.charge;
    const near2 = this.near2;
    const ri = this.radius[i];

    const ccx = Math.min(cols - 1, Math.max(0, Math.floor((xi - this.minX) / cs)));
    const ccy = Math.min(rows - 1, Math.max(0, Math.floor((yi - this.minY) / cs)));

    // near field: own cell + 8 neighbours, direct pairwise repulsion and overlap separation
    let fx = 0;
    let fy = 0;
    for (let ny = ccy - 1; ny <= ccy + 1; ny++) {
      if (ny < 0 || ny >= rows) continue;
      for (let nx = ccx - 1; nx <= ccx + 1; nx++) {
        if (nx < 0 || nx >= cols) continue;
        const cell = nx + ny * cols;
        let k = this.cellStart[cell];
        const end = k + this.cellCount[cell];
        while (k < end) {
          const j = this.order[k];
          k++;
          if (j === i) continue;
          let dx = this.x[j] - xi;
          let dy = this.y[j] - yi;
          let d2 = dx * dx + dy * dy;
          if (d2 <= near2) {
            const soft = d2 + EPS2;
            const invD3 = 1 / (soft * Math.sqrt(soft));
            const f = charge * this.mass[j] * invD3;
            fx -= dx * f;
            fy -= dy * f;
          }
          const rSum = ri + this.radius[j];
          if (d2 < rSum * rSum) {
            if (d2 < 1e-8) {
              dx = (j - i) * 1e-3;
              dy = 1e-3;
              d2 = dx * dx + dy * dy;
            }
            const d = Math.sqrt(d2);
            const push = Math.min(rSum - d, rSum) * COLLISION_K;
            fx -= (dx / d) * push;
            fy -= (dy / d) * push;
          }
        }
      }
    }
    this.ax[i] += fx;
    this.ay[i] += fy;

    // far field: iterative Barnes–Hut aggregation
    this.walkQuadtree(i, xi, yi, this.options.theta * this.options.theta, near2);
  }

  // ------------------------------------------------------- Barnes–Hut --

  private allocNode(): number {
    const node = this.pool++;
    const cb = node * 4;
    this.qChild[cb] = -1;
    this.qChild[cb + 1] = -1;
    this.qChild[cb + 2] = -1;
    this.qChild[cb + 3] = -1;
    this.qLeafN[node] = 0;
    this.qIsLeaf[node] = 1;
    this.qMass[node] = 0;
    this.qComX[node] = 0;
    this.qComY[node] = 0;
    return node;
  }

  private buildQuadtree(): void {
    this.pool = 0;
    const root = this.allocNode();
    this.qRoot = root;
    const side = Math.max(this.maxX - this.minX, this.maxY - this.minY, 1);
    this.qCX[root] = (this.minX + this.maxX) / 2;
    this.qCY[root] = (this.minY + this.maxY) / 2;
    this.qSize[root] = side;
    for (let i = 0; i < this.count; i++) {
      this.insert(root, i, 0);
    }
  }

  private insert(node: number, i: number, depth: number): void {
    const xi = this.x[i];
    const yi = this.y[i];
    const mi = this.mass[i];

    if (this.qIsLeaf[node] === 1 && this.qLeafN[node] < Q_LEAF_CAP) {
      const slot = this.qLeafN[node];
      this.qLeaf[node * Q_LEAF_CAP + slot] = i;
      this.qLeafN[node] = slot + 1;
      const oldMass = this.qMass[node];
      const newMass = oldMass + mi;
      this.qComX[node] = oldMass === 0 ? xi : (this.qComX[node] * oldMass + xi * mi) / newMass;
      this.qComY[node] = oldMass === 0 ? yi : (this.qComY[node] * oldMass + yi * mi) / newMass;
      this.qMass[node] = newMass;
      return;
    }

    if (this.qIsLeaf[node] === 1 && depth < Q_MAX_DEPTH) {
      // subdivide: move the existing leaf occupants into fresh children
      const leafBase = node * Q_LEAF_CAP;
      this.qIsLeaf[node] = 0;
      this.qLeafN[node] = 0;
      const half = this.qSize[node] / 2;
      const cx = this.qCX[node];
      const cy = this.qCY[node];
      const c0 = this.allocNode();
      const c1 = this.allocNode();
      const c2 = this.allocNode();
      const c3 = this.allocNode();
      const cb = node * 4;
      this.qChild[cb] = c0;
      this.qChild[cb + 1] = c1;
      this.qChild[cb + 2] = c2;
      this.qChild[cb + 3] = c3;
      this.childBounds(c0, cx - half, cy - half, half);
      this.childBounds(c1, cx + half, cy - half, half);
      this.childBounds(c2, cx - half, cy + half, half);
      this.childBounds(c3, cx + half, cy + half, half);
      for (let s = 0; s < Q_LEAF_CAP; s++) {
        const p = this.qLeaf[leafBase + s];
        if (p >= 0) this.insert(this.quadrant(node, this.x[p], this.y[p]), p, depth + 1);
      }
      this.insert(this.quadrant(node, xi, yi), i, depth + 1);
      this.recomputeMass(node);
      return;
    }

    // internal node, or depth-guarded leaf: descend into the matching quadrant
    if (this.qIsLeaf[node] === 0) {
      const child = this.quadrant(node, xi, yi);
      this.insert(child, i, depth + 1);
      this.recomputeMass(node);
    }
  }

  private childBounds(node: number, cx: number, cy: number, size: number): void {
    this.qCX[node] = cx;
    this.qCY[node] = cy;
    this.qSize[node] = size;
  }

  private quadrant(node: number, xi: number, yi: number): number {
    const left = xi < this.qCX[node];
    const top = yi < this.qCY[node];
    const cb = node * 4;
    if (left) return top ? this.qChild[cb] : this.qChild[cb + 2];
    return top ? this.qChild[cb + 1] : this.qChild[cb + 3];
  }

  private recomputeMass(node: number): void {
    let mass = 0;
    let mx = 0;
    let my = 0;
    const cb = node * 4;
    for (let q = 0; q < 4; q++) {
      const k = this.qChild[cb + q];
      if (k >= 0) {
        const km = this.qMass[k];
        mass += km;
        mx += this.qComX[k] * km;
        my += this.qComY[k] * km;
      }
    }
    this.qMass[node] = mass;
    if (mass > 0) {
      this.qComX[node] = mx / mass;
      this.qComY[node] = my / mass;
    }
  }

  private walkQuadtree(
    i: number,
    xi: number,
    yi: number,
    theta2: number,
    near2: number,
  ): void {
    const stack = this.walkStack;
    let sp = 0;
    stack[sp++] = this.qRoot;
    const charge = this.options.charge;
    while (sp > 0) {
      const node = stack[--sp];
      if (node < 0) continue;
      if (this.qIsLeaf[node] === 1) {
        const cnt = this.qLeafN[node];
        const lb = node * Q_LEAF_CAP;
        for (let s = 0; s < cnt; s++) {
          const j = this.qLeaf[lb + s];
          if (j === i) continue;
          const dx = this.x[j] - xi;
          const dy = this.y[j] - yi;
          const d2 = dx * dx + dy * dy;
          if (d2 < near2) continue; // already handled by the grid
          const soft = d2 + EPS2;
          const invD3 = 1 / (soft * Math.sqrt(soft));
          const f = charge * this.mass[j] * invD3;
          this.ax[i] -= dx * f;
          this.ay[i] -= dy * f;
        }
        continue;
      }

      const dx = this.qComX[node] - xi;
      const dy = this.qComY[node] - yi;
      const d2 = dx * dx + dy * dy;
      const side = this.qSize[node];
      if (d2 > 0 && side * side < theta2 * d2) {
        // far enough: treat the whole cluster as one centre of mass
        const d = Math.sqrt(d2 + EPS2);
        const f = (charge * this.qMass[node]) / (d2 + EPS2);
        this.ax[i] -= (dx / d) * f;
        this.ay[i] -= (dy / d) * f;
        continue;
      }
      const cb = node * 4;
      const c0 = this.qChild[cb];
      const c1 = this.qChild[cb + 1];
      const c2 = this.qChild[cb + 2];
      const c3 = this.qChild[cb + 3];
      if (c0 >= 0) stack[sp++] = c0;
      if (c1 >= 0) stack[sp++] = c1;
      if (c2 >= 0) stack[sp++] = c2;
      if (c3 >= 0) stack[sp++] = c3;
    }
  }
}

/**
 * Build a deterministic layout for the given graph. Positions are owned by the
 * returned state; the graph itself is never mutated.
 */
export function createLayout(graph: GpuGraph, opts?: Partial<LayoutOptions>): LayoutState {
  return new LayoutImpl(graph, opts);
}
