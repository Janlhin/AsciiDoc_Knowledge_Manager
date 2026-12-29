/**
 * Shared motion token tests (Issue #276):
 *  - duration tiers / easing curves map to stable ms + CSS values;
 *  - the TS table and the graph-local constants cannot silently drift apart;
 *  - the shared easing math and reduced-motion reader behave as documented.
 */
import { describe, expect, it } from "vitest";
import {
  MOTION_CONSTANTS,
  MOTION_DURATIONS,
  MOTION_EASINGS,
  MOTION_CSS_VARS,
  clamp01,
  easeOutCubic,
  motionDurationCss,
  motionEasingCss,
  prefersReducedMotion,
  type MotionDurationTier,
  type MotionEasing,
} from "@core/motion";
import { INTERPOLATION_MS, INTRO_MS } from "@features/graph/gpu/motion";

describe("motion duration tiers", () => {
  it("exposes the four tiers with stable ms and CSS time values", () => {
    expect(MOTION_DURATIONS.instant).toEqual({ ms: 0, css: "0ms" });
    expect(MOTION_DURATIONS.fast.ms).toBe(120);
    expect(MOTION_DURATIONS.normal.ms).toBe(160);
    expect(MOTION_DURATIONS.expressive.ms).toBe(240);
    for (const tier of Object.keys(MOTION_DURATIONS) as MotionDurationTier[]) {
      const token = MOTION_DURATIONS[tier];
      expect(token.css).toBe(`${token.ms}ms`);
      expect(motionDurationCss(tier)).toBe(token.css);
    }
  });

  it("keeps the graph convergence / intro windows on the shared tiers", () => {
    expect(INTERPOLATION_MS).toBe(MOTION_DURATIONS.normal.ms);
    expect(INTRO_MS).toBe(MOTION_DURATIONS.expressive.ms);
    expect(MOTION_CONSTANTS.INTRO_SCATTER).toBe(0.35);
    expect(MOTION_CONSTANTS.FOCUS_EASE_FACTOR).toBe(0.22);
    expect(MOTION_CONSTANTS.FOCUS_SETTLE_EPSILON).toBe(0.02);
    expect(MOTION_CONSTANTS.RELEASE_SETTLE_MS).toBe(180);
  });
});

describe("motion easing curves", () => {
  it("exposes a cubic-bezier CSS value for every named curve", () => {
    for (const name of Object.keys(MOTION_EASINGS) as MotionEasing[]) {
      expect(MOTION_EASINGS[name].css).toMatch(/^cubic-bezier\(/);
      expect(motionEasingCss(name)).toBe(MOTION_EASINGS[name].css);
    }
  });

  it("ease-out cubic matches the documented 1 - (1-t)^3 curve", () => {
    expect(easeOutCubic(0)).toBeCloseTo(0, 6);
    expect(easeOutCubic(1)).toBeCloseTo(1, 6);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875, 6);
    expect(clamp01(-0.4)).toBe(0);
    expect(clamp01(1.7)).toBe(1);
  });
});

describe("motion CSS variable binding", () => {
  it("binds every TS token to a --motion-* custom property with a matching value", () => {
    const durations = new Set(
      MOTION_CSS_VARS.filter((v) => v.kind === "duration").map((v) => v.tier),
    );
    const easings = new Set(
      MOTION_CSS_VARS.filter((v) => v.kind === "easing").map((v) => v.tier),
    );
    expect(durations).toEqual(new Set(Object.keys(MOTION_DURATIONS)));
    expect(easings).toEqual(new Set(Object.keys(MOTION_EASINGS)));

    for (const v of MOTION_CSS_VARS) {
      const token =
        v.kind === "duration"
          ? MOTION_DURATIONS[v.tier as MotionDurationTier]
          : MOTION_EASINGS[v.tier as MotionEasing];
      expect(v.value).toBe(token.css);
      expect(v.variable).toMatch(/^--motion-/);
    }
  });
});

describe("reduced-motion reader", () => {
  const matches = (value: boolean) => () => ({ matches: value });

  it("reads the stubbed matchMedia preference", () => {
    expect(prefersReducedMotion(matches(true))).toBe(true);
    expect(prefersReducedMotion(matches(false))).toBe(false);
  });

  it("falls back to false for a non-function or a throwing matchMedia", () => {
    expect(prefersReducedMotion("not-a-function")).toBe(false);
    expect(
      prefersReducedMotion(() => {
        throw new Error("boom");
      }),
    ).toBe(false);
  });

  it("returns false when matchMedia is unavailable", () => {
    expect(prefersReducedMotion(undefined)).toBe(false);
  });
});
