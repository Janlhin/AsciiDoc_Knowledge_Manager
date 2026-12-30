/**
 * Shared motion tokens, intensity preference and accessibility guards.
 *
 * Single source of truth for animation duration tiers, easing curves, the
 * platform reduced-motion query and the effective intensity applied to
 * `<html>`. The pure token helpers are mirrored by `src/styles/motion.scss`
 * (with `--ui-motion-*` aliasing those variables in `src/styles/app.scss`),
 * verified by parity tests. All animated properties are compositor-only
 * (`transform` / `opacity`), so changing an effect cannot trigger reflow.
 */
import { Store } from "./store";

export type MotionDuration = "instant" | "fast" | "normal" | "expressive";
export type MotionDurationTier = MotionDuration;
export type MotionEase = "linear" | "standard" | "decelerate" | "spring";
export type MotionEasing =
  | "standard"
  | "ease-out"
  | "ease-out-cubic"
  | "ease-in-out"
  | "spring";
export type MotionIntensity = "off" | "restricted" | "expressive";
export type CapabilityTier = "S" | "A" | "B" | "C";

export interface MotionDurationToken {
  /** duration in milliseconds (0 = no animated transition). */
  ms: number;
  /** CSS `<time>` value for `transition-duration` / `animation-duration`. */
  css: string;
}

export interface MotionEasingToken {
  /** CSS `<easing-function>` value for `transition-timing-function`. */
  css: string;
}

/**
 * Canonical duration ladder.
 *  - instant:    state changes with no animated transition (snaps / reduced-motion).
 *  - fast:      lightweight hover / background / colour feedback (~120ms).
 *  - normal:    short layout convergence, hover-highlight ease (~160ms).
 *  - expressive: camera / fold slide / first-open intro (~240ms, ≤300ms cap).
 */
export const MOTION_DURATIONS: Readonly<Record<MotionDurationTier, MotionDurationToken>> = {
  instant: { ms: 0, css: "0ms" },
  fast: { ms: 120, css: "120ms" },
  normal: { ms: 160, css: "160ms" },
  expressive: { ms: 240, css: "240ms" },
};

/**
 * Canonical easing ladder. `ease-out-cubic` is the graph's `1 - (1-t)³` curve;
 * `spring` is a cubic-bezier approximation of a critically damped spring.
 */
export const MOTION_EASINGS: Readonly<Record<MotionEasing, MotionEasingToken>> = {
  standard: { css: "cubic-bezier(0.25, 0.1, 0.25, 1)" },
  "ease-out": { css: "cubic-bezier(0, 0, 0.2, 1)" },
  "ease-out-cubic": { css: "cubic-bezier(0.33, 0.91, 0.66, 1)" },
  "ease-in-out": { css: "cubic-bezier(0.42, 0, 0.58, 1)" },
  spring: { css: "cubic-bezier(0.34, 1.3, 0.64, 1)" },
};

/** Duration presets in milliseconds (alias of `MOTION_DURATIONS`). */
export const MOTION_DURATION_MS: Readonly<Record<MotionDuration, number>> = {
  instant: MOTION_DURATIONS.instant.ms,
  fast: MOTION_DURATIONS.fast.ms,
  normal: MOTION_DURATIONS.normal.ms,
  expressive: MOTION_DURATIONS.expressive.ms,
};

/** UI easing aliases onto the canonical curves (no second set of values). */
export const MOTION_EASE: Readonly<Record<MotionEase, string>> = {
  linear: "linear",
  standard: MOTION_EASINGS.standard.css,
  decelerate: MOTION_EASINGS["ease-out"].css,
  spring: MOTION_EASINGS.spring.css,
};

/** Spring constants behind `MOTION_EASE.spring` (damping ≈ 2√(stiffness·mass)). */
export const MOTION_PHYSICS = {
  stiffness: 260,
  damping: 32,
  mass: 1,
} as const;

/** Physical / animation constants shared by the graph views (no UI redesign). */
export const MOTION_CONSTANTS = {
  /** Per-frame focus-highlight ease factor (~60fps); reduced-motion snaps. */
  FOCUS_EASE_FACTOR: 0.22,
  /** Focus level within this delta of the target is treated as settled. */
  FOCUS_SETTLE_EPSILON: 0.02,
  /** ms a released node's neighbours keep the sim warm before cooling off. */
  RELEASE_SETTLE_MS: 180,
  /** First-open intro scatter: from = target × this factor toward the origin. */
  INTRO_SCATTER: 0.35,
} as const;

