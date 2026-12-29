/**
 * Unified deterministic repulsion kernel shared by `layout.ts` (single thread)
 * and `pool-worker.ts` (every shard worker).
 *
 * Why this module exists (root cause of the distorted GPU layout rejected in #272):
 * pool workers previously built a near grid containing ONLY their own shard's
 * nodes — cross-shard near repulsion was literally zero — and pushed against
 * every other shard as one giant point mass at its centre of mass. Meanwhile
 * `layout.ts` had a near/far cutoff overlap, mis-centred quadtree child squares,
 * and dropped points when a leaf filled at max depth.
 *
 * Model here — textbook Barnes–Hut over ONE quadtree of ALL nodes:
 *  - Leaf clusters (capacity LEAF_CAP, or coincident sites at MAX_DEPTH) apply
 *    exact pairwise `1/r²` soft repulsion over every member `j ≠ i`.
 *  - Internal clusters aggregate to their centre of mass ONLY when they do not
 *    contain `i` AND satisfy the opening angle `side² < theta² * d²`. Otherwise
 *    `walk` recurses into their four children in fixed order 0→3.
 *  - Every node `j` belongs to exactly one leaf; the traversal visits each
 *    subtree at most once and never aggregates a subtree containing `i`, so the
 *    partition of neighbours is exact (no double count, no missing pair).
 *
 * Consequences for multi-worker runs:
 *  - cross-shard near neighbours live in the same global tree and exert exact
 *    pairwise force (near neighbours fail the opening-angle test and are recursed
 *    down to exact leaves);
 *  - node `i` gets the identical neighbour summation order whether evaluated on
 *    the main thread or by any shard worker → bit-identical repulsion forces;
 *  - all buffers are preallocated once; hot loops allocate no closures/objects.
 */
import { EPS2 } from "./forces";

const LEAF_CAP = 4;
const MAX_DEPTH = 24;

export interface RepulsionKernelOptions {
  theta: number;
  charge: number;
  /** Optional repulsion cutoff distance (world units); <= 0 / undefined = uncut. */
  repelCutoff?: number;
}

export class RepulsionKernel {
  readonly n: number;
  readonly opts: RepulsionKernelOptions;
  readonly mass: Float32Array;

  private readonly poolCap: number;
  private pool = 0;
  private readonly qX0: Float32Array;
  private readonly qY0: Float32Array;
  private readonly qX1: Float32Array;
  private readonly qY1: Float32Array;
  private readonly qSize: Float32Array;
  private readonly qComX: Float32Array;
  private readonly qComY: Float32Array;
  private readonly qMass: Float32Array;
  private readonly qCh: Int32Array;
  private readonly qHead: Int32Array;
  private readonly qCount: Int32Array;
  private readonly qIsLeaf: Uint8Array;
  private readonly qNext: Int32Array;
  private readonly postStack: Int32Array;
  private qRoot = -1;

  private curX: ArrayLike<number> = [];
  private curY: ArrayLike<number> = [];
  private pairFx = 0;
  private pairFy = 0;
  private accX = 0;
  private accY = 0;
  private curXi = 0;
  private curYi = 0;
  private curI = 0;

  constructor(n: number, opts: RepulsionKernelOptions, mass?: ArrayLike<number>) {
    this.n = n;
    this.opts = { ...opts };
    this.mass = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const m = mass ? mass[i] : 1;
      this.mass[i] = Number.isFinite(m) && m > 0 ? m : 1;
    }

