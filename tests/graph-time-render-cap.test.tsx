// @vitest-environment jsdom
/**
 * #442: time filtering must run before RENDER_CAP degree sampling, and
 * info.totalNodes must count the time-filtered (pre-sampling) node pool.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import type { GraphNode } from "@core/types";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const PREFS_KEY = "geode.graphPrefs";
const RECENT_DAYS = 7;
const OLD = NOW - 60 * DAY;
const RECENT = NOW - 2 * DAY;

const node = (id: string, degree: number, mtime: number): GraphNode => ({
  id,
  label: id,
  resolved: true,
  degree,
  mtime,
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let translations = new Map<string, Record<string, unknown> | undefined>();

const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  await flush();
  await new Promise((r) => setTimeout(r, 150));
  await flush();
};

function cpuState(): Record<string, unknown> | null {
  const g = globalThis as Record<string, unknown>;
  return (g.__geodeGraphCpuState as (() => Record<string, unknown>) | undefined)?.() ?? null;
}

async function mountGraph(nodes: GraphNode[]) {
  vi.resetModules();
  localStorage.clear();
  localStorage.setItem(
    PREFS_KEY,
    JSON.stringify({
      time: { mode: "filter", recentDays: RECENT_DAYS },
      filters: { orphans: true, existingOnly: false, statusFilter: "all", degreeFilter: "all" },
    }),
  );
  translations = new Map();

  const { Store } = await import("@core/store");
  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({ nodes, edges: [] }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: () => null,
    },
    workspace: {
      lastActiveFile: new Store<string | null>(null),
      referenceReport: new Store({
        entries: [],
        filesScanned: nodes.length,
        byStatus: { resolved: 0, broken: 0, unresolved: 0 },
        byFormat: { md: 0, adoc: nodes.length, txt: 0, rst: 0, djot: 0 },
      }),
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
  vi.doMock("@core/i18n", () => ({
    useI18n: () => (key: string, params?: Record<string, unknown>) => {
      translations.set(key, params);
      return key;
    },
  }));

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
  const { GraphView } = await import("@features/graph/GraphView");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await react.act(async () => {
    root!.render(react.createElement(GraphView));
  });
  await settle();
}

afterEach(async () => {
  const react = await import("react");
  if (root) {
    await react.act(async () => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
});

describe("#442: time filter before RENDER_CAP sampling", () => {
  it(
    "keeps recent low-degree nodes that fall outside the top-3000 sampled pool",
    async () => {
      // 3000 high-degree old nodes would monopolise the cap under the old order;
      // 40 recent low-degree nodes must survive the time filter and be rendered.
      const nodes = [
        ...Array.from({ length: 3000 }, (_, i) => node(`old-${String(i).padStart(4, "0")}.adoc`, 100, OLD)),
        ...Array.from({ length: 40 }, (_, i) => node(`recent-${String(i).padStart(3, "0")}.adoc`, 0, RECENT)),
      ];
      await mountGraph(nodes);

      const snap = cpuState()!;
      const ids = (snap.nodes as { id: string }[]).map((n) => n.id);
      expect(ids).toHaveLength(40);
      expect(ids.every((id) => id.startsWith("recent-"))).toBe(true);
      expect(translations.get("graph.legendTop")).toBeUndefined();
      expect(host!.querySelector('[data-testid="graph-show-all"]')).toBeNull();
    },
    60_000,
  );

  it(
    "info.totalNodes reflects the time-filtered pool before degree sampling",
    async () => {
      // 3005 recent nodes + 100 old high-degree nodes: after filtering there are
      // 3005 candidates, so the cap renders 3000 out of 3005 (not 3105).
      const nodes = [
        ...Array.from({ length: 3005 }, (_, i) => node(`recent-${String(i).padStart(4, "0")}.adoc`, 1, RECENT)),
        ...Array.from({ length: 100 }, (_, i) => node(`old-${String(i).padStart(4, "0")}.adoc`, 1000, OLD)),
      ];
      await mountGraph(nodes);

      const snap = cpuState()!;
      expect(snap.nodes).toHaveLength(3000);
      expect((snap.nodes as { id: string }[]).every((n) => n.id.startsWith("recent-"))).toBe(true);
      expect(translations.get("graph.legendTop")).toEqual({ shown: "3,000", total: "3,005" });
      expect(host!.querySelector('[data-testid="graph-show-all"]')).not.toBeNull();
    },
    60_000,
  );
});
