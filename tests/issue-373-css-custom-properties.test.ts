/**
 * Issue #373: undefined CSS custom properties must fail lint, not silently
 * resolve to transparent / default font.
 *
 * - `.tags-result` in tags.scss used `var(--bg-secondary)` with no fallback,
 *   while the palette only defines `--bg-panel-alt` / `--code-bg`.
 * - Legacy names `--bg-secondary`, `--bg-code`, `--font-mono` linger with
 *   fallbacks in a few feature stylesheets.
 * - The stylelint config must enforce custom property existence, with an
 *   explicit allow-list of variables injected at runtime (appearance.ts,
 *   inline React styles) or supplied by optional Obsidian/theme hooks.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import stylelint from "stylelint";

const ROOT = process.cwd();
const SRC = join(ROOT, "src");
const CONFIG_PATH = join(ROOT, ".stylelintrc.json");
const RULE = "adkm/no-undefined-custom-property";

function walkScss(dir: string): string[] {
  let out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walkScss(full));
    else if (entry.name.endsWith(".scss")) out.push(full);
  }
  return out;
}

function declaredVars(source: string): string[] {
  return [...source.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map((m) => m[1]);
}

function referencedVars(source: string): string[] {
  return [...source.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)].map((m) => m[1]);
}

function allowList(): string[] {
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as {
    rules: Record<string, [boolean, { allow: string[] }]>;
  };
  const rule = config.rules[RULE];
  expect(rule, `stylelint rule ${RULE} is configured`).toBeDefined();
  expect(rule[0]).toBe(true);
  return rule[1].allow;
}

describe("issue #373 — CSS custom property existence", () => {
  it("has no undefined custom property references in src SCSS", () => {
    const allowed = new Set(allowList());
    const files = walkScss(SRC);
    const declared = new Set<string>();
    for (const file of files) {
      for (const name of declaredVars(readFileSync(file, "utf8"))) declared.add(name);
    }

    const violations: string[] = [];
    for (const file of files) {
      for (const name of referencedVars(readFileSync(file, "utf8"))) {
        if (!declared.has(name) && !allowed.has(name)) {
          violations.push(`${relative(ROOT, file).split(sep).join("/")}: ${name}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("uses the defined palette variable for .tags-result background", () => {
    const tags = readFileSync(join(SRC, "features", "tags", "tags.scss"), "utf8");
    const banner = tags.match(/\.tags-result\s*\{([^}]*)\}/);
    expect(banner, ".tags-result rule exists").not.toBeNull();
    expect(banner?.[1]).toMatch(/background:\s*var\(--bg-panel-alt\)/);
  });

  it("stylelint fails on undefined --bg-secondary and accepts runtime-injected vars", async () => {
    const bad = await stylelint.lint({
      code: ".tags-result { background: var(--bg-secondary); }",
      codeFilename: join(SRC, "features", "tags", "tags.scss"),
      configFile: CONFIG_PATH,
    });
    expect(bad.errored).toBe(true);
    expect(bad.results[0].warnings.some((w) => w.rule === RULE)).toBe(true);

    const good = await stylelint.lint({
      code: ".x { font-family: var(--font-monospace, monospace); background: var(--bg-panel-alt); }",
      codeFilename: join(SRC, "features", "tags", "tags.scss"),
      configFile: CONFIG_PATH,
    });
    expect(good.errored).toBe(false);
  });
});
