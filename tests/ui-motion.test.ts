// @vitest-environment jsdom
/**
 * Verifies the unified UI motion layer: shared custom properties, full
 * reduced-motion coverage, compositor-only animated properties, and the FLIP
 * position helper used by tab and pane reorders.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "sass";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flipDelta, isUiMotionReduced } from "../src/app/useFlipMotion";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");
const appCss = compile("src/styles/app.scss").css;
const COMPOSITOR_PROPERTIES = new Set(["transform", "opacity"]);

/** Extract every property name appearing in a shorthand `transition` declaration. */
function transitionProperties(css: string): string[] {
  const out: string[] = [];
  for (const match of css.matchAll(/transition:\s*([^;]+);/g)) {
    const decl = match[1] ?? "";
    for (const part of decl.split(",")) {
      const token = part.trim().split(/\s+/)[0];
      if (token) out.push(token);
    }
  }
  return out;
}

function keyframeDeclarations(css: string): string[] {
  const out: string[] = [];
  const re = /@keyframes\s+[\w-]+\s*\{/g;
  for (;;) {
    const match = re.exec(css);
    if (match === null) break;
    let depth = 1;
    let i = re.lastIndex;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
      i++;
    }
    const body = css.slice(re.lastIndex, i - 1);
    for (const decl of body.matchAll(/(?:^|[;{])\s*([a-z-]+)\s*:/g)) {
      out.push(decl[1] ?? "");
    }
  }
  return out;
}

afterEach(() => {
  delete document.documentElement.dataset.motionReduced;
  delete document.documentElement.dataset.motionIntensity;
  vi.unstubAllGlobals();
});

describe("unified UI motion tokens and guards", () => {
  it("defines the shared duration, easing and distance variables on :root", () => {
    for (const token of [
      "--ui-motion-duration-instant",
      "--ui-motion-duration-fast",
      "--ui-motion-duration-normal",
      "--ui-motion-duration-expressive",
      "--ui-motion-duration-loop",
      "--ui-motion-ease-linear",
      "--ui-motion-ease-standard",
      "--ui-motion-ease-decelerate",
      "--ui-motion-ease-spring",
      "--ui-motion-distance-sm",
      "--ui-motion-distance-md",
    ]) {
      expect(appCss).toContain(`${token}:`);
    }
  });

  it("guards every animation and transition under prefers-reduced-motion", () => {
    const reduceBlock = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/.exec(appCss)?.[1];
    expect(reduceBlock).toBeDefined();
    expect(reduceBlock).toContain("animation-duration: 0.01ms !important");
    expect(reduceBlock).toContain("animation-iteration-count: 1 !important");
    expect(reduceBlock).toContain("transition-duration: 0.01ms !important");
    expect(reduceBlock).toContain("scroll-behavior: auto !important");

    // New motion rules only activate when motion is allowed.
    for (const file of [
      "../src/styles/app.scss",
      "../src/features/palette/palette.scss",
      "../src/features/explorer/explorer.scss",
      "../src/features/settings/settings.scss",
    ]) {
      expect(read(file)).toContain("@media (prefers-reduced-motion: no-preference)");
    }
  });

  it("animates only transform and opacity on the compositor", () => {
    const unified = appCss.slice(
      appCss.indexOf("/* ============ unified UI motion"),
      appCss.indexOf("/* Full accessibility guard"),
    );
    expect(unified).not.toBe("");
    for (const prop of transitionProperties(unified)) {
      expect(COMPOSITOR_PROPERTIES.has(prop)).toBe(true);
    }
    for (const prop of keyframeDeclarations(unified)) {
      expect(COMPOSITOR_PROPERTIES.has(prop)).toBe(true);
    }
    for (const match of unified.matchAll(/will-change:\s*([^;]+);/g)) {
      for (const prop of (match[1] ?? "").split(",")) {
        expect(COMPOSITOR_PROPERTIES.has(prop.trim())).toBe(true);
      }
    }

    // Shared shell and the feature stylesheets wired to the tokens obey the same rule.
    for (const css of [
      appCss,
      compile("src/features/palette/palette.scss").css,
      compile("src/features/explorer/explorer.scss").css,
      compile("src/features/settings/settings.scss").css,
    ]) {
      for (const prop of transitionProperties(css)) {
        expect(COMPOSITOR_PROPERTIES.has(prop)).toBe(true);
      }
    }
    expect(appCss).not.toMatch(/transition:\s*width\b/);
  });

  it("marks tab and pane elements for FLIP without touching test ids", () => {
    const app = read("../src/app/App.tsx");
    expect(app).toContain('data-flip-id={`tab:${tab.id}`}');
    expect(app).toContain('data-flip-id={`pane:${child.id}`}');
    expect(app).toContain("useFlipMotion(mainRef)");
    const helper = read("../src/app/useFlipMotion.ts");
    expect(helper).toContain("translate3d");
    expect(helper).not.toMatch(/offset(Width|Height)/);
  });
});

describe("FLIP position helper", () => {
  it("returns the inverse translation only for pure repositioning", () => {
    expect(flipDelta({ x: 100, y: 20, w: 50, h: 30 }, { x: 160, y: 10, w: 50, h: 30 })).toEqual({
      dx: -60,
      dy: 10,
    });
    expect(flipDelta({ x: 100, y: 20, w: 50, h: 30 }, { x: 100, y: 20, w: 80, h: 30 })).toBeNull();
    expect(flipDelta({ x: 100, y: 20, w: 50, h: 30 }, { x: 100.2, y: 20, w: 50, h: 30 })).toBeNull();
  });

  it("honours OS and app-level reduced-motion signals", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce") }));
    expect(isUiMotionReduced()).toBe(true);

    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(isUiMotionReduced()).toBe(false);

    document.documentElement.dataset.motionReduced = "true";
    expect(isUiMotionReduced()).toBe(true);
    delete document.documentElement.dataset.motionReduced;

    document.documentElement.dataset.motionIntensity = "off";
    expect(isUiMotionReduced()).toBe(true);
  });
});
