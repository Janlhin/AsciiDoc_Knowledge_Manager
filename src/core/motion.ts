/**
 * Shared motion tokens, intensity preference and accessibility guards.
 *
 * All animated properties are compositor-only (`transform` / `opacity`), so
 * changing an effect cannot trigger layout reflow. The pure token helpers are
 * the source of truth for the CSS custom properties declared in
 * `src/styles/motion.scss` (verified by a parity test).
 */
import { Store } from "./store";

export type MotionDuration = "instant" | "fast" | "normal" | "expressive";
export type MotionEase = "linear" | "standard" | "decelerate" | "spring";
export type MotionIntensity = "off" | "restricted" | "expressive";
export type CapabilityTier = "S" | "A" | "B" | "C";

/** Duration presets in milliseconds. */
export const MOTION_DURATION_MS: Readonly<Record<MotionDuration, number>> = {
  instant: 0,
  fast: 120,
  normal: 220,
  expressive: 360,
};

/** Easing curves; `spring` approximates a critically damped spring response. */
export const MOTION_EASE: Readonly<Record<MotionEase, string>> = {
  linear: "linear",
  standard: "cubic-bezier(0.2, 0, 0, 1)",
  decelerate: "cubic-bezier(0.16, 1, 0.3, 1)",
  spring: "cubic-bezier(0.22, 1, 0.36, 1)",
};

/** Spring constants behind `MOTION_EASE.spring` (damping ≈ 2√(stiffness·mass)). */
export const MOTION_PHYSICS = {
  stiffness: 260,
  damping: 32,
  mass: 1,
} as const;

export const MOTION_REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
export const MOTION_INTENSITY_KEY = "geode.motionIntensity";
export const LOW_END_CORE_LIMIT = 4;
export const DEFAULT_MOTION_INTENSITY: MotionIntensity = "expressive";

/** Build the CSS custom-property map shared by stylesheets and tests. */
export function motionCssVariables(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [name, ms] of Object.entries(MOTION_DURATION_MS)) {
    vars[`--motion-duration-${name}`] = `${ms}ms`;
  }
  for (const [name, curve] of Object.entries(MOTION_EASE)) {
    vars[`--motion-ease-${name}`] = curve;
  }
  return vars;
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

/** Read the platform reduced-motion preference (stubbable in tests). */
export function readPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(MOTION_REDUCED_QUERY).matches;
  } catch {
    return false;
  }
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

/** Subscribe to OS reduced-motion changes; returns a disposer. */
export function watchReducedMotion(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  let mql: MediaQueryList;
  try {
    mql = window.matchMedia(MOTION_REDUCED_QUERY);
  } catch {
    return () => {};
  }
  const onChange = () => {
    reducedMotion.set(mql.matches);
    applyMotionSettings();
  };
  onChange();
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}

/** Initialise the global guard once the document exists. */
export function initMotionSettings(env: MotionEnvironment = readMotionEnvironment()): () => void {
  setMotionEnvironment(env);
  return watchReducedMotion();
}
/**
 * Shared motion tokens (Issue #276) — the single source of truth for animation
 * duration tiers, easing curves and the small physical constants the graph
 * views and existing UI share. Pure: no DOM, React, WebGL or feature imports, so
 * the layer boundary stays intact and the tables are unit-testable in isolation.
 *
 * The CSS mirror lives in `src/styles/app.scss` (`--motion-*` custom properties).
 * `MOTION_CSS_VARS` below binds the two so a drift between the TS table and the
 * stylesheet fails a test instead of shipping silently. No heavy dependency is
 * introduced; the "spring" is a cubic-bezier approximation, not a physics solver.
 */

/** Named duration tiers (ms). */
export type MotionDurationTier = "instant" | "fast" | "normal" | "expressive";

/** Named easing curves (CSS cubic-bezier). */
export type MotionEasing =
  | "standard"
  | "ease-out"
  | "ease-out-cubic"
  | "ease-in-out"
  | "spring";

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
 * Duration ladder.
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
 * Easing ladder. `ease-out-cubic` is the graph's `1 - (1-t)³` curve; `spring` is
 * a lightly overshooting cubic-bezier approximation of a critically damped
 * spring, reserved for attention feedback that should read as physical.
 */
export const MOTION_EASINGS: Readonly<Record<MotionEasing, MotionEasingToken>> = {
  standard: { css: "cubic-bezier(0.25, 0.1, 0.25, 1)" },
  "ease-out": { css: "cubic-bezier(0, 0, 0.2, 1)" },
  "ease-out-cubic": { css: "cubic-bezier(0.33, 0.91, 0.66, 1)" },
  "ease-in-out": { css: "cubic-bezier(0.42, 0, 0.58, 1)" },
  spring: { css: "cubic-bezier(0.34, 1.3, 0.64, 1)" },
};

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

/**
 * CSS custom property ↔ TS token binding (verified against `app.scss` in tests).
 * `value` must equal the `--motion-*` declaration in the stylesheet.
 */
export const MOTION_CSS_VARS: ReadonlyArray<{
  variable: string;
  value: string;
  kind: "duration" | "easing";
  tier: MotionDurationTier | MotionEasing;
}> = [
  { variable: "--motion-duration-instant", value: "0ms", kind: "duration", tier: "instant" },
  { variable: "--motion-duration-fast", value: "120ms", kind: "duration", tier: "fast" },
  { variable: "--motion-duration-normal", value: "160ms", kind: "duration", tier: "normal" },
  {
    variable: "--motion-duration-expressive",
    value: "240ms",
    kind: "duration",
    tier: "expressive",
  },
  {
    variable: "--motion-ease-standard",
    value: "cubic-bezier(0.25, 0.1, 0.25, 1)",
    kind: "easing",
    tier: "standard",
  },
  {
    variable: "--motion-ease-out",
    value: "cubic-bezier(0, 0, 0.2, 1)",
    kind: "easing",
    tier: "ease-out",
  },
  {
    variable: "--motion-ease-out-cubic",
    value: "cubic-bezier(0.33, 0.91, 0.66, 1)",
    kind: "easing",
    tier: "ease-out-cubic",
  },
  {
    variable: "--motion-ease-in-out",
    value: "cubic-bezier(0.42, 0, 0.58, 1)",
    kind: "easing",
    tier: "ease-in-out",
  },
  {
    variable: "--motion-ease-spring",
    value: "cubic-bezier(0.34, 1.3, 0.64, 1)",
    kind: "easing",
    tier: "spring",
  },
];

/** CSS `<time>` for a duration tier (e.g. `var(--motion-duration-normal)`). */
export function motionDurationCss(tier: MotionDurationTier): string {
  return MOTION_DURATIONS[tier].css;
}

/** CSS `<easing-function>` for a named curve. */
export function motionEasingCss(name: MotionEasing): string {
  return MOTION_EASINGS[name].css;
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

/**
 * Read the platform `prefers-reduced-motion: reduce` preference.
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
      "(prefers-reduced-motion: reduce)",
    );
    return mql?.matches ?? false;
  } catch {
    return false;
  }
}
