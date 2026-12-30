// @vitest-environment jsdom
/**
 * #274: graph settings sliders show a live numeric readout and drive a custom
 * track/thumb whose fill ends at the thumb centre (no trailing stub).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "sass";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

let root: Root;
let host: HTMLDivElement;
let react: typeof import("react");

const SLIDERS = [
  { testid: "graph-force-center", initial: "0.06", next: "0.30", fill: "100" },
  { testid: "graph-force-circle", initial: "0.06", next: "0.25", fill: "100" },
  { testid: "graph-force-repel", initial: "200", next: "600", fill: "100" },
  { testid: "graph-force-link", initial: "0.50", next: "1.00", fill: "100" },
  { testid: "graph-link-distance", initial: "70", next: "200", fill: "100" },
  { testid: "graph-node-size", initial: "1.0", next: "3.0", fill: "100" },
  { testid: "graph-link-thickness", initial: "1.0", next: "4.0", fill: "100" },
  { testid: "graph-text-fade", initial: "0.8", next: "2.0", fill: "100" },
] as const;

async function mountGraph() {
  vi.resetModules();
  const { Store } = await import("@core/store");
  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({ nodes: [], edges: [] }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: () => null,
    },
    workspace: {
      lastActiveFile: new Store<string | null>(null),
      referenceReport: new Store({ entries: [], filesScanned: 0, byStatus: {}, byFormat: {} }),
      openLocalGraphRequest: new Store(false),
      openFile: vi.fn(),
      requestSearch: vi.fn(),
      getActiveFile: () => null,
      openGpuGraph: vi.fn(),
      requestRevealInExplorer: vi.fn(),
    },
    events: { on: () => () => undefined },
    vault: {},
  };
  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));

  react = await import("react");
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
  const { GraphView } = await import("@features/graph/GraphView");
  await react.act(async () => {
    root.render(react.createElement(GraphView));
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function setRange(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await react.act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  localStorage.clear();
  await mountGraph();
  await react.act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="graph-settings-toggle"]')!.click();
  });
});

afterEach(async () => {
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
  vi.doUnmock("@app/AppContext");
  vi.doUnmock("@core/i18n");
});

describe("#274 graph slider numeric readouts and custom track", () => {
  it("renders a live value for every settings slider with preserved testid and range", async () => {
    for (const { testid, initial, next, fill } of SLIDERS) {
      const input = host.querySelector<HTMLInputElement>(`[data-testid="${testid}"]`);
      const value = host.querySelector(`[data-testid="${testid}-value"]`);
      expect(input, testid).not.toBeNull();
      expect(value, `${testid}-value`).not.toBeNull();
      expect(value!.textContent).toBe(initial);
      expect(input!.style.getPropertyValue("--slider-fill")).not.toBe("");

      await setRange(input!, next);
      expect(host.querySelector(`[data-testid="${testid}-value"]`)!.textContent).toBe(next);
      expect(host.querySelector<HTMLInputElement>(`[data-testid="${testid}"]`)!.style.getPropertyValue("--slider-fill")).toBe(fill);
    }
  });

  it("uses tabular-nums and a fixed min-width for the CPU readout, matching the GPU panel", () => {
    const styles = read("../src/features/graph/_graph-slider.scss");
    expect(styles).toContain(".graph-slider-value,");
    expect(styles).toContain(".gpu-slider-value {");
    expect(styles).toMatch(/font-variant-numeric: tabular-nums;/);
    expect(styles).toMatch(/min-width: 2\.2em;/);
  });

  it("compiles custom track/thumb fill rules for both CPU and GPU sliders", () => {
    const cpu = compile("src/features/graph/graph.scss").css;
    const gpu = compile("src/features/graph/gpu/gpu-graph.scss").css;
    for (const css of [cpu, gpu]) {
      expect(css).not.toMatch(/input\[type=range\] \{[^}]*accent-color/);
      expect(css).toContain("::-webkit-slider-thumb");
      expect(css).toContain("::-moz-range-thumb");
      expect(css).toContain("var(--slider-fill, 0)");
      expect(css).toContain("var(--border-strong)");
    }
    expect(cpu).toContain("var(--accent)");
    expect(gpu).toContain("var(--interactive-accent)");
  });
});