    this.poolCap = Math.max(512, 16 * n + 64);
    this.qX0 = new Float32Array(this.poolCap);
    this.qY0 = new Float32Array(this.poolCap);
    this.qX1 = new Float32Array(this.poolCap);
    this.qY1 = new Float32Array(this.poolCap);
    this.qSize = new Float32Array(this.poolCap);
    this.qComX = new Float32Array(this.poolCap);
    this.qComY = new Float32Array(this.poolCap);
    this.qMass = new Float32Array(this.poolCap);
    this.qCh = new Int32Array(4 * this.poolCap);
    this.qHead = new Int32Array(this.poolCap);
    this.qCount = new Int32Array(this.poolCap);
    this.qIsLeaf = new Uint8Array(this.poolCap);
    this.qNext = new Int32Array(Math.max(n, 1));
    this.postStack = new Int32Array(this.poolCap * 2 + 16);
  }

  /** Rebuild the global quadtree from one immutable position snapshot for this tick. */
  build(x: ArrayLike<number>, y: ArrayLike<number>): void {
    this.curX = x;
    this.curY = y;
    this.pool = 0;
    const n = this.n;
    if (n === 0) {
      this.qRoot = -1;
      return;
    }

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const xi = x[i], yi = y[i];
      if (!Number.isFinite(xi) || !Number.isFinite(yi)) continue;
      if (xi < minX) minX = xi;
      if (xi > maxX) maxX = xi;
      if (yi < minY) minY = yi;
      if (yi > maxY) maxY = yi;
    }
    if (!Number.isFinite(minX)) {
      minX = 0; minY = 0; maxX = 0; maxY = 0;
    }
    const span = Math.max(maxX - minX, maxY - minY, 1e-3);
    const size = span * 1.0001 + 1e-3;
    const x0 = (minX + maxX) * 0.5 - size * 0.5;
    const y0 = (minY + maxY) * 0.5 - size * 0.5;
    this.qRoot = this.allocNode(x0, y0, size);
    if (this.qRoot < 0) return;
    for (let i = 0; i < n; i++) this.insertPoint(this.qRoot, 0, i);
    this.computeTreeStats();
  }

  private allocNode(x0: number, y0: number, size: number): number {
    if (this.pool >= this.poolCap) return -1;
    const t = this.pool++;
    this.qX0[t] = x0;
    this.qY0[t] = y0;
    this.qX1[t] = x0 + size;
    this.qY1[t] = y0 + size;
    this.qSize[t] = size;
    this.qComX[t] = x0 + size * 0.5;
    this.qComY[t] = y0 + size * 0.5;
    this.qMass[t] = 0;
    this.qCh[4 * t] = -1;
    this.qCh[4 * t + 1] = -1;
    this.qCh[4 * t + 2] = -1;
    this.qCh[4 * t + 3] = -1;
    this.qHead[t] = -1;
    this.qCount[t] = 0;
    this.qIsLeaf[t] = 1;
    return t;
  }

  private pushLeaf(t: number, i: number): void {
    this.qNext[i] = this.qHead[t];
    this.qHead[t] = i;
    this.qCount[t] += 1;
  }

  private ensureChild(t: number, i: number): number {
    const px = this.curX[i], py = this.curY[i];
    const midX = (this.qX0[t] + this.qX1[t]) * 0.5;
    const midY = (this.qY0[t] + this.qY1[t]) * 0.5;
    // Exact quadrant routing matching child [x0, x1) bounds; midpoint matches child centre.
    const bit = (px >= midX ? 1 : 0) | (py >= midY ? 2 : 0);
    const slot = 4 * t + bit;
    let child = this.qCh[slot];
    if (child < 0) {
      const half = this.qSize[t] * 0.5;
      const cx0 = this.qX0[t] + (bit & 1 ? half : 0);
      const cy0 = this.qY0[t] + (bit & 2 ? half : 0);
      child = this.allocNode(cx0, cy0, half);
      this.qCh[slot] = child;
    }
    return child;
  }

  /** Recursively insert point `i` into node `t` (depth strictly increments per level, ≤ MAX_DEPTH). */
  private insertPoint(t: number, depth: number, i: number): void {
    if (t < 0) return;
    if (this.qIsLeaf[t]) {
      // Linked-list leaves never drop points, even at MAX_DEPTH coincident sites.
      if (this.qCount[t] >= LEAF_CAP && depth < MAX_DEPTH) {
        this.qIsLeaf[t] = 0;
        let head = this.qHead[t];
        this.qHead[t] = -1;
        this.qCount[t] = 0;
        while (head >= 0) {
          const next = this.qNext[head];
          const child = this.ensureChild(t, head);
          if (child >= 0) this.insertPoint(child, depth + 1, head);
          else this.pushLeaf(t, head);
          head = next;
        }
        const ci = this.ensureChild(t, i);
        if (ci >= 0) this.insertPoint(ci, depth + 1, i);
        return;
      }
      this.pushLeaf(t, i);
      return;
    }
    const child = this.ensureChild(t, i);
    if (child >= 0) this.insertPoint(child, depth + 1, i);
  }

  private computeTreeStats(): void {
    const root = this.qRoot;
    if (root < 0) return;
    let sp = 0;
    this.postStack[sp++] = root;
    while (sp > 0) {
      const v = this.postStack[--sp];
      if (v < 0) {
        const t = -v - 1;
        let m = 0, sx = 0, sy = 0;
        for (let b = 0; b < 4; b++) {
          const c = this.qCh[4 * t + b];
          if (c < 0) continue;
          const mc = this.qMass[c];
          if (mc > 0) {
            m += mc;
            sx += this.qComX[c] * mc;
            sy += this.qComY[c] * mc;
          }
        }
        this.qMass[t] = m;
        if (m > 0) {
          this.qComX[t] = sx / m;
          this.qComY[t] = sy / m;
        }
      } else if (this.qIsLeaf[v]) {
        const t = v;
        let m = 0, sx = 0, sy = 0;
        for (let j = this.qHead[t]; j >= 0; j = this.qNext[j]) {
          const px = this.curX[j], py = this.curY[j], mj = this.mass[j];
          m += mj;
          sx += px * mj;
          sy += py * mj;
        }
        this.qMass[t] = m;
        if (m > 0) {
          this.qComX[t] = sx / m;
          this.qComY[t] = sy / m;
        }
      } else {
        this.postStack[sp++] = -v - 1;
        for (let b = 3; b >= 0; b--) {
          const c = this.qCh[4 * v + b];
          if (c >= 0 && sp < this.postStack.length) this.postStack[sp++] = c;
        }
      }
    }
  }

  private addPair(charge: number, mj: number, xj: number, yj: number, j: number): void {
    let dx = xj - this.curXi;
    let dy = yj - this.curYi;
    const d2 = dx * dx + dy * dy;
    if (d2 < 1e-4) {
      // Deterministic micro-offset for coincident sites (seedless, order-stable).
      const angle = (((j * 31 + this.curI * 17) % 97) / 97) * Math.PI * 2;
      dx = Math.cos(angle) * 0.05;
      dy = Math.sin(angle) * 0.05;
    }
    const soft = dx * dx + dy * dy + EPS2;
    const invD3 = 1 / (soft * Math.sqrt(soft));
    const f = charge * mj * invD3;
    this.pairFx = -dx * f;
    this.pairFy = -dy * f;
  }

  /** Compute repulsion for node `i` and write into `outFx[slot]` / `outFy[slot]`. */
  computeRepulsion(i: number, x: ArrayLike<number>, y: ArrayLike<number>, outFx: Float32Array, outFy: Float32Array, slot: number): void {
    if (this.qRoot < 0 || this.n <= 1) {
      outFx[slot] = 0;
      outFy[slot] = 0;
      return;
    }
    this.curXi = x[i];
    this.curYi = y[i];
    this.curI = i;
    this.accX = 0;
    this.accY = 0;
    const cutoff = this.opts.repelCutoff ?? 0;
    this.walk(this.qRoot, x, y, this.opts.charge, this.opts.theta * this.opts.theta, cutoff * cutoff, cutoff);
    outFx[slot] = this.accX;
    outFy[slot] = this.accY;
  }

  private walk(t: number, x: ArrayLike<number>, y: ArrayLike<number>, charge: number, theta2: number, cutoff2: number, cutoff: number): void {
    if (t < 0 || this.qMass[t] <= 0) return;
    const xi = this.curXi, yi = this.curYi;

    if (this.qIsLeaf[t]) {
      for (let j = this.qHead[t]; j >= 0; j = this.qNext[j]) {
        if (j === this.curI) continue;
        const xj = x[j], yj = y[j];
        if (cutoff > 0) {
          const pdx = xj - xi, pdy = yj - yi;
          if (pdx * pdx + pdy * pdy > cutoff2) continue;
        }
        this.addPair(charge, this.mass[j], xj, yj, j);
        this.accX += this.pairFx;
        this.accY += this.pairFy;
      }
      return;
    }

    // Far-cutoff skip: if the ENTIRE square of this cluster lies beyond the cutoff
    // radius from i, no member of it can repel i.
    if (cutoff > 0) {
      const cxNearest = xi < this.qX0[t] ? this.qX0[t] : xi > this.qX1[t] ? this.qX1[t] : xi;
      const cyNearest = yi < this.qY0[t] ? this.qY0[t] : yi > this.qY1[t] ? this.qY1[t] : yi;
      const cdx = cxNearest - xi, cdy = cyNearest - yi;
      if (cdx * cdx + cdy * cdy > cutoff2) return;
    }

    const inside =
      xi >= this.qX0[t] && xi < this.qX1[t] &&
      yi >= this.qY0[t] && yi < this.qY1[t];
    if (!inside) {
      const dx = this.qComX[t] - xi;
      const dy = this.qComY[t] - yi;
      const d2 = dx * dx + dy * dy;
      const side = this.qSize[t];
      if (d2 > 1e-4 && side * side < theta2 * d2) {
        // Only aggregate when the whole cluster is inside the cutoff sphere;
        // otherwise recurse to check cutoff per member (avoids partial-cutoff bias).
        const maxDist = Math.sqrt(d2) + side * Math.SQRT2 * 0.5;
        if (cutoff <= 0 || maxDist <= cutoff) {
          const soft = d2 + EPS2;
          const invD3 = 1 / (soft * Math.sqrt(soft));
          const f = charge * this.qMass[t] * invD3;
          this.accX -= dx * f;
          this.accY -= dy * f;
          return;
        }
      }
    }

    // Fixed child order 0→3 keeps floating-point summation identical on every thread.
    for (let b = 0; b < 4; b++) {
      const c = this.qCh[4 * t + b];
      if (c >= 0) this.walk(c, x, y, charge, theta2, cutoff2, cutoff);
    }
  }
}
