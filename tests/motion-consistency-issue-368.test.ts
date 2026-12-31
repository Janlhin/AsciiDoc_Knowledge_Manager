/**
 * Issue #368: motion consistency regression audit.
 *
 * Pins the single source of truth for motion tokens, the single global
 * reduced-motion guard, restrained-tier semantics (short durations, no
 * kill-all animation suppression), unified reduced-motion judgement and
 * the startup environment probe.
 *
 * Pure source/token scan: no app boot, no DOM, no fixture on disk.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MOTION_CSS_VARS,
  MOTION_DURATION_MS,
  MOTION_DURATIONS,
  MOTION_EASE,
  MOTION_EASINGS,
  motionCssVariables,
} from "@core/motion";

const SRC_DIR = join(process.cwd(), "src");
const read = (rel: string): string => readFileSync(join(SRC_DIR, rel), "utf8");
const APP_SCSS = read("styles/app.scss");
const MOTION_SCSS = read("styles/motion.scss");
const MAIN_TSX = read("main.tsx");

type DurationTier = keyof typeof MOTION_DURATIONS;
type EasingName = keyof typeof MOTION_EASINGS;

function walkScss(dir: string): string[] {
  let out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walkScss(full));
    else if (/\.scss$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Strip SCSS comments so selectors and declarations are not polluted. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Inner text of the first balanced `{ ... }` block introduced by `header`. */
function blockBody(source: string, header: string): string | null {
  const text = stripComments(source);
  const at = text.indexOf(header);
  if (at === -1) return null;
  const brace = text.indexOf("{", at + header.length - 1);
  if (brace === -1) return null;
  let depth = 0;
  for (let i = brace; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(brace + 1, i);
    }
  }
  return null;
}

/** Every balanced `{ ... }` block whose selector contains `fragment`. */
function rulesWithSelector(source: string, fragment: string): Array<{ selector: string; body: string }> {
  const out: Array<{ selector: string; body: string }> = [];
  const text = stripComments(source);
  const re = /([^{}\r\n][^{}]*)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const selector = (m[1] ?? "").trim();
    if (selector.includes(fragment)) out.push({ selector, body: m[2] ?? "" });
  }
  return out;
}

function declarations(block: string | null): Map<string, string> {
  const result = new Map<string, string>();
  for (const m of (block ?? "").matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) {
    if (m[1] && m[2]) result.set(m[1], m[2].trim());
  }
  return result;
}

describe("single motion token source (#368)", () => {
  it("derives the legacy TS aliases from the single duration/easing tables", () => {
    for (const tier of Object.keys(MOTION_DURATIONS) as DurationTier[]) {
      expect(MOTION_DURATION_MS[tier], tier).toBe(MOTION_DURATIONS[tier].ms);
    }
    expect(MOTION_EASE.standard).toBe(MOTION_EASINGS.standard.css);
    expect(MOTION_EASE.spring).toBe(MOTION_EASINGS.spring.css);
    expect(MOTION_EASE.decelerate).toBe(MOTION_EASINGS["ease-out"].css);
  });

  it("matches motion.scss :root with motionCssVariables()", () => {
    const root = declarations(blockBody(MOTION_SCSS, ":root"));
    const vars = motionCssVariables();
    expect([...root.keys()].sort()).toEqual(Object.keys(vars).sort());
    for (const [name, value] of Object.entries(vars)) {
      expect(root.get(name), name).toBe(value);
    }
    expect(root.get("--motion-duration-normal")).toBe(MOTION_DURATIONS.normal.css);
    expect(root.get("--motion-duration-expressive")).toBe(MOTION_DURATIONS.expressive.css);
    expect(root.get("--motion-ease-standard")).toBe(MOTION_EASINGS.standard.css);
  });

  it("aliases every UI duration/easing token to --motion-* with no conflicting literals", () => {
    const root = declarations(blockBody(APP_SCSS, ":root"));
    for (const name of root.keys()) {
      if (!name.startsWith("--ui-motion-")) continue;
      if (name.includes("distance") || name === "--ui-motion-duration-loop") continue;
      expect(root.get(name), name).toMatch(/^var\(--motion-[a-z-]+\)$/);
    }
    expect(root.get("--ui-motion-duration-normal")).toBe("var(--motion-duration-normal)");
    expect(root.get("--ui-motion-ease-decelerate")).toBe("var(--motion-ease-decelerate)");
  });

  it("keeps app.scss --motion-* declarations identical to motion.scss and MOTION_CSS_VARS", () => {
    const appRoot = declarations(blockBody(APP_SCSS, ":root"));
    const motionRoot = declarations(blockBody(MOTION_SCSS, ":root"));
    for (const token of MOTION_CSS_VARS) {
      expect(appRoot.get(token.variable), token.variable).toBe(token.value);
    }
    for (const [name, value] of motionRoot) {
      expect(appRoot.get(name), name).toBe(value);
    }
    for (const tier of Object.keys(MOTION_DURATIONS) as DurationTier[]) {
      expect(MOTION_CSS_VARS.find((v) => v.variable === `--motion-duration-${tier}`)?.value).toBe(
        MOTION_DURATIONS[tier].css,
      );
    }
    for (const name of Object.keys(MOTION_EASINGS) as EasingName[]) {
      const variable = name.startsWith("ease-") ? `--motion-${name}` : `--motion-ease-${name}`;
      expect(MOTION_CSS_VARS.find((v) => v.variable === variable)?.value).toBe(
        MOTION_EASINGS[name].css,
      );
    }
  });
});

