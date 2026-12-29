// @vitest-environment jsdom
/**
 * #324 P2: view-management wiring — colour-group preset rules (add / toggle /
 * reorder / remove / reset), saved view snapshots (save / rename / delete,
 * persisted to localStorage) and the visible-subgraph export probes (JSON / SVG /
 * PNG contract). Drives the real Canvas2D `GraphView` through probes + DOM; the
 * pure rule / snapshot / export logic lives in the corresponding unit tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const A = "notes/alpha.adoc";
const B = "notes/beta.adoc";
const C = "notes/gamma.adoc";
const NOTES = [A, B, C] as const;

const EDGES = [
  { source: A, target: B },
  { source: B, target: C, kind: "broken" as const },
];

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
function probe<K extends keyof ProbeMap>(name: K, ...args: ProbeMap[K]) {
  (g()[name] as ((...a: unknown[]) => void) | undefined)?.(...args);
}
function rules(): Array<Record<string, unknown>> {
  return (g().__geodeGraphRules as (() => Array<Record<string, unknown>>) | undefined)?.() ?? [];
}
function snapshots(): Array<Record<string, unknown>> {
  return (g().__geodeGraphSnapshots as (() => Array<Record<string, unknown>>) | undefined)?.() ?? [];
}
function exportGraph(format: "svg" | "png" | "json"): Record<string, unknown> {
  return (g().__geodeGraphExport as ((f: typeof format) => Record<string, unknown>) | undefined)?.(format) ?? {};
}

interface ProbeMap {
  __geodeGraphAddRule: [kind: string];
  __geodeGraphToggleRule: [id: string, enabled: boolean];
  __geodeGraphMoveRule: [id: string, dir: -1 | 1];
  __geodeGraphRemoveRule: [id: string];
  __geodeGraphResetRules: [];
  __geodeGraphSaveSnapshot: [name: string];
  __geodeGraphRestoreSnapshot: [id: string];
  __geodeGraphDeleteSnapshot: [id: string];
  __geodeGraphExport: [format: "svg" | "png" | "json"];
}

async function mount() {
  vi.resetModules();
  openFile = vi.fn();

  const { Store } = await import("@core/store");
  const report = new Store(REPORT);

  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: NOTES.map((id) => ({
          id,
          label: id.split("/").pop()!.replace(/\.adoc$/, ""),
          resolved: true,
          degree: 1,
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

async function openSettings() {
  const react = await import("react");
  await react.act(async () => {
    host
      .querySelector('[data-testid="graph-settings-toggle"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  await mount();
  await openSettings();
});

afterEach(async () => {
  const react = await import("react");
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("#324 P2: colour-group rules", () => {
  it("adds a preset rule, toggles it, reorders and removes it", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphAddRule", "text");
    });
    await settle();
    expect(rules()).toHaveLength(1);
    expect(host.querySelector('[data-testid="graph-rule-0"]')).not.toBeNull();

    const first = rules()[0];
    await react.act(async () => {
      probe("__geodeGraphToggleRule", first.id as string, false);
    });
    await settle();
    expect(rules()[0].enabled).toBe(false);

    await react.act(async () => {
      probe("__geodeGraphAddRule", "path");
    });
    await settle();
    expect(rules()).toHaveLength(2);
    const second = rules()[1];
    await react.act(async () => {
      probe("__geodeGraphMoveRule", second.id as string, -1);
    });
    await settle();
    expect(rules()[0].id).toBe(second.id);

    await react.act(async () => {
      probe("__geodeGraphRemoveRule", first.id as string);
    });
    await settle();
    expect(rules()).toHaveLength(1);

    await react.act(async () => {
      probe("__geodeGraphResetRules");
    });
    await settle();
    expect(rules()).toHaveLength(0);
  });
});

describe("#324 P2: view snapshots", () => {
  it("saves a snapshot, persists it, restores and deletes it", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphSaveSnapshot", "  Work view ");
    });
    await settle();
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0].name).toBe("Work view");
    expect(host.querySelector('[data-testid="graph-snapshot-0"]')).not.toBeNull();

    const persisted = JSON.parse(localStorage.getItem("geode.graphSnapshots") ?? "[]");
    expect(persisted.snapshots).toHaveLength(1);
    // snapshot carries view prefs but no topology
    expect(persisted.snapshots[0].prefs.mode).toBe("global");
    expect(persisted.snapshots[0].prefs).not.toHaveProperty("nodes");

    const id = snapshots()[0].id as string;
    await react.act(async () => {
      probe("__geodeGraphRestoreSnapshot", id);
    });
    await settle();
    expect(snapshots()).toHaveLength(1);

    await react.act(async () => {
      probe("__geodeGraphDeleteSnapshot", id);
    });
    await settle();
    expect(snapshots()).toHaveLength(0);
  });
});

describe("#324 P2: visible-subgraph export", () => {
  it("exports an adjacency JSON with nodes, edges and three-state status", () => {
    const out = exportGraph("json");
    expect(out.nodes).toBe(NOTES.length);
    expect(out.edges).toBe(2);
    const parsed = JSON.parse(out.json as string);
    expect(parsed.meta.format).toBe("adkm-graph-export");
    expect(parsed.nodes).toHaveLength(NOTES.length);
    expect(parsed.edges[1].status).toBe("broken");
    expect(parsed.adjacency[A]).toContain(B);
  });

  it("exports an SVG with edges, circles and labels", () => {
    const out = exportGraph("svg");
    const svg = out.svg as string;
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("<line");
    expect(svg).toContain("<circle");
    expect(svg).toContain(">alpha<");
  });

  it("produces a PNG canvas with default dimensions", () => {
    const out = exportGraph("png");
    expect(out.png).toBe(true);
    expect(out.width).toBe(1600);
    expect(out.height).toBe(1000);
  });
});
