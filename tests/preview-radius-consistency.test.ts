/**
 * Issue #367 regression: preview radius consistency.
 *
 * Compiles the preview SCSS sources with Sass so nested selectors resolve to
 * real CSS rules, then asserts that:
 *  - theme variables define the shared preview radius tokens;
 *  - all block-level preview elements (pre / table / admonition / example /
 *    toc) share the same medium radius token;
 *  - inline code, images and the copy button share the small radius token;
 *  - tables have a genuinely rounded frame (separate border model + corner
 *    cell radii + horizontal scroll), not a collapsed sharp rectangle.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "sass";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const APP_SCSS = resolve(ROOT, "src/styles/app.scss");
const EDITOR_SCSS = resolve(ROOT, "src/features/editor/editor.scss");
const ADOC_SCSS = resolve(ROOT, "src/styles/adoc-preview.scss");

type Rule = { selector: string; decls: Record<string, string> };

function parseCss(source: string): Rule[] {
  const rules: Rule[] = [];
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim().replace(/\s+/g, " ");
    if (!selector || selector.startsWith("@")) continue;
    const decls: Record<string, string> = {};
    for (const decl of match[2].split(";")) {
      const colon = decl.indexOf(":");
      if (colon === -1) continue;
      const prop = decl.slice(0, colon).trim();
      const value = decl.slice(colon + 1).trim().replace(/\s+/g, " ");
      if (prop) decls[prop] = value;
    }
    rules.push({ selector, decls });
  }
  return rules;
}

function compileRules(file: string): Rule[] {
  return parseCss(compile(file, { style: "expanded" }).css);
}

/** Collect values of `prop` from every compiled rule matching any selector in `selectorList`. */
function valuesFor(rules: Rule[], selectorList: string, prop: string): string[] {
  const wanted = new Set(selectorList.split(",").map((s) => s.trim().replace(/\s+/g, " ")));
  const values: string[] = [];
  for (const rule of rules) {
    const selectors = rule.selector.split(",").map((s) => s.trim().replace(/\s+/g, " "));
    if (selectors.some((s) => wanted.has(s)) && rule.decls[prop] !== undefined) {
      values.push(rule.decls[prop]);
    }
  }
  return values;
}

const editorRules = compileRules(EDITOR_SCSS);
const adocRules = compileRules(ADOC_SCSS);

const BLOCK_SELECTORS = [
  ".preview-content pre",
  ".preview-content table",
  ".cm-live-table table",
  ".adoc-preview-view pre",
  ".adoc-preview-view table.tableblock",
  ".adoc-preview-view table",
  ".adoc-preview-view .admonitionblock",
  ".adoc-preview-view .exampleblock",
  ".adoc-preview-view #toc",
  ".adoc-preview-view .toc",
];

const INLINE_SELECTORS = [
  ".cm-md-code",
  ".preview-content code",
  ".code-copy-button",
  ".preview-content img",
  ".adoc-preview-view code",
  ".adoc-preview-view tt",
  ".adoc-preview-view .imageblock img",
  ".adoc-preview-view .imageblock video",
  ".adoc-preview-view .videoblock img",
  ".adoc-preview-view .videoblock video",
];

const ALL_RULES = [...editorRules, ...adocRules];

