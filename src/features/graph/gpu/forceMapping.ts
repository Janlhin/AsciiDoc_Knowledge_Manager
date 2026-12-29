/**
 * Map the CPU graph force preferences (`GraphForces`) onto the GPU layout's
 * {@link LayoutOptions}. Pure and side-effect free so it can be unit tested
 * directly and reused both at layout creation and on in-place reheat.
 *
 * The two force models differ (D3 many-body / link / center / radial vs the
 * unified Barnes–Hut + spring kernel here), so this is a calibrated scale, not
 * an identity. Default CPU prefs map onto the GPU kernel's tuned defaults:
 *  - repel 200 → charge 100
 *  - center 0.06 → gravity 0.0032
 *  - linkForce 0.5 → springStrength 1
 *  - circle 0.06 → radial 0.006
 */
import type { GraphForces } from "../graphPrefs";
import type { LayoutOptions } from "./types";

const CHARGE_PER_REPEL = 0.5;
const GRAVITY_PER_CENTER = 0.0032 / 0.06;
const SPRING_PER_LINKFORCE = 2;
const RADIAL_PER_CIRCLE = 0.1;

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

/**
 * Produce the {@link LayoutOptions} patch for a set of CPU force prefs.
 * Seed, Barnes–Hut theta, tick caps and the repulsion cutoff are left to the
 * kernel defaults; only the force magnitudes and edge length are mapped.
 */
export function mapForcesToOptions(forces: GraphForces): Partial<LayoutOptions> {
  const linkDistance = clamp(forces.linkDistance, 20, 200);
  return {
    charge: clamp(forces.repel * CHARGE_PER_REPEL, 4, 400),
    gravity: clamp(forces.center * GRAVITY_PER_CENTER, 0, 0.05),
    linkDistance,
    springStrength: clamp(forces.linkForce * SPRING_PER_LINKFORCE, 0, 2),
    radial: clamp(forces.circle * RADIAL_PER_CIRCLE, 0, 0.05),
    radialRadius: Math.max(40, linkDistance * 1.4),
  };
}
