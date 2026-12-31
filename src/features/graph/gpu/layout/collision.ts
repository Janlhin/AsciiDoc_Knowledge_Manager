/**
 * Shared deterministic node-radius collision separation for both GPU layout
 * kernels (single-thread `layout.ts` and every `pool-worker.ts` shard).
 *
 * Uses a fixed-cell spatial hash over the full position snapshot so each owned
 * node only visits candidate discs in its 3×3 neighbouring cells. Cell size is
 * twice the maximum rendered node radius, so every overlapping pair is reached
 * regardless of graph size — no `n <= 64` cutoff and no per-tick heap allocation.
 */
import { nodeRadius } from "../geometry";
import { collisionPairInto, type ForceDelta } from "./forces";

/** Maximum possible sum of two node radii at unit node scale. */
const CELL_SIZE = 2 * nodeRadius(Number.MAX_SAFE_INTEGER, 1);
const HASH_A = 73856093;
const HASH_B = 19349663;

export class CollisionGrid {
  private readonly head: Int32Array;
  private readonly next: Int32Array;
  private readonly delta: ForceDelta = { fx: 0, fy: 0 };

  constructor(n: number) {
    let size = 16;
    while (size < Math.max(16, 2 * n)) size <<= 1;
    this.head = new Int32Array(size);
    this.next = new Int32Array(n);
  }

  private hash(cx: number, cy: number): number {
    return ((Math.imul(cx, HASH_A) ^ Math.imul(cy, HASH_B)) >>> 0) & (this.head.length - 1);
  }

  /** Rebuild the spatial hash from one coherent position snapshot. */
  build(x: ArrayLike<number>, y: ArrayLike<number>): void {
    this.head.fill(-1);
    for (let i = 0; i < this.next.length; i++) {
      const h = this.hash(Math.floor(x[i] / CELL_SIZE), Math.floor(y[i] / CELL_SIZE));
      this.next[i] = this.head[h];
      this.head[h] = i;
    }
  }

  /** Accumulate the overlap-separation force on node `i` into `outFx[slot]` / `outFy[slot]`. */
  compute(
    i: number,
    x: ArrayLike<number>,
    y: ArrayLike<number>,
    radius: ArrayLike<number>,
    outFx: Float32Array,
    outFy: Float32Array,
    slot: number,
  ): void {
    const xi = x[i];
    const yi = y[i];
    const cx = Math.floor(xi / CELL_SIZE);
    const cy = Math.floor(yi / CELL_SIZE);
    const ri = radius[i];
    let ax = 0;
    let ay = 0;
    for (let gx = -1; gx <= 1; gx++) {
      for (let gy = -1; gy <= 1; gy++) {
        let j = this.head[this.hash(cx + gx, cy + gy)];
        while (j >= 0) {
          if (j !== i) {
            const dx = x[j] - xi;
            const dy = y[j] - yi;
            const rSum = ri + radius[j];
            // cheap reject before the sqrt inside collisionPairInto
            if (dx * dx + dy * dy < rSum * rSum) {
              collisionPairInto(this.delta, ri, radius[j], xi, yi, x[j], y[j]);
              ax += this.delta.fx;
              ay += this.delta.fy;
            }
          }
          j = this.next[j];
        }
      }
    }
    outFx[slot] += ax;
    outFy[slot] += ay;
  }
}
