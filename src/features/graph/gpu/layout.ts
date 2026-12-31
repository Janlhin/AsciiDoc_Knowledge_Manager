/**
 * GPU graph view — deterministic force-directed layout kernel (pure TS).
 *
 * No DOM / WebGL / React: positions live in preallocated typed arrays and a tick
 * allocates nothing on the heap. Randomness is confined to the seeded xorshift32
 * disk initialisation; every later force step is a fixed index loop, so the same
 * graph + seed reproduces bit-identical positions (proven by `fingerprint()`).
 *
 * Force model per tick (shared verbatim with every pool worker via
 * `./layout/repulsion` so single-thread and multi-worker compute the SAME force):
 *  - repulsion: Barnes–Hut quadtree (`theta`) shared with pool workers via
 *    `./layout/repulsion` — clusters (internal or leaf) outside `i`'s box are
 *    aggregated at their centre of mass when `side² < theta² * d²`, otherwise
 *    opened down to exact pairwise `1/r²` leaf forces (no double count);
 *  - springs along edges, weak pull toward the origin, velocity damping, alpha decay.
 */
import { LAYOUT_DEFAULTS } from "./types";
import type { GpuGraph, LayoutOptions, LayoutState, WorldBounds } from "./types";
import { springPairInto, type ForceDelta } from "./layout/forces";
import { RepulsionKernel } from "./layout/repulsion";
import { ALPHA_MIN, DAMPING_BASE, MAX_STEP_FACTOR, nodeCollisionRadius } from "./layout/physics";
import { CollisionGrid } from "./layout/collision";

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

class LayoutImpl implements LayoutState {
  readonly count: number;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly invMass: Float32Array;
  readonly radius: Float32Array;
  options: LayoutOptions;

  /** edge endpoints, pre-extracted into flat typed arrays. */
  private readonly es: Int32Array;
  private readonly et: Int32Array;
  /** per-node repulsion mass (degree + 1). */
  private readonly mass: Float32Array;
  private readonly forces: RepulsionKernel;
  private readonly collisions: CollisionGrid;
  private readonly springDelta: ForceDelta = { fx: 0, fy: 0 };

  private alphaVal: number;
  private settledFlag: boolean;

  /** wall time of the most recent tick, split by phase; see {@link StageTiming}. */
  readonly lastStageMs: StageTiming = zeroStageTiming();

  /** force accumulators, zeroed at the start of every tick. */
  private readonly ax: Float32Array;
  private readonly ay: Float32Array;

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
      const d = graph.nodes[i].degree;
      this.mass[i] = Number.isFinite(d) && d >= 0 ? d + 1 : 1;
      this.radius[i] = nodeCollisionRadius(Number.isFinite(d) && d >= 0 ? d : 0);
    }
    this.forces = new RepulsionKernel(n, this.options, this.mass);
    this.collisions = new CollisionGrid(n);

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

    this.alphaVal = 1;
    this.settledFlag = false;
  }

  alpha(): number {
    return this.alphaVal;
  }

  settled(): boolean {
    return this.settledFlag;
  }

  setOptions(patch: Partial<LayoutOptions>): void {
    this.options = { ...this.options, ...patch };
    // RepulsionKernel reads charge/theta/cutoff at compute time; mirror the patch
    // onto its own options object so the live change takes effect next tick.
    this.forces.opts.charge = this.options.charge;
    this.forces.opts.theta = this.options.theta;
    this.forces.opts.repelCutoff = this.options.repelCutoff;
  }

  reheat(alpha?: number): void {
    this.alphaVal = alpha ?? 1;
    this.settledFlag = this.alphaVal <= ALPHA_MIN;
  }

  /** Narrowed local tick used by the main-thread fallback's wake path. */
  stepLocal(active: Int32Array): void {
    this.step(active);
  }

  /** Restore alpha exactly after a bounded local wake window (#376). */
  setAlpha(alpha: number): void {
    this.alphaVal = alpha;
    this.settledFlag = alpha <= ALPHA_MIN;
  }

  stepUntil(ticks: number): void {
    const limit = Math.min(ticks, this.options.maxTicks);
    for (let k = 0; k < limit; k++) {
      if (this.settledFlag) return;
      this.step();
    }
  }

  bounds(): WorldBounds {
    // Live post-integration bounds (not pre-integration cache): callers that fit
    // right after step()/settle must fit what is drawn on screen right now.
    const n = this.count;
    if (n === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const xi = this.x[i], yi = this.y[i];
      if (xi < minX) minX = xi;
      if (xi > maxX) maxX = xi;
      if (yi < minY) minY = yi;
      if (yi > maxY) maxY = yi;
    }
    return { minX, minY, maxX, maxY };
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
    const t0 = nowMs();
    this.forces.build(this.x, this.y);
    this.collisions.build(this.x, this.y);
    const tGrid = nowMs();

    for (let i = 0; i < n; i++) {
      this.forces.computeRepulsion(i, this.x, this.y, this.ax, this.ay, i);
      this.collisions.compute(i, this.x, this.y, this.radius, this.ax, this.ay, i);
    }
    const tRep = nowMs();

    // edge springs: exact same springPairInto formula as the pool workers,
    // including the capped soft over-length constraint (issue #369).
    for (let e = 0; e < this.es.length; e++) {
      const s = this.es[e];
      const t = this.et[e];
      if (s === t) continue; // self-loop cannot pull its own endpoint anywhere
      springPairInto(
        this.springDelta,
        o.linkDistance,
        this.x[s],
        this.y[s],
        this.x[t],
        this.y[t],
        o.springStrength ?? 1,
      );
      const fx = this.springDelta.fx;
      const fy = this.springDelta.fy;
      this.ax[s] += fx;
      this.ay[s] += fy;
      this.ax[t] -= fx;
      this.ay[t] -= fy;
    }
    const tSprings = nowMs();

    // gravity toward the origin, then semi-implicit integration with adaptive damping
    const g = o.gravity;
    const radial = o.radial ?? 0;
    const radialRadius = o.radialRadius ?? o.linkDistance * 1.4;
    const damp = DAMPING_BASE;
    const alpha = this.alphaVal;
    const maxStep = o.linkDistance * MAX_STEP_FACTOR;
    const integrateNode = (i: number): void => {
      let fx = this.ax[i];
      let fy = this.ay[i];
      if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
        fx = 0;
        fy = 0;
      }
      fx -= g * this.x[i];
      fy -= g * this.y[i];
      if (radial > 0) {
        // weak radial spring: pull nodes toward `radialRadius`, outward if inside
        const rx = this.x[i];
        const ry = this.y[i];
        const rd = Math.sqrt(rx * rx + ry * ry);
        if (rd > 1e-3) {
          const rf = radial * (rd - radialRadius);
          fx -= (rx / rd) * rf;
          fy -= (ry / rd) * rf;
        }
      }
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
    timing.buildQuadtreeMs = 0;
    timing.repulsionMs = tRep - tGrid;
    timing.springsMs = tSprings - tRep;
    timing.integrateMs = tIntegrate - tSprings;
    timing.totalMs = tIntegrate - tTotal;
  }
}

export function createLayout(graph: GpuGraph, opts?: Partial<LayoutOptions>): LayoutState {
  return new LayoutImpl(graph, opts);
}
