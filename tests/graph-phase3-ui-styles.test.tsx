// @vitest-environment jsdom
/**
 * #371: phase3 CPU graph UI controls that #365 did not cover —
 * node search dropdown overlay, community/time legend swatches, GPU entry
 * button and filter select fields. jsdom does not lay out, so the real compiled
 * `graph.scss` is injected and the computed constraints are pinned on the
 * elements rendered by `GraphView`.
 */
import { compile } from "sass";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const CSS = compile("src/features/graph/graph.scss").css;
const rule = (selector: string) =>
  CSS.split("}").find((chunk) => chunk.includes(selector)) ?? "";

const A = "notes/alpha.adoc";
const B = "notes/beta.adoc";
const C = "notes/gamma.adoc";
const D = "notes/delta.adoc";
const NOTES = [A, B, C, D] as const;
const DAY = 24 * 60 * 60 * 1000;

const REPORT = {
  entries: [
    { path: A, sourceLine: 1, target: "beta", kind: "wikilink", status: "resolved", reason: "missing", from: 0, to: 3 },
    { path: B, sourceLine: 1, target: "gamma", kind: "wikilink", status: "broken", reason: "missing", from: 0, to: 4 },
  ],
  filesScanned: NOTES.length,
  byStatus: { resolved: 1, broken: 1, unresolved: 0 },
  byFormat: { md: 0, adoc: NOTES.length, txt: 0, rst: 0, djot: 0 },
};

let root: Root;
let host: HTMLDivElement;
let GraphView: typeof import("@features/graph/GraphView").GraphView;

const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  await flush();
  await new Promise((r) => setTimeout(r, 300));
  await flush();
};

function g() {
  return globalThis as Record<string, unknown>;
}
function probe<K extends keyof ProbeMap>(name: K, ...args: ProbeMap[K]) {
  (g()[name] as ((...a: unknown[]) => void) | undefined)?.(...args);
}
interface ProbeMap {
  __geodeGraphCluster: [enabled: boolean];
  __geodeGraphTime: [mode: "off" | "color" | "filter", recentDays?: number];
}

async function setValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function mount() {
  vi.resetModules();
  const { Store } = await import("@core/store");
  const now = Date.now();
  const mtimes: Record<string, number> = {
    [A]: now - 5 * DAY,
    [B]: now - 60 * DAY,
    [C]: now - 40 * DAY,
  };
  const edges = [
    { source: A, target: B },
    { source: B, target: C, kind: "broken" as const },
  ];
  const degree: Record<string, number> = { [A]: 1, [B]: 2, [C]: 1, [D]: 0 };

  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: NOTES.map((id) => ({
          id,
          label: id.split("/").pop()!.replace(/\.adoc$/, ""),
          resolved: true,
          degree: degree[id],
          ...(mtimes[id] === undefined ? {} : { mtime: mtimes[id] }),
        })),
        edges: edges.map((e) => ({ ...e })),
      }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: (link: { target: string }) => {
        const base = (id: string) => id.split("/").pop()!.replace(/\.(adoc|md|txt)$/, "");
        return NOTES.find((id) => id === link.target || id.endsWith("/" + link.target) || base(id) === link.target) ?? null;
      },
    },
    workspace: {
      lastActiveFile: new Store<string | null>(null),
      referenceReport: new Store(REPORT),
      openLocalGraphRequest: new Store(false),
      openFile: vi.fn(),
      requestSearch: vi.fn(),
      getActiveFile: () => null,
      openGpuGraph: vi.fn(),
      requestRevealInExplorer: vi.fn(),
    },
    events: { on: () => () => undefined },
    vault: { getVaultPath: () => "/vault" },
  };

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));

  const react = await import("react");
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.ResizeObserver === "undefined") {
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  GraphView = (await import("@features/graph/GraphView")).GraphView;
  await react.act(async () => {
    root.render(react.createElement(GraphView));
  });
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  const style = document.createElement("style");
  style.dataset.testid = "graph-371-css";
  style.textContent = CSS;
  document.head.append(style);
  await mount();
});

afterEach(async () => {
  const react = await import("react");
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
  document.head.querySelectorAll("[data-testid='graph-371-css']").forEach((el) => el.remove());
});

const px = (value: string) => Number.parseFloat(value);

