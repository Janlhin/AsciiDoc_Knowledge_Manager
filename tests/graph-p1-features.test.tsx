// @vitest-environment jsdom
/**
 * #324 P1: CPU global/local graph feature tests — node search + locate, shortest
 * path (directed/undirected, unreachable, three-state hops), the doc context menu
 * and the status/degree filters. Drives the real Canvas2D `GraphView` through the
 * public DOM controls + read-only probes; pure BFS/filter rules live in
 * `graph-path.test.ts` and `graph-prefs.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const A = "notes/alpha.adoc";
const B = "notes/beta.adoc";
const C = "notes/gamma.adoc";
const D = "notes/delta.adoc";
const NOTES = [A, B, C, D] as const;

const EDGES = [
  { source: A, target: B },
  { source: B, target: C, kind: "broken" as const },
];

const REPORT = {
  entries: [
    { path: A, sourceLine: 1, target: "beta", kind: "wikilink", status: "resolved", reason: "missing", from: 0, to: 3 },
    { path: B, sourceLine: 1, target: "gamma", kind: "wikilink", status: "broken", reason: "missing", from: 0, to: 4 },
    { path: A, sourceLine: 2, target: "ghost", kind: "wikilink", status: "unresolved", reason: "attribute", from: 4, to: 10 },
  ],
  filesScanned: NOTES.length,
  byStatus: { resolved: 1, broken: 1, unresolved: 1 },
  byFormat: { md: 0, adoc: NOTES.length, txt: 0, rst: 0, djot: 0 },
};

let root: Root;
let host: HTMLDivElement;
let openFile: ReturnType<typeof vi.fn>;
let GraphView: typeof import("@features/graph/GraphView").GraphView;

const flush = () => new Promise((r) => setTimeout(r, 0));
/** Wait out the 250 ms rebuild debounce (first build is synchronous-ish). */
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
function cpuMenu(id: string) {
  (g().__geodeGraphCpuMenu as ((id: string) => void) | undefined)?.(id);
}
function probe<K extends keyof ProbeMap>(name: K, ...args: ProbeMap[K]) {
  (g()[name] as ((...a: unknown[]) => void) | undefined)?.(...args);
}
interface ProbeMap {
  __geodeGraphNodeSearch: [q: string];
  __geodeGraphPathStart: [id: string];
  __geodeGraphPathEnd: [id: string];
  __geodeGraphPathDirected: [b: boolean];
  __geodeGraphPathClear: [];
  __geodeGraphCpuFilter: [key: string, value: string];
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

describe("#324 P1: node search & locate", () => {
  it("matches by label/path, lists results, and opens on demand", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphNodeSearch", "alpha");
    });
    await settle();

    const row = host.querySelector('[data-testid="graph-node-search-item-0"]');
    expect(row?.textContent).toContain("alpha");
    expect((cpuState()!.matches as string[])).toContain(A);

    const openBtn = host.querySelector('[data-testid="graph-node-search-open-0"]');
    expect(openBtn).not.toBeNull();
    await react.act(async () => {
      openBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(openFile).toHaveBeenCalledWith(A);
  });

  it("reports no matches when the query matches nothing", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphNodeSearch", "zzz-no-match");
    });
    await settle();
    expect(host.querySelector('[data-testid="graph-node-search-item-0"]')).toBeNull();
    expect(cpuState()!.matches).toEqual([]);
  });
});

