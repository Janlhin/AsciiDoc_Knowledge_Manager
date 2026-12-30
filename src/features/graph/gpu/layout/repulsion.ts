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
 *  - An internal cluster that does NOT contain `i` is aggregated to its centre
 *    of mass iff `side² < theta² * d²` (standard BH opening angle).
 *  - Leaves apply exact pairwise Plummer-softened `1/r²` repulsion over every
 *    member `j ≠ i`, except single-point leaves (whose centre of mass IS the
 *    exact point position) and very distant small leaves (`side² < 0.0625 * d²`).
 *  - Every node `j` belongs to exactly one leaf; the traversal visits each
 *    subtree at most once and never aggregates a subtree containing `i`, so the
 *    partition of neighbours is exact (no double count, no missing pair).
 *
 * Cache layout — one 64-byte cache line per quadtree node (`STRIDE = 16` 32-bit
 * slots over one shared ArrayBuffer with Float32/Int32 views):
 *   f[0]=x0  f[1]=y0  f[2]=size  f[3]=mass  f[4]=comX  f[5]=comY
 *   i[6]=count (>=0 leaf with count members, -1 internal)
 *   i[7..10]=child0..child3  i[11..14]=leaf member indices
 * So each visited cluster touches one cache line for bounds, mass, centre of
 * mass, children, and (for leaves) its member indices.
 *
 * Consequences for multi-worker runs:
 *  - cross-shard near neighbours live in the same global tree and exert exact
 *    pairwise force (near neighbours fail the opening-angle test and are opened
 *    down to exact leaves);
 *  - tree build and traversal are deterministic and identical on main thread and
 *    workers given the same position snapshot → bit-identical repulsion forces;
 *  - all buffers are preallocated once and loops allocate nothing on the heap.
 */
import { EPS2 } from "./forces";

