/**
 * Shared deterministic physics constants and scalar formulas for the layout
 * kernels (single-thread reference and pool workers). Pure TS, no allocation,
 * no randomness: every formula depends only on node degree and current state.
 */
import { nodeRadius } from "../geometry";

/** squared softening distance so coincident nodes do not explode. */
export const EPS2 = 1;
/** spring stiffness along an edge. */
export const SPRING_K = 0.1;
/** stiffness of the overlap-separation impulse (node radius collision). */
export const COLLISION_K = 0.55;
/** edges longer than this multiple of `linkDistance` get a soft constraint. */
export const SOFT_EDGE_FACTOR = 3;
/** stiffness of the over-length soft constraint. */
export const SOFT_EDGE_K = 0.06;
/** cap on the excess length term, in multiples of `linkDistance`. */
export const SOFT_EDGE_MAX_EXCESS = 4;
/** retained velocity at rest. */
export const DAMPING_BASE = 0.9;
/** retained velocity under a strong force spike (adaptive floor). */
export const DAMPING_MIN = 0.62;
/** speed² normalised by linkDistance² where damping approaches its floor. */
export const DAMPING_SPEED_GAIN = 3;
/** extra damping weight for high-degree hubs. */
export const DAMPING_DEGREE_GAIN = 0.004;
/** per-tick speed ceiling, as a multiple of the preferred edge length. */
export const MAX_STEP_FACTOR = 1;
/** alpha floor; below it the layout is considered settled. */
export const ALPHA_MIN = 1e-3;
/** alpha injected by a local `wake()` reheat. */
export const WAKE_ALPHA = 0.28;
/** number of local ticks in a ~100 ms wake easing window (16 ms cadence). */
export const WAKE_TICKS = 6;
/** neighbourhood hops for `wake()` (1–2 hop local relayout). */
export const WAKE_HOPS = 2;

/** Inertial mass grows with degree so high-degree hubs resist acceleration. */
export function nodeInertialMass(degree: number): number {
  const d = Number.isFinite(degree) ? Math.max(0, degree) : 0;
  return Math.min(64, 1 + 0.5 * d);
}

/** Reciprocal of {@link nodeInertialMass}, precomputed per node. */
export function nodeInvMass(degree: number): number {
  return 1 / nodeInertialMass(degree);
}

/** Collision radius matches the rendered node circle at unit node scale. */
export function nodeCollisionRadius(degree: number): number {
  return nodeRadius(degree, 1);
}

/**
 * Per-node adaptive damping: fast nodes dissipate more energy (prevents
 * oscillation after a force spike), slow nodes keep momentum for a smooth
 * glide; high-degree hubs are damped slightly more than leaves.
 */
export function adaptiveDamping(
  vx: number,
  vy: number,
  degree: number,
  linkDistance: number,
): number {
  const link = linkDistance > 0 ? linkDistance : 40;
  const norm = (vx * vx + vy * vy) / (link * link);
  const deg = Number.isFinite(degree) ? Math.max(0, degree) : 0;
  return (
    (DAMPING_MIN + (DAMPING_BASE - DAMPING_MIN) / (1 + norm * DAMPING_SPEED_GAIN)) /
    (1 + deg * DAMPING_DEGREE_GAIN)
  );
}
