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
