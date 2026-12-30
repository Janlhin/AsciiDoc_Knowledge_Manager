// @vitest-environment jsdom
/**
 * #439 regression: folder-mode collide radius must follow the drawn/picked
 * `folderDocRadius`, not the global `nodeRadius`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SimulationNodeDatum } from "d3-force";
import type { Root } from "react-dom/client";

type CollideNode = SimulationNodeDatum & {
  id?: string;
  nodeKind?: string;
  degree?: number;
  docCount?: number;
  childCount?: number;
  pseudo?: boolean;
};

const { collideAccessors } = vi.hoisted(() => ({
  collideAccessors: [] as ((d: CollideNode) => number)[],
}));

vi.mock("d3-force", async (importOriginal) => {
  const actual = await importOriginal<typeof import("d3-force")>();
  const realForceCollide = actual.forceCollide;
  return {
    ...actual,
    forceCollide: (radius: (d: CollideNode) => number) => {
      collideAccessors.push(radius);
      return realForceCollide(radius as (d: SimulationNodeDatum) => number);
    },
  };
});

const NOTES = ["notes/alpha.adoc", "notes/beta.adoc"] as const;

function makeReport() {
  return {
    entries: [
      {
        path: "notes/alpha.adoc",
        sourceLine: 1,
        target: "beta",
        kind: "wikilink" as const,
        status: "resolved" as const,
        reason: "missing" as const,
        from: 0,
        to: 3,
      },
    ],
    filesScanned: NOTES.length,
    byStatus: { resolved: 1, broken: 0, unresolved: 0 },
    byFormat: { md: 0, adoc: NOTES.length, txt: 0, rst: 0, djot: 0 },
  };
}

let root: Root;
let host: HTMLDivElement;

const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  await flush();
  await new Promise((r) => setTimeout(r, 350));
  await flush();
};

async function mountGraph(mode: "global" | "folder") {
  collideAccessors.length = 0;
  localStorage.clear();
  if (mode === "folder") localStorage.setItem("geode.graphPrefs", JSON.stringify({ mode: "folder" }));

  const { Store } = await import("@core/store");
  const report = new Store(makeReport());
  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: NOTES.map((id) => ({
          id,
          label: id.split("/").pop()!,
          resolved: true,
          degree: 100,
        })),
        edges: [],
      }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: () => null,
    },
    workspace: {
      lastActiveFile: new Store<string | null>(null),
      referenceReport: report,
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
  const { GraphView } = await import("@features/graph/GraphView");
  await react.act(async () => {
    root.render(react.createElement(GraphView));
  });
  await settle();
}

async function expandFolder() {
  const react = await import("react");
  await react.act(async () => {
    (globalThis as Record<string, unknown>).__geodeFolderExpandAll?.();
  });
  await settle();
}

function latestCollide() {
  expect(collideAccessors.length).toBeGreaterThan(0);
  return collideAccessors[collideAccessors.length - 1];
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(async () => {
  const react = await import("react");
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("#439 folder-mode collide radius", () => {
  it("uses folderDocRadius + 5 for docs in folder mode, not global nodeRadius + 5", async () => {
    await mountGraph("folder");
    await expandFolder();
    const radius = latestCollide();
    const highDegreeDoc: CollideNode = { id: "notes/alpha.adoc", nodeKind: "doc", degree: 100 };
    // folderDocRadius = 3 + 1.1 * sqrt(min(100, 16)) = 7.4
    expect(radius(highDegreeDoc)).toBeCloseTo(3 + 1.1 * 4 + 5, 6);
    // folder branch stays on folderRadius + 4
    const folder: CollideNode = { id: "notes", nodeKind: "folder", docCount: 2, childCount: 0 };
    expect(radius(folder)).toBeCloseTo(8 + 2.2 * Math.sqrt(2) + 4, 6);
  });

  it("keeps global nodeRadius + 5 for docs in global mode", async () => {
    await mountGraph("global");
    const radius = latestCollide();
    const highDegreeDoc: CollideNode = { id: "notes/alpha.adoc", nodeKind: "doc", degree: 100 };
    expect(radius(highDegreeDoc)).toBeCloseTo(14 + 5, 6);
  });
});