describe("restricted tier semantics (#368)", () => {
  it("shortens durations without an animation: none kill-all", () => {
    const restricted = blockBody(MOTION_SCSS, 'html[data-motion-intensity="restricted"]');
    expect(restricted).toContain("--motion-duration-fast: 80ms;");
    expect(restricted).toContain("--motion-duration-normal: 120ms;");
    expect(restricted).toContain("--motion-duration-expressive: 160ms;");
    for (const source of [APP_SCSS, MOTION_SCSS]) {
      for (const rule of rulesWithSelector(source, 'data-motion-intensity="restricted"')) {
        expect(rule.body, rule.selector).not.toContain("animation: none !important");
      }
    }
  });

  it("only stops decorative infinite keyframes in restricted mode", () => {
    const restrictedRules = rulesWithSelector(MOTION_SCSS, 'data-motion-intensity="restricted"');
    const decorative = restrictedRules.filter((r) => /animation-iteration-count/.test(r.body));
    expect(decorative.length).toBeGreaterThan(0);
    expect(decorative.map((r) => r.selector).join(" ")).toContain("editor-skeleton-line");
    expect(decorative.map((r) => r.selector).join(" ")).toContain("is-capturing");
    expect(decorative.map((r) => r.selector).join(" ")).toContain("is-indeterminate");
  });
});

describe("single reduced-motion guard and judgement (#368)", () => {
  it("has exactly one global catch-all guard and one data-motion kill-all guard", () => {
    const files = walkScss(SRC_DIR).filter((f) => !f.includes(`${sep}compat${sep}`));
    const osGlobal: string[] = [];
    const dataGlobal: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const osBlock = blockBody(source, "@media (prefers-reduced-motion: reduce)");
      if (osBlock && /\*,\s*\*::before,\s*\*::after/.test(osBlock)) osGlobal.push(file);
      for (const rule of rulesWithSelector(source, "[data-motion-reduced=\"true\"] *")) {
        if (/animation:\s*none\s*!important|animation-duration:\s*0\.01ms\s*!important/.test(rule.body)) {
          dataGlobal.push(file);
        }
      }
    }
    expect(osGlobal).toEqual([join(SRC_DIR, "styles", "app.scss")]);
    expect(dataGlobal).toEqual([join(SRC_DIR, "styles", "app.scss")]);
  });

  it("reads prefers-reduced-motion only through core/motion.ts", () => {
    const core = read("core/motion.ts");
    expect(core.match(/\(prefers-reduced-motion: reduce\)/g)?.length).toBe(1);
    for (const file of ["app/useFlipMotion.ts", "core/usePrefersReducedMotion.ts"]) {
      expect(read(file)).not.toContain("prefers-reduced-motion: reduce");
      expect(read(file)).not.toContain("matchMedia");
    }
    expect(read("features/graph/gpu/GpuGraphView.tsx")).not.toContain("reducedMotion || systemReduced");
  });

  it("does not probe an empty graph to decide global motion intensity at startup", () => {
    expect(MAIN_TSX).toContain("initMotionSettings(");
    const call = /initMotionSettings\(([\s\S]{0,220}?)\);/.exec(MAIN_TSX)?.[1] ?? "";
    expect(call).not.toContain("nodes:");
    expect(call).not.toContain("gpuTier");
  });
});