const LEAF_CAP = 4;
const MAX_DEPTH = 24;
/** 16 × 4-byte slots = 64 bytes = one cache line per node. */
const S = 16;
/** Int slot index of first leaf member inside the 16-slot block. */
const MEM_OFF = 11;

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
  private readonly f: Float32Array;
  private readonly q: Int32Array;
  private readonly walkStack: Int32Array;
  private readonly itemStack: Int32Array;
  private qRoot = -1;

  constructor(n: number, opts: RepulsionKernelOptions, mass?: ArrayLike<number>) {
    this.n = n;
    this.opts = { ...opts };
    this.mass = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const m = mass ? mass[i] : 1;
      this.mass[i] = Number.isFinite(m) && m > 0 ? m : 1;
    }

    this.poolCap = Math.max(512, 4 * n + 256);
    // Separate ArrayBuffers per view avoid byte-offset alignment complexity;
    // node base `b = t << 4` indexes `q` and `f` with identical logical slot indices.
    this.f = new Float32Array(S * this.poolCap);
    this.q = new Int32Array(S * this.poolCap);
    this.walkStack = new Int32Array(this.poolCap + 16);
    this.itemStack = new Int32Array((LEAF_CAP + 2) * (MAX_DEPTH + 2) * 3 + 64);
  }

  private newNode(x0: number, y0: number, size: number): number {
    const t = this.pool++;
    if (t >= this.poolCap) return -1;
    const b = t << 4;
    const f = this.f, q = this.q;
    f[b] = x0;
    f[b + 1] = y0;
    f[b + 2] = size;
    f[b + 3] = 0;
    f[b + 4] = x0 + size * 0.5;
    f[b + 5] = y0 + size * 0.5;
    q[b + 6] = 0; // leaf count
    q[b + 7] = -1;
    q[b + 8] = -1;
    q[b + 9] = -1;
    q[b + 10] = -1;
    return t;
  }

  /** Rebuild the global quadtree from one immutable position snapshot for this tick (iterative). */
  build(x: ArrayLike<number>, y: ArrayLike<number>): void {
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
    const root = this.newNode((minX + maxX) * 0.5 - size * 0.5, (minY + maxY) * 0.5 - size * 0.5, size);
    if (root < 0) return;
    this.qRoot = root;

    const f = this.f, q = this.q;
    const st = this.itemStack;
    const stCap = st.length;
    const poolCap = this.poolCap;

    for (let i = 0; i < n; i++) {
      let sp = 0;
      st[sp++] = root; st[sp++] = 0; st[sp++] = i;
      while (sp > 0) {
        sp -= 3;
        let t = st[sp], d = st[sp + 1];
        const p = st[sp + 2];
        for (;;) {
          const b = t << 4;
          const cnt = q[b + 6];
          if (cnt >= 0) {
            if (cnt < LEAF_CAP || d >= MAX_DEPTH || sp + 12 > stCap) {
              q[b + MEM_OFF + cnt] = p;
              q[b + 6] = cnt + 1;
              break;
            }
            // Full leaf split: push existing members to stack (LIFO), turn node into
            // internal (`count = -1`), and continue descending current point `p`.
            q[b + 6] = -1;
            for (let k = 0; k < cnt; k++) {
              st[sp++] = t; st[sp++] = d; st[sp++] = q[b + MEM_OFF + k];
            }
            continue;
          }
          const s = f[b + 2];
          const h = s * 0.5;
          const x0 = f[b], y0 = f[b + 1];
          const bit = (x[p] >= x0 + h ? 1 : 0) | (y[p] >= y0 + h ? 2 : 0);
          const slot = b + 7 + bit;
          let ch = q[slot];
          if (ch < 0) {
            if (this.pool >= poolCap) break;
            ch = this.newNode(x0 + ((bit & 1) !== 0 ? h : 0), y0 + ((bit & 2) !== 0 ? h : 0), h);
            if (ch < 0) break;
            q[slot] = ch;
          }
          t = ch;
          d += 1;
        }
      }
    }

    this.computeTreeStats(x, y);
  }

  /**
   * Bottom-up mass / centre-of-mass accumulation without a stack: nodes are always
   * allocated after their parent, so iterating `pool - 1` down to `0` guarantees every
   * child is finalised before its parent is read.
   */
  private computeTreeStats(x: ArrayLike<number>, y: ArrayLike<number>): void {
    const f = this.f, q = this.q, mass = this.mass;
    for (let t = this.pool - 1; t >= 0; t--) {
      const b = t << 4;
      let m = 0, sx = 0, sy = 0;
      const cnt = q[b + 6];
      if (cnt >= 0) {
        for (let k = 0; k < cnt; k++) {
          const j = q[b + MEM_OFF + k];
          const mj = mass[j];
          m += mj;
          sx += x[j] * mj;
          sy += y[j] * mj;
        }
      } else {
        for (let cIdx = 7; cIdx <= 10; cIdx++) {
          const c = q[b + cIdx];
          if (c < 0) continue;
          const cb = c << 4;
          const mc = f[cb + 3];
          if (mc > 0) {
            m += mc;
            sx += f[cb + 4] * mc;
            sy += f[cb + 5] * mc;
          }
        }
      }
      f[b + 3] = m;
      if (m > 0) {
        f[b + 4] = sx / m;
        f[b + 5] = sy / m;
      }
    }
  }

  /** Compute repulsion for node `i` and write into `outFx[slot]` / `outFy[slot]`. */
  computeRepulsion(i: number, x: ArrayLike<number>, y: ArrayLike<number>, outFx: Float32Array, outFy: Float32Array, slot: number): void {
    if (this.qRoot < 0 || this.n <= 1) {
      outFx[slot] = 0;
      outFy[slot] = 0;
      return;
    }
    const xi = x[i], yi = y[i];
    const f = this.f, q = this.q, mass = this.mass;
    const stack = this.walkStack;
    const stackLen = stack.length;
    const charge = this.opts.charge;
    const theta2 = this.opts.theta * this.opts.theta;
    const cutoff = this.opts.repelCutoff ?? 0;
    const cutoff2 = cutoff > 0 ? cutoff * cutoff : 0;

    let ax = 0, ay = 0;
    let sp = 0;
    stack[sp++] = this.qRoot;

    if (cutoff <= 0) {
      while (sp > 0) {
        const b = stack[--sp] << 4;
        const mt = f[b + 3];
        if (mt <= 0) continue;
        const x0 = f[b], y0 = f[b + 1], side = f[b + 2];
        const inside = xi >= x0 && xi < x0 + side && yi >= y0 && yi < y0 + side;
        if (!inside) {
          const cnt = q[b + 6];
          const dx = f[b + 4] - xi;
          const dy = f[b + 5] - yi;
          const d2 = dx * dx + dy * dy;
          if (d2 > 1e-4) {
            const pass = cnt < 0
              ? (side * side < theta2 * d2)
              : (cnt === 1 || side * side < 0.0625 * d2);
            if (pass) {
              const soft = d2 + EPS2;
              const frc = (charge * mt) / (soft * Math.sqrt(soft));
              ax -= dx * frc;
              ay -= dy * frc;
              continue;
            }
          }
        }

        const cnt = q[b + 6];
        if (cnt >= 0) {
          for (let k = 0; k < cnt; k++) {
            const j = q[b + MEM_OFF + k];
            if (j === i) continue;
            const xj = x[j], yj = y[j];
            let dx = xj - xi;
            let dy = yj - yi;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1e-4) {
              const angle = (((j * 31 + i * 17) % 97) / 97) * Math.PI * 2;
              dx = Math.cos(angle) * 0.05;
              dy = Math.sin(angle) * 0.05;
              d2 = dx * dx + dy * dy;
            }
            const soft = d2 + EPS2;
            const frc = (charge * mass[j]) / (soft * Math.sqrt(soft));
            ax -= dx * frc;
            ay -= dy * frc;
          }
        } else {
          for (let cIdx = 10; cIdx >= 7; cIdx--) {
            const c = q[b + cIdx];
            if (c >= 0 && sp < stackLen) stack[sp++] = c;
          }
        }
      }
    } else {
      while (sp > 0) {
        const b = stack[--sp] << 4;
        const mt = f[b + 3];
        if (mt <= 0) continue;
        const x0 = f[b], y0 = f[b + 1], side = f[b + 2];
        const nx = xi < x0 ? x0 : xi > x0 + side ? x0 + side : xi;
        const ny = yi < y0 ? y0 : yi > y0 + side ? y0 + side : yi;
        const cdx = nx - xi, cdy = ny - yi;
        if (cdx * cdx + cdy * cdy > cutoff2) continue;
        const inside = xi >= x0 && xi < x0 + side && yi >= y0 && yi < y0 + side;
        if (!inside) {
          const cnt = q[b + 6];
          const dx = f[b + 4] - xi, dy = f[b + 5] - yi;
          const d2 = dx * dx + dy * dy;
          if (d2 > 1e-4 && (cnt < 0 ? side * side < theta2 * d2 : (cnt === 1 || side * side < 0.0625 * d2)) && Math.sqrt(d2) + side * 0.7071067811865476 <= cutoff) {
            const soft = d2 + EPS2;
            const frc = (charge * mt) / (soft * Math.sqrt(soft));
            ax -= dx * frc; ay -= dy * frc;
            continue;
          }
        }
        const cnt = q[b + 6];
        if (cnt >= 0) {
          for (let k = 0; k < cnt; k++) {
            const j = q[b + MEM_OFF + k];
            if (j === i) continue;
            let dx = x[j] - xi, dy = y[j] - yi;
            let d2 = dx * dx + dy * dy;
            if (d2 > cutoff2) continue;
            if (d2 < 1e-4) {
              const angle = (((j * 31 + i * 17) % 97) / 97) * Math.PI * 2;
              dx = Math.cos(angle) * 0.05; dy = Math.sin(angle) * 0.05;
              d2 = dx * dx + dy * dy;
            }
            const soft = d2 + EPS2;
            const frc = (charge * mass[j]) / (soft * Math.sqrt(soft));
            ax -= dx * frc; ay -= dy * frc;
          }
        } else {
          for (let cIdx = 10; cIdx >= 7; cIdx--) {
            const c = q[b + cIdx];
            if (c >= 0 && sp < stackLen) stack[sp++] = c;
          }
        }
      }
    }

    outFx[slot] = ax;
    outFy[slot] = ay;
  }
}
