/**
 * Static reduced-motion audit (Issue #276).
 *
 * Binds the stylesheet to the shared tokens and pins the accessibility guard:
 *  - every `--motion-*` custom property declared in app.scss matches the TS
 *    token table in `src/core/motion.ts`;
 *  - the global `prefers-reduced-motion: reduce` catch-all collapses transitions
 *    and one-shot animations;
 *  - every infinite / transform animation in the SCSS sources (excluding the
 *    frozen `src/compat/`) has an explicit static-state override in that guard,
 *    so it cannot freeze off-screen or keep pulsing under reduced motion.
 *
 * Pure source scan: no app boot, no DOM, no fixture on disk.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { MOTION_CSS_VARS } from "@core/motion";

const SRC_DIR = join(process.cwd(), "src");
const APP_SCSS = join(SRC_DIR, "styles", "app.scss");

function walkScss(dir: string): string[] {
  let out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walkScss(full));
    else if (/\.scss$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Flat `selector { body }` pairs (one brace level); enough for the animation scan. */
function flatRules(source: string): Array<{ selector: string; body: string }> {
  const rules: Array<{ selector: string; body: string }> = [];
  const re = /([^{}\n][^{}]*)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    rules.push({ selector: m[1].trim(), body: m[2] });
  }
  return rules;
}

/** Extract the inner text of the reduced-motion media query, if present. */
function reducedMotionBlock(source: string): string | null {
  const start = source.indexOf("@media (prefers-reduced-motion: reduce)");
  if (start === -1) return null;
  const brace = source.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(brace + 1, i);
    }
  }
  return null;
}

/** Class tokens (`.foo`) from a selector list. */
function classTokens(selector: string): string[] {
  return [...selector.matchAll(/\.[A-Za-z0-9_-]+/g)].map((t) => t[0]);
}

describe("motion CSS tokens in app.scss", () => {
  const app = readFileSync(APP_SCSS, "utf8");

  it("declares every shared --motion-* variable with the token value", () => {
    for (const v of MOTION_CSS_VARS) {
      const decl = new RegExp(`${v.variable}\\s*:\\s*${v.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*;`);
      expect(app, `${v.variable} declaration`).toMatch(decl);
    }
  });
});

describe("reduced-motion guard", () => {
  const app = readFileSync(APP_SCSS, "utf8");
  const block = reducedMotionBlock(app);

  it("provides a global catch-all that collapses transitions and animations", () => {
    expect(block).not.toBeNull();
    expect(block).toContain("transition-duration");
    expect(block).toContain("animation-duration");
    expect(block).toContain("animation-iteration-count");
  });

  it("covers every infinite animation in the SCSS sources with a static override", () => {
    expect(block).not.toBeNull();
    const infiniteSelectors: string[] = [];
    const scssFiles = walkScss(SRC_DIR).filter(
      (f) => !f.includes(`${sep}compat${sep}`),
    );

    for (const file of scssFiles) {
      const source = readFileSync(file, "utf8");
      for (const rule of flatRules(source)) {
        const anim = rule.body.match(/animation\s*:[^;]+/);
        if (anim && /\binfinite\b/.test(anim[0])) {
          infiniteSelectors.push(rule.selector);
        }
      }
    }

    expect(infiniteSelectors.length).toBeGreaterThan(0);
    const overrideRules = flatRules(block as string).filter((r) =>
      /animation\s*:\s*none/.test(r.body),
    );

    for (const selector of infiniteSelectors) {
      const tokens = classTokens(selector);
      expect(tokens.length, `selector ${selector} has a class token`).toBeGreaterThan(0);
      for (const token of tokens) {
        const covered = overrideRules.some((r) => r.selector.includes(token));
        expect(covered, `${selector} (${token}) has a reduced-motion static override`).toBe(true);
      }
    }
  });
});