describe("issue #367 — unified preview radius tokens", () => {
  const appScss = readFileSync(APP_SCSS, "utf8");

  it("declares shared small and medium preview radius tokens in the theme", () => {
    expect(appScss).toMatch(/--preview-radius-sm:\s*4px\s*;/);
    expect(appScss).toMatch(/--preview-radius-md:\s*6px\s*;/);
  });

  it("gives every preview block-level element the same medium radius token", () => {
    for (const selector of BLOCK_SELECTORS) {
      expect(valuesFor(ALL_RULES, selector, "border-radius"), selector).toEqual([
        "var(--preview-radius-md)",
      ]);
    }
    const radii = new Set(
      BLOCK_SELECTORS.flatMap((s) => valuesFor(ALL_RULES, s, "border-radius")),
    );
    expect([...radii]).toEqual(["var(--preview-radius-md)"]);
  });

  it("gives inline code, images and the copy button the same small radius token", () => {
    for (const selector of INLINE_SELECTORS) {
      expect(valuesFor(ALL_RULES, selector, "border-radius"), selector).toEqual([
        "var(--preview-radius-sm)",
      ]);
    }
    const radii = new Set(
      INLINE_SELECTORS.flatMap((s) => valuesFor(ALL_RULES, s, "border-radius")),
    );
    expect([...radii]).toEqual(["var(--preview-radius-sm)"]);
  });

  it("does not leave stray 3/5/8px radii on preview code, button or table rules", () => {
    for (const selector of [...BLOCK_SELECTORS, ...INLINE_SELECTORS]) {
      for (const value of valuesFor(ALL_RULES, selector, "border-radius")) {
        expect(value, selector).toMatch(/^var\(--preview-radius-(sm|md)\)$/);
      }
    }
  });
});

describe("issue #367 — rounded table frame", () => {
  const TABLE_SELECTORS = [
    ".preview-content table",
    ".cm-live-table table",
    ".adoc-preview-view table.tableblock",
    ".adoc-preview-view table",
  ];

  it("uses separate borders, zero spacing and horizontal scrolling on every preview table", () => {
    for (const selector of TABLE_SELECTORS) {
      expect(valuesFor(ALL_RULES, selector, "border-collapse"), selector).toContain("separate");
      expect(valuesFor(ALL_RULES, selector, "border-spacing"), selector).toContain("0");
      expect(valuesFor(ALL_RULES, selector, "display"), selector).toContain("block");
      expect(valuesFor(ALL_RULES, selector, "overflow-x"), selector).toContain("auto");
    }
  });

  it("does not override .adoc-preview-view table.tableblock back to display: table", () => {
    expect(valuesFor(adocRules, ".adoc-preview-view table.tableblock", "display")).not.toContain(
      "table",
    );
  });

  it("rounds the four corner cells of Markdown and AsciiDoc preview tables", () => {
    const corners = ["top-left", "top-right", "bottom-left", "bottom-right"];
    for (const [name, rules] of [
      ["markdown", editorRules],
      ["asciidoc", adocRules],
    ] as const) {
      const cornerRules = rules.filter((r) =>
        corners.some((c) => r.decls[`border-${c}-radius`] === "var(--preview-radius-md)"),
      );
      for (const corner of corners) {
        expect(
          cornerRules.some((r) => r.decls[`border-${corner}-radius`] === "var(--preview-radius-md)"),
          `${name} ${corner}`,
        ).toBe(true);
      }
    }
  });

  it("cells draw one shared edge (right/bottom) with outer top/left supplements", () => {
    const cellSelectors = [
      ".preview-content th",
      ".preview-content td",
      ".cm-live-table th",
      ".cm-live-table td",
      ".adoc-preview-view table.tableblock th",
      ".adoc-preview-view table.tableblock td",
      ".adoc-preview-view table th",
      ".adoc-preview-view table td",
    ];
    for (const selector of cellSelectors) {
      expect(valuesFor(ALL_RULES, selector, "border-right"), selector).toEqual([
        "1px solid var(--border)",
      ]);
      expect(valuesFor(ALL_RULES, selector, "border-bottom"), selector).toEqual([
        "1px solid var(--border)",
      ]);
      // No four-side shorthand: adjacent cells must not stack double borders.
      expect(valuesFor(ALL_RULES, selector, "border"), selector).toEqual([]);
    }
    // Outer frame supplements: first row top edge, first column left edge.
    expect(
      ALL_RULES.some((r) => r.decls["border-top"] === "1px solid var(--border)"),
    ).toBe(true);
    expect(
      ALL_RULES.some((r) => r.decls["border-left"] === "1px solid var(--border)"),
    ).toBe(true);
  });
});