describe("#371 node search dropdown", () => {
  it("anchors the results as an absolute overlay so the toolbar is not stretched", async () => {
    const react = await import("react");
    const input = host.querySelector('[data-testid="graph-node-search"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    await react.act(async () => {
      await setValue(input, "alpha");
    });
    await settle();

    const toolbar = host.querySelector(".graph-toolbar")!;
    const wrap = host.querySelector('[data-testid="graph-node-search-wrap"]')!;
    const results = host.querySelector('[data-testid="graph-node-search-results"]')!;
    expect(results).not.toBeNull();
    expect(results.querySelectorAll(".graph-node-search-row").length).toBeGreaterThan(0);

    // The overlay is out of flow (absolute) inside the relative wrapper, so
    // the flex toolbar keeps its single row and does not grow with results.
    expect(getComputedStyle(toolbar).display).toBe("flex");
    expect(getComputedStyle(toolbar).flexDirection).toBe("row");
    expect(getComputedStyle(toolbar).alignItems).toBe("center");
    expect(getComputedStyle(wrap).position).toBe("relative");
    const overlay = getComputedStyle(results);
    expect(overlay.position).toBe("absolute");
    expect(overlay.top).toBe("100%");
    expect(Number(overlay.zIndex)).toBeGreaterThan(0);
    expect(getComputedStyle(results).overflowY).toBe("auto");
    expect(px(getComputedStyle(results).maxHeight)).toBeGreaterThan(0);
    expect(getComputedStyle(results).boxShadow).not.toBe("none");
    const resultsRule = rule(".graph-node-search-results");
    expect(resultsRule).toContain("var(--bg-panel)");
    expect(resultsRule).toContain("var(--border)");
    expect(resultsRule).toContain("var(--shadow-modal)");

    const row = getComputedStyle(results.querySelector(".graph-node-search-row")!);
    expect(row.display).toBe("flex");
    expect(row.alignItems).toBe("center");
    const open = getComputedStyle(results.querySelector(".graph-node-search-open")!);
    expect(px(open.width)).toBeGreaterThanOrEqual(16);
    expect(px(open.height)).toBeGreaterThanOrEqual(16);
    expect(open.cursor).toBe("pointer");
  });

  it("styles the no-results empty state", async () => {
    const react = await import("react");
    const input = host.querySelector('[data-testid="graph-node-search"]') as HTMLInputElement;
    await react.act(async () => {
      await setValue(input, "no-such-node");
    });
    await settle();
    const empty = host.querySelector(".graph-node-search-empty")!;
    expect(empty).not.toBeNull();
    expect(px(getComputedStyle(empty).paddingTop)).toBeGreaterThan(0);
    expect(getComputedStyle(empty).color).not.toBe("");
  });
});

describe("#371 community/time legend swatches", () => {
  it("renders non-zero rounded square swatches for cluster and time legends", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphCluster", true);
      probe("__geodeGraphTime", "color", 30);
    });
    await settle();

    const clusters = host.querySelector('[data-testid="graph-legend-clusters"]')!;
    const time = host.querySelector('[data-testid="graph-legend-time"]')!;
    expect(clusters).not.toBeNull();
    expect(time).not.toBeNull();
    // Flex items are blockified by CSS (inline-flex computes to flex inside
    // the flex .graph-legend), so pin the declared inline-flex rule as well.
    expect(rule(".graph-legend-clusters")).toContain("display: inline-flex");
    expect(rule(".graph-legend-time")).toContain("display: inline-flex");
    expect(["inline-flex", "flex"]).toContain(getComputedStyle(clusters).display);
    expect(["inline-flex", "flex"]).toContain(getComputedStyle(time).display);

    expect(rule(".graph-legend-swatch")).toContain("display: inline-block");
    const swatches = host.querySelectorAll(".graph-legend-swatch");
    expect(swatches.length).toBeGreaterThanOrEqual(4);
    for (const swatch of swatches) {
      const style = getComputedStyle(swatch);
      // Flex-item blockification: inline-block computes to block in a flex label.
      expect(["inline-block", "block"]).toContain(style.display);
      expect(px(style.width)).toBeGreaterThanOrEqual(8);
      expect(px(style.width)).toBeLessThanOrEqual(10);
      expect(px(style.height)).toBeGreaterThanOrEqual(8);
      expect(px(style.height)).toBeLessThanOrEqual(10);
      expect(style.borderRadius).not.toBe("0px");
      expect(style.flexShrink).toBe("0");
      // React sets the per-community / per-bucket colour inline.
      expect(swatch.getAttribute("style")).toContain("background");
    }
  });
});

describe("#371 GPU entry button and select fields", () => {
  it("reuses the themed control tokens for the GPU button and filter selects", async () => {
    const react = await import("react");
    const toggle = host.querySelector('[data-testid="graph-settings-toggle"]')!;
    await react.act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();

    const gpu = host.querySelector('[data-testid="graph-open-gpu"]')!;
    expect(gpu).not.toBeNull();
    const gpuStyle = getComputedStyle(gpu);
    expect(px(gpuStyle.paddingTop)).toBeGreaterThan(0);
    expect(px(gpuStyle.fontSize)).toBeGreaterThan(0);
    // jsdom's cssstyle drops CSS custom properties from computed colour values;
    // pin the theme tokens on the compiled rules instead.
    const gpuRule = rule(".graph-gpu-btn");
    expect(gpuRule).toContain("var(--text-muted)");
    expect(gpuRule).toContain("var(--bg-panel)");
    expect(gpuRule).toContain("var(--border)");
    expect(gpuStyle.borderRadius).toBe("6px");
    expect(gpuStyle.cursor).toBe("pointer");
    expect(CSS).toContain(".graph-gpu-btn:hover");

    const field = host.querySelector(".graph-select-field")!;
    expect(field).not.toBeNull();
    expect(rule(".graph-select-field")).toContain("display: inline-flex");
    expect(["inline-flex", "flex"]).toContain(getComputedStyle(field).display);
    const select = field.querySelector("select")!;
    const selectStyle = getComputedStyle(select);
    const selectRule = rule(".graph-select-field select");
    expect(selectRule).toContain("var(--bg-panel)");
    expect(selectRule).toContain("var(--text-normal)");
    expect(selectRule).toContain("var(--border)");
    expect(selectStyle.borderRadius).toBe("6px");
  });
});