export const MOTION_REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
export const MOTION_INTENSITY_KEY = "geode.motionIntensity";
export const LOW_END_CORE_LIMIT = 4;
export const DEFAULT_MOTION_INTENSITY: MotionIntensity = "expressive";

/** CSS custom property ↔ TS token binding (verified against the stylesheets). */
export const MOTION_CSS_VARS: ReadonlyArray<{
  variable: string;
  value: string;
  kind: "duration" | "easing";
  tier: MotionDurationTier | MotionEasing;
}> = [
  { variable: "--motion-duration-instant", value: MOTION_DURATIONS.instant.css, kind: "duration", tier: "instant" },
  { variable: "--motion-duration-fast", value: MOTION_DURATIONS.fast.css, kind: "duration", tier: "fast" },
  { variable: "--motion-duration-normal", value: MOTION_DURATIONS.normal.css, kind: "duration", tier: "normal" },
  { variable: "--motion-duration-expressive", value: MOTION_DURATIONS.expressive.css, kind: "duration", tier: "expressive" },
  ...(Object.entries(MOTION_EASINGS) as Array<[MotionEasing, MotionEasingToken]>).map(
    ([tier, token]) => ({
      variable: `--motion-${tier.startsWith("ease-") ? tier : `ease-${tier}`}`,
      value: token.css,
      kind: "easing" as const,
      tier,
    }),
  ),
];

/** Build the CSS custom-property map shared by `motion.scss` and tests. */
export function motionCssVariables(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [name, token] of Object.entries(MOTION_DURATIONS)) {
    vars[`--motion-duration-${name}`] = token.css;
  }
  vars["--motion-ease-linear"] = MOTION_EASE.linear;
  for (const name of ["standard", "decelerate", "spring"] as const) {
    vars[`--motion-ease-${name}`] = MOTION_EASE[name];
  }
  return vars;
}

/** CSS `<time>` for a duration tier (e.g. `var(--motion-duration-normal)`). */
export function motionDurationCss(tier: MotionDurationTier): string {
  return MOTION_DURATIONS[tier].css;
}

/** CSS `<easing-function>` for a named curve. */
export function motionEasingCss(name: MotionEasing): string {
  return MOTION_EASINGS[name].css;
}

/** Damping ratio of the spring approximation (≈ 1 means critical damping). */
export function motionDampingRatio(): number {
  return MOTION_PHYSICS.damping / (2 * Math.sqrt(MOTION_PHYSICS.stiffness * MOTION_PHYSICS.mass));
}

export interface MotionEnvironment {
  readonly cores?: number;
  readonly gpuTier?: CapabilityTier;
}

/** True when the device has few logical cores or uses the lowest capability tier. */
export function isLowEndMotionDevice(env: MotionEnvironment): boolean {
  return (env.cores !== undefined && env.cores >= 1 && env.cores <= LOW_END_CORE_LIMIT) ||
    env.gpuTier === "C";
}

export function isMotionIntensity(value: unknown): value is MotionIntensity {
  return value === "off" || value === "restricted" || value === "expressive";
}

/** Apply the automatic low-end downgrade while keeping explicit opt-outs intact. */
export function resolveMotionIntensity(
  requested: MotionIntensity,
  env: MotionEnvironment,
): MotionIntensity {
  if (!isMotionIntensity(requested)) return DEFAULT_MOTION_INTENSITY;
  return requested === "expressive" && isLowEndMotionDevice(env) ? "restricted" : requested;
}

function readString(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function persistString(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable — session-only */
  }
}

export function readMotionIntensity(): MotionIntensity {
  const raw = readString(MOTION_INTENSITY_KEY, DEFAULT_MOTION_INTENSITY);
  return isMotionIntensity(raw) ? raw : DEFAULT_MOTION_INTENSITY;
}

/**
 * Single reader of the platform `prefers-reduced-motion` preference.
 *
 * @param matchMedia optional injectable `window.matchMedia` (tests pass a stub);
 *   defaults to the ambient `window.matchMedia` when a browser global exists.
 *   A non-function / unavailable context returns `false` (motion enabled).
 */
