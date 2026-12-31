// @vitest-environment jsdom
/**
 * #324 P3: CPU graph insights panel + community coloring + time dimension.
 * Drives the real Canvas2D `GraphView` through DOM controls + read-only probes;
 * pure stats/cluster/time rules live in the sibling `*.test.ts` suites.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const A = "notes/alpha.adoc";
const B = "notes/beta.adoc";
const C = "notes/gamma.adoc";
const D = "notes/delta.adoc";
const NOTES = [A, B, C, D] as const;

const DAY = 24 * 60 * 60 * 1000;
// D keeps an unknown mtime on purpose.
const mtimesFor = (now: number): Record<string, number> => ({
  [A]: now - 5 * DAY,
  [B]: now - 60 * DAY,
  [C]: now - 40 * DAY,
});

const EDGES = [
  { source: A, target: B },
  { source: B, target: C, kind: "broken" as const },
];
// Actual undirected degrees over EDGES: A=1, B=2, C=1, D=0 (orphan).
const DEGREE: Record<string, number> = { [A]: 1, [B]: 2, [C]: 1, [D]: 0 };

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
let openFile: ReturnType<typeof vi.fn>;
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
function cpuState(): Record<string, unknown> | null {
  return (g().__geodeGraphCpuState as (() => Record<string, unknown>) | undefined)?.() ?? null;
}
function probe<K extends keyof ProbeMap>(name: K, ...args: ProbeMap[K]) {
  (g()[name] as ((...a: unknown[]) => void) | undefined)?.(...args);
}
interface ProbeMap {
  __geodeGraphCluster: [enabled: boolean];
  __geodeGraphTime: [mode: "off" | "color" | "filter", recentDays?: number];
}

async function mount() {
  vi.resetModules();
  openFile = vi.fn();

  const { Store } = await import("@core/store");
  const report = new Store(REPORT);
  const mtime = mtimesFor(Date.now());

  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: NOTES.map((id) => ({
          id,
          label: id.split("/").pop()!.replace(/\.adoc$/, ""),
          resolved: true,
          degree: DEGREE[id],
          ...(mtime[id] === undefined ? {} : { mtime: mtime[id] }),
        })),
        edges: EDGES.map((e) => ({ ...e })),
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
      referenceReport: report,
      openLocalGraphRequest: new Store(false),
      openFile,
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

  const mod = await import("@features/graph/GraphView");
  GraphView = mod.GraphView;

  await react.act(async () => {
    root.render(react.createElement(GraphView));
  });
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  await mount();
});

afterEach(async () => {
  const react = await import("react");
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("#324 P3: insights panel", () => {
  it("renders the five insight sections and exposes deterministic summaries", () => {
    const panel = host.querySelector('[data-testid="graph-insights"]');
    expect(panel).not.toBeNull();
    const snap = cpuState()!;
    const insights = snap.insights as {
      totalNotes: number;
      topDegree: { id: string; degree: number }[];
      broken: number;
      orphans: number;
    };
    expect(insights.totalNotes).toBe(4);
    expect(insights.broken).toBe(1);
    expect(insights.orphans).toBe(1);
    expect(insights.topDegree[0].id).toBe(B);

    for (const section of ["degree", "broken", "orphans", "folders"]) {
      expect(panel!.querySelector(`[data-testid="graph-insight-${section}-0"]`), section).not.toBeNull();
    }
    // No tag nodes in this fixture → the tags section renders its empty state.
    expect(panel!.querySelector('[data-testid="graph-insight-tags-0"]')).toBeNull();
  });

  it("opens the note from the top-degree row's open button", async () => {
    const react = await import("react");
    const openBtn = host.querySelector('[data-testid="graph-insight-open-degree-0"]');
    expect(openBtn).not.toBeNull();
    await react.act(async () => {
      openBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(openFile).toHaveBeenCalledWith(B);
  });

  it("collapses and expands the body via the header toggle", async () => {
    const react = await import("react");
    const toggle = host.querySelector('[data-testid="graph-insights-toggle"]')!;
    expect(host.querySelector('[data-testid="graph-insights-body"]')).not.toBeNull();
    await react.act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    expect(host.querySelector('[data-testid="graph-insights-body"]')).toBeNull();
    await react.act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    expect(host.querySelector('[data-testid="graph-insights-body"]')).not.toBeNull();
  });
});

describe("#324 P3: community coloring", () => {
  it("detects two connected components and shows the community legend", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphCluster", true);
    });
    await settle();
    const snap = cpuState()!;
    expect(snap.clusters).toBe(2);
    expect(host.querySelector('[data-testid="graph-legend-clusters"]')).not.toBeNull();
  });
});

describe("#324 P3: time dimension", () => {
  it("color mode tallies recent / older / unknown buckets", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphTime", "color", 30);
    });
    await settle();
    const snap = cpuState()!;
    expect(snap.time).toBe("color");
    expect(snap.timeTally).toEqual({ recent: 1, older: 2, unknown: 1 });
    expect(host.querySelector('[data-testid="graph-legend-time"]')).not.toBeNull();
  });

  it("filter mode keeps recent + unknown nodes, drops older ones and their edges", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphTime", "filter", 30);
    });
    await settle();
    const snap = cpuState()!;
    const ids = new Set((snap.nodes as { id: string }[]).map((n) => n.id));
    expect(ids).toEqual(new Set([A, D]));
    expect((snap.links as unknown[])).toHaveLength(0);
  });

  it("unknown-time nodes are never filtered out even with a 1-day window", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphTime", "filter", 1);
    });
    await settle();
    const snap = cpuState()!;
    const ids = new Set((snap.nodes as { id: string }[]).map((n) => n.id));
    expect(ids).toContain(D);
  });
});

describe("#449 folder mode hides CPU-only cluster/time settings", () => {
  const click = async (testId: string) => {
    const react = await import("react");
    await react.act(async () => {
      host.querySelector(`[data-testid="${testId}"]`)!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await settle();
  };
  const storedPrefs = () => JSON.parse(localStorage.getItem("geode.graphPrefs")!) as {
    mode: string;
    clusters: { enabled: boolean };
    time: { mode: string; recentDays: number };
  };

  it("hides cluster/time controls and legends in folder mode, explains why, and ignores writes", async () => {
    await click("graph-settings-toggle");
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphCluster", true);
      probe("__geodeGraphTime", "color", 30);
    });
    await settle();

    expect(host.querySelector('[data-testid="graph-clusters"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="graph-time-mode"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="graph-time-days"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="graph-legend-clusters"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="graph-legend-time"]')).not.toBeNull();
    expect(storedPrefs().clusters.enabled).toBe(true);
    expect(storedPrefs().time.mode).toBe("color");

    await click("graph-mode-folder");
    expect(storedPrefs().mode).toBe("folder");
    expect(host.querySelector('[data-testid="graph-clusters"]')).toBeNull();
    expect(host.querySelector('[data-testid="graph-time-mode"]')).toBeNull();
    expect(host.querySelector('[data-testid="graph-time-days"]')).toBeNull();
    expect(host.querySelector('[data-testid="graph-cpu-only-note"]')?.textContent).toBe(
      "graph.folderCpuOnlyHint",
    );
    expect(host.querySelector('[data-testid="graph-legend-clusters"]')).toBeNull();
    expect(host.querySelector('[data-testid="graph-legend-time"]')).toBeNull();
    expect(cpuState()!.clusters).toBe(0);
    expect(cpuState()!.timeTally).toEqual({ recent: 0, older: 0, unknown: 0 });

    await react.act(async () => {
      probe("__geodeGraphCluster", false);
      probe("__geodeGraphTime", "filter", 7);
    });
    await settle();
    expect(storedPrefs().clusters.enabled).toBe(true);
    expect(storedPrefs().time).toEqual({ mode: "color", recentDays: 30 });
    expect(host.querySelector('[data-testid="graph-legend-clusters"]')).toBeNull();
    expect(host.querySelector('[data-testid="graph-legend-time"]')).toBeNull();

    await click("graph-mode-global");
    expect(host.querySelector('[data-testid="graph-clusters"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="graph-time-mode"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="graph-cpu-only-note"]')).toBeNull();
    expect(host.querySelector('[data-testid="graph-legend-clusters"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="graph-legend-time"]')).not.toBeNull();
  });
});
