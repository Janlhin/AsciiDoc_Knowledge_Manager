/**
 * #365: static regression guard for the graph floating overlay styles.
 *
 * The #356–#363 pure-merge integration overwrote `src/features/graph/graph.scss`,
 * dropping 27 P1/P3 class selectors while `npm run verify` stayed green. Pin both
 * the full class coverage of `GraphView.tsx` and the layout contracts of the
 * path picker / insights panels so an unstyled overlay can never regress again.
 *
 * Pure source scan: no app boot, no DOM, no fixture on disk.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_DIR = join(process.cwd(), "src");
const GRAPH_VIEW = join(SRC_DIR, "features", "graph", "GraphView.tsx");
const GRAPH_SCSS = join(SRC_DIR, "features", "graph", "graph.scss");

/** The 27 static classes dropped in #365 (P1 node search / path picker, P3 insights / legend),
 *  plus the two dynamic `graph-path-hop-${st}` status modifiers. */
const OVERLAY_CLASSES = [
  "graph-insight-locate",
  "graph-insight-meta",
  "graph-insight-open",
  "graph-insight-row",
  "graph-insights",
  "graph-insights-body",
  "graph-insights-empty",
  "graph-insights-header",
  "graph-insights-section",
  "graph-insights-section-title",
  "graph-insights-summary",
  "graph-legend-clusters",
  "graph-legend-swatch",
  "graph-legend-time",
  "graph-node-search",
  "graph-node-search-empty",
  "graph-node-search-open",
  "graph-node-search-results",
  "graph-node-search-row",
  "graph-path-arrow",
  "graph-path-field",
  "graph-path-hop-broken",
  "graph-path-hop-status",
  "graph-path-hop-unresolved",
  "graph-path-hops",
  "graph-path-panel",
  "graph-path-row",
  "graph-path-status",
  "graph-select-field",
] as const;

/** Pre-existing unrelated class outside #365 scope (GPU view entry button). */
const OUT_OF_SCOPE_CLASSES = new Set(["graph-gpu-btn"]);

function walkScss(dir: string): string[] {
  let out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walkScss(full));
    else if (full.endsWith(".scss")) out.push(full);
  }
  return out;
}

/** Class tokens appearing inside SCSS selector lists (comments stripped). */
function scssClassTokens(source: string): Set<string> {
  const stripped = source
    .replace(/\r\n/g, "\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const tokens = new Set<string>();
  for (const m of stripped.matchAll(/([^{}]+)\{/g)) {
    for (const c of m[1].matchAll(/\.([A-Za-z0-9_-]+)/g)) tokens.add(c[1]);
  }
  return tokens;
}

/** Static `graph-*` class tokens used in `className` attributes of GraphView.tsx. */
function usedGraphClasses(source: string): Set<string> {
  const tokens = new Set<string>();
  for (const m of source.matchAll(
    /className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\}|\{([^}]*)\})/g,
  )) {
    const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
    // Template/expression interpolations are runtime values, not static class names.
    const staticPart = raw.replace(/\$\{[^}]*\}/g, " ");
    for (const c of staticPart.matchAll(/\bgraph-[a-z0-9-]+/gi)) {
      if (!c[0].endsWith("-") && !OUT_OF_SCOPE_CLASSES.has(c[0])) tokens.add(c[0]);
    }
  }
  return tokens;
}

/** Flat `selector { body }` pairs from graph.scss (single brace level). */
function flatRules(source: string): Array<{ selector: string; body: string }> {
  const rules: Array<{ selector: string; body: string }> = [];
  const re = /([^{}\n\r]+)\{([^{}]*)\}/g;
  for (const m of source.replace(/\r\n/g, "\n").matchAll(re)) {
    rules.push({ selector: m[1].trim(), body: m[2] });
  }
  return rules;
}

function ruleBody(source: string, selector: string): string {
  const found = flatRules(source).filter((r) => r.selector === selector);
  expect(found.length, `at least one ${selector} rule`).toBeGreaterThan(0);
  return found[0].body;
}

describe("#365 graph overlay stylesheet coverage", () => {
  const graphView = readFileSync(GRAPH_VIEW, "utf8");
  const allScss = walkScss(SRC_DIR)
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  const defined = scssClassTokens(allScss);

  it("defines a SCSS selector for every static graph-* class in GraphView.tsx", () => {
    const used = usedGraphClasses(graphView);
    expect(used.size).toBeGreaterThan(0);
    const missing = [...used].filter((c) => !defined.has(c)).sort();
    expect(missing, "GraphView.tsx classes without matching SCSS selectors").toEqual([]);
  });

  it("keeps all #324 P1/P3 overlay classes styled", () => {
    const missing = OVERLAY_CLASSES.filter((c) => !defined.has(c));
    expect(missing, "missing #365 overlay classes").toEqual([]);
  });

  it("pins the path picker and insights panel layout contracts", () => {
    const scss = readFileSync(GRAPH_SCSS, "utf8");
    const panel = ruleBody(scss, ".graph-path-panel");
    expect(panel).toContain("position: absolute");
    expect(panel).toContain("top: 42px");
    expect(panel).toContain("left: 12px");
    expect(panel).toContain("width: 264px");
    expect(panel).toContain("background: var(--bg-panel)");

    const select = ruleBody(scss, ".graph-path-field select");
    expect(select).toContain("max-width: 120px");
    expect(select).toContain("background: var(--bg-input)");

    const insights = ruleBody(scss, ".graph-insights");
    expect(insights).toContain("position: absolute");
    expect(insights).toContain("left: 12px");
    expect(insights).toContain("bottom: 12px");
    expect(insights).toContain("width: 264px");
    expect(insights).toContain("max-height: 46%");
    expect(insights).toContain("background: var(--bg-panel)");
    expect(ruleBody(scss, ".graph-insights-body")).toContain("overflow-y: auto");
  });
});