export function prefersReducedMotion(matchMedia?: unknown): boolean {
  const mm =
    matchMedia === undefined
      ? typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia
        : undefined
      : matchMedia;
  if (typeof mm !== "function") return false;
  try {
    const mql = (mm as (query: string) => { matches: boolean })(
      MOTION_REDUCED_QUERY,
    );
    return mql?.matches ?? false;
  } catch {
    return false;
  }
}

/** Alias of `prefersReducedMotion` kept for existing callers. */
export function readPrefersReducedMotion(): boolean {
  return prefersReducedMotion();
}

export function readMotionEnvironment(): MotionEnvironment {
  const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined;
  return { cores: cores && Number.isFinite(cores) ? cores : undefined };
}

let detectedEnvironment: MotionEnvironment = {};

/** Persisted user preference (before automatic downgrade / reduced-motion override). */
export const motionIntensity = new Store<MotionIntensity>(readMotionIntensity());
/** Live OS reduced-motion preference, updated by `watchReducedMotion`. */
export const reducedMotion = new Store<boolean>(readPrefersReducedMotion());

export function motionEnvironment(): MotionEnvironment {
  return detectedEnvironment;
}

/** Effective intensity after low-end downgrade and reduced-motion override. */
export function effectiveMotionIntensity(
  requested: MotionIntensity = motionIntensity.get(),
  env: MotionEnvironment = detectedEnvironment,
  reduced: boolean = reducedMotion.get(),
): MotionIntensity {
  if (reduced) return "off";
  return resolveMotionIntensity(requested, env);
}

/** True when a stored/selected expressive setting is being held back by hardware. */
export function isMotionDowngraded(
  requested: MotionIntensity = motionIntensity.get(),
  env: MotionEnvironment = detectedEnvironment,
): boolean {
  return requested === "expressive" && resolveMotionIntensity(requested, env) === "restricted";
}

/** Single reduced-motion judgement shared by UI, FLIP and graph views. */
export function isMotionReduced(): boolean {
  const html =
    typeof document !== "undefined" ? document.documentElement.dataset : undefined;
  const appOff = html?.motionReduced === "true" || html?.motionIntensity === "off";
  return (
    reducedMotion.get() ||
    prefersReducedMotion() ||
    appOff ||
    effectiveMotionIntensity() === "off"
  );
}

/** Reflect the resolved motion state onto `<html>` for global CSS guards. */
export function applyMotionSettings(): void {
  try {
    const el = document.documentElement;
    const effective = effectiveMotionIntensity();
    el.setAttribute("data-motion-intensity", effective);
    el.setAttribute("data-motion-reduced", String(effective === "off"));
    el.setAttribute("data-motion-downgraded", String(isMotionDowngraded()));
  } catch {
    /* no DOM (non-browser test context) */
  }
}

export function setMotionEnvironment(env: MotionEnvironment): void {
  detectedEnvironment = env;
  applyMotionSettings();
}

export function setMotionIntensity(value: MotionIntensity): void {
  if (!isMotionIntensity(value)) return;
  motionIntensity.set(value);
  persistString(MOTION_INTENSITY_KEY, value);
  applyMotionSettings();
}

let activeReducedMotionStop: (() => void) | null = null;
let reducedMotionWatchers = 0;

/** Subscribe to OS reduced-motion changes once; returns a disposer. */
export function watchReducedMotion(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  let mql: MediaQueryList;
  try {
    mql = window.matchMedia(MOTION_REDUCED_QUERY);
  } catch {
    return () => {};
  }
  if (!activeReducedMotionStop) {
    const onChange = () => {
      reducedMotion.set(prefersReducedMotion());
      applyMotionSettings();
    };
    mql.addEventListener("change", onChange);
    activeReducedMotionStop = () => mql.removeEventListener("change", onChange);
    onChange();
  }
  reducedMotionWatchers += 1;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    reducedMotionWatchers -= 1;
    if (reducedMotionWatchers === 0) {
      activeReducedMotionStop?.();
      activeReducedMotionStop = null;
    }
  };
}

/** Initialise the global guard once the document exists. */
export function initMotionSettings(env: MotionEnvironment = readMotionEnvironment()): () => void {
  setMotionEnvironment(env);
  return watchReducedMotion();
}

/** Clamp to 0..1. */
export function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** ease-out cubic: fast start, soft settle — reads as critical damping. */
export function easeOutCubic(t: number): number {
  const u = clamp01(t);
  return 1 - Math.pow(1 - u, 3);
}