describe("#324 P1: shortest path", () => {
  it("traces the directed path with per-hop three-state statuses", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphPathStart", A);
      probe("__geodeGraphPathEnd", C);
    });
    await settle();

    const snap = cpuState()!;
    expect((snap.path as { nodes: string[] }).nodes).toEqual([A, B, C]);
    const hops = host.querySelectorAll('[data-testid="graph-path-hops"] li');
    expect(hops).toHaveLength(3);
    // second hop B→C is the broken link
    expect(host.querySelector('[data-testid="graph-path-hop-status-2"]')?.textContent).toBe("graph.filterStatusBroken");
  });

  it("marks disconnected endpoints unreachable and clears the trace", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphPathStart", A);
      probe("__geodeGraphPathEnd", D);
    });
    await settle();
    expect(cpuState()!.path).toBeNull();
    expect(host.querySelector('[data-testid="graph-path-status"]')?.textContent).toBe("graph.pathUnreachable");
  });

  it("undirected mode traverses the link in reverse; directed does not", async () => {
    const react = await import("react");
    // directed: B→A has no reverse reference → unreachable
    await react.act(async () => {
      probe("__geodeGraphPathStart", B);
      probe("__geodeGraphPathEnd", A);
    });
    await settle();
    expect(cpuState()!.path).toBeNull();

    // undirected: the same link works both ways
    await react.act(async () => {
      probe("__geodeGraphPathDirected", false);
    });
    await settle();
    expect((cpuState()!.path as { nodes: string[] }).nodes).toEqual([B, A]);
  });

  it("clear button resets both endpoints and the trace", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphPathStart", A);
      probe("__geodeGraphPathEnd", C);
    });
    await settle();
    expect(cpuState()!.path).not.toBeNull();

    await react.act(async () => {
      host.querySelector('[data-testid="graph-path-clear"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    expect(cpuState()!.path).toBeNull();
    expect(host.querySelector<HTMLSelectElement>('[data-testid="graph-path-start"]')!.value).toBe("");
    expect(host.querySelector<HTMLSelectElement>('[data-testid="graph-path-end"]')!.value).toBe("");
  });
});

describe("#324 P1: doc context menu", () => {
  it("exposes the P1 actions for a resolved note", async () => {
    const react = await import("react");
    await react.act(async () => {
      cpuMenu(A);
    });
    await flush();
    const menu = host.querySelector('[data-testid="graph-context-menu"]');
    expect(menu).not.toBeNull();
    for (const testid of [
      "graph-menu-open",
      "graph-menu-open-new-tab",
      "graph-menu-set-local-center",
      "graph-menu-copy-vault-path",
      "graph-menu-copy-local-path",
      "graph-menu-reveal",
      "graph-menu-hide",
    ]) {
      expect(menu!.querySelector(`[data-testid="${testid}"]`), testid).not.toBeNull();
    }
  });

  it("temporarily hides the chosen node and offers an unhide reset", async () => {
    const react = await import("react");
    await react.act(async () => {
      cpuMenu(A);
    });
    await flush();
    await react.act(async () => {
      host.querySelector('[data-testid="graph-menu-hide"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    const snap = cpuState()!;
    expect((snap.nodes as { id: string }[]).map((n) => n.id)).not.toContain(A);
    expect(snap.hidden).toBe(1);

    const unhide = host.querySelector('[data-testid="graph-unhide-all"]');
    expect(unhide).not.toBeNull();
    await react.act(async () => {
      unhide!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    expect(cpuState()!.hidden).toBe(0);
    expect((cpuState()!.nodes as { id: string }[]).map((n) => n.id)).toContain(A);
  });

  it("set local center switches to local mode anchored to the note", async () => {
    const react = await import("react");
    await react.act(async () => {
      cpuMenu(A);
    });
    await flush();
    await react.act(async () => {
      host.querySelector('[data-testid="graph-menu-set-local-center"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    const snap = cpuState()!;
    expect(snap.mode).toBe("local");
    expect(snap.anchor).toBe(A);
  });

  it("open in new tab passes the vault path through", async () => {
    const react = await import("react");
    await react.act(async () => {
      cpuMenu(B);
    });
    await flush();
    await react.act(async () => {
      host.querySelector('[data-testid="graph-menu-open-new-tab"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(openFile).toHaveBeenCalledWith(B, { newTab: true });
  });
});

describe("#324 P1: status & degree filters", () => {
  it("status filter keeps only the broken bucket and updates the legend", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphCpuFilter", "statusFilter", "broken");
    });
    await settle();

    const snap = cpuState()!;
    const links = (snap.links as { source: string; target: string }[]).map(({ source, target }) => ({ source, target }));
    expect(links).toEqual([{ source: B, target: C }]);
    // orphans=ON (legacy default) keeps the now-isolated A and D as orphan nodes.
    expect(new Set((snap.nodes as { id: string }[]).map((n) => n.id))).toEqual(new Set([A, B, C, D]));
  });

  it("degree filter keeps only nodes with outgoing links", async () => {
    const react = await import("react");
    await react.act(async () => {
      probe("__geodeGraphCpuFilter", "degreeFilter", "outgoing");
    });
    await settle();
    expect((cpuState()!.nodes as { id: string }[]).map((n) => n.id).sort()).toEqual([A, B]);
  });
});
