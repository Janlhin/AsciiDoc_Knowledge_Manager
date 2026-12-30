/**
 * T-063 (#20) — pure force helpers shared by the pool workers.
 *
 * The formulas mirror `layout.ts` so the pooled kernel stays on the same force
 * model as the single-thread reference. The `*Into` variants write into a
 * caller-owned scratch delta so the near-field pair loops allocate zero objects
 * per pair / per tick. No DOM, no randomness.
 */
import {
  COLLISION_K,
  EPS2,
  SOFT_EDGE_FACTOR,
  SOFT_EDGE_K,
  SOFT_EDGE_MAX_EXCESS,
  SPRING_K,
} from "./physics";
export { EPS2, SPRING_K };

/** Mutable force delta written by the `*Into` helpers. */
export interface ForceDelta {
  fx: number;
  fy: number;
}

/** Repulsion delta on node `i` from one neighbour `j`. */
export function repelPair(
  charge: number,
  massJ: number,
  xi: number,
  yi: number,
  xj: number,
  yj: number,
): { fx: number; fy: number } {
  const dx = xj - xi;
  const dy = yj - yi;
  const soft = dx * dx + dy * dy + EPS2;
  const invD3 = 1 / (soft * Math.sqrt(soft));
  const f = charge * massJ * invD3;
  return { fx: -dx * f, fy: -dy * f };
}

/** Allocation-free repulsion delta on `i` from `j`. */
export function repelPairInto(
  out: ForceDelta,
  charge: number,
  massJ: number,
  xi: number,
  yi: number,
  xj: number,
  yj: number,
): void {
  const dx = xj - xi;
  const dy = yj - yi;
  const soft = dx * dx + dy * dy + EPS2;
  const invD3 = 1 / (soft * Math.sqrt(soft));
  const f = charge * massJ * invD3;
  out.fx = -dx * f;
  out.fy = -dy * f;
}

/**
 * Overlap separation impulse on `i` from `j` (zero when the node circles do
 * not overlap). Coincident centres get a deterministic index-order nudge.
 */
export function collisionPairInto(
  out: ForceDelta,
  ri: number,
  rj: number,
  xi: number,
  yi: number,
  xj: number,
  yj: number,
): void {
  let dx = xj - xi;
  let dy = yj - yi;
  const rSum = ri + rj;
  let d2 = dx * dx + dy * dy;
  if (d2 >= rSum * rSum) {
    out.fx = 0;
    out.fy = 0;
    return;
  }
  if (d2 < 1e-8) {
    dx = 1e-3;
    dy = 1e-3;
    d2 = dx * dx + dy * dy;
  }
  const d = Math.sqrt(d2);
  const push = Math.min(rSum - d, rSum) * COLLISION_K;
  out.fx = -(dx / d) * push;
  out.fy = -(dy / d) * push;
}

/**
 * Spring force on the source endpoint of an edge. The matching force on the
 * target is the negation; callers split it to both ends. Edges longer than
 * `SOFT_EDGE_FACTOR × linkDistance` add a capped soft constraint that pulls
 * over-stretched links back without producing a force spike.
 */
export function springPair(
  linkDistance: number,
  xs: number,
  ys: number,
  xt: number,
  yt: number,
  springStrength = 1,
): { fx: number; fy: number } {
  let dx = xt - xs;
  let dy = yt - ys;
  let d2 = dx * dx + dy * dy;
  if (d2 < EPS2) {
    // coincident ends: deterministic nudge by endpoint order, no randomness.
    dx = 1e-3;
    dy = 1e-3;
    d2 = EPS2;
  }
  const d = Math.sqrt(d2);
  let f = SPRING_K * (d - linkDistance) * springStrength;
  const softLimit = linkDistance * SOFT_EDGE_FACTOR;
  if (d > softLimit) {
    f += SOFT_EDGE_K * Math.min(d - softLimit, linkDistance * SOFT_EDGE_MAX_EXCESS);
  }
  return { fx: (dx / d) * f, fy: (dy / d) * f };
}

/** Allocation-free spring + soft over-length constraint delta. */
export function springPairInto(
  out: ForceDelta,
  linkDistance: number,
  xs: number,
  ys: number,
  xt: number,
  yt: number,
): void {
  let dx = xt - xs;
  let dy = yt - ys;
  let d2 = dx * dx + dy * dy;
  if (d2 < EPS2) {
    dx = 1e-3;
    dy = 1e-3;
    d2 = EPS2;
  }
  const d = Math.sqrt(d2);
  let f = SPRING_K * (d - linkDistance);
  const softLimit = linkDistance * SOFT_EDGE_FACTOR;
  if (d > softLimit) {
    f += SOFT_EDGE_K * Math.min(d - softLimit, linkDistance * SOFT_EDGE_MAX_EXCESS);
  }
  out.fx = (dx / d) * f;
  out.fy = (dy / d) * f;
}
