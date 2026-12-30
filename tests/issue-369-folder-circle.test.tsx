// @vitest-environment jsdom
/**
 * Issue #369 — CPU folder mode must honour the "circle" force slider.
 *
 * The folder-mode simulation registers link / charge / center / collide /
 * folderCluster; `applyForces()` pokes `sim.force("circle")`, which was absent
 * in folder mode even though the slider is visible and editable.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const state = vi.hoisted(() => ({ sims: [] as Array<{ force: (name: string) => { strength: (v?: number) => number } | null }> }));

vi.mock("d3-force", async (importOriginal) => {
  const actual = await importOriginal<typeof import("d3-force")>();
  return {
    ...actual,
    forceSimulation: (...args: Parameters<typeof actual.forceSimulation>) => {
      const sim = actual.forceSimulation(...args);
      state.sims.push(sim as unknown as (typeof state.sims)[number]);
      return sim;
    },
  };
});

let root: Root;
let host: HTMLDivElement;
let react: typeof import("react");

const NOTES = ["notes/alpha.adoc", "notes/beta.adoc", "notes/deep/gamma.adoc"] as const;

async function mountFolderMode() {
  vi.resetModules();
  state.sims.length = 0;
  localStorage.clear();
  const { Store } = await import("@core/store");
  const report = new Store({
    entries: [],
    filesScanned: NOTES.length,
    byStatus: { resolved: 0, broken: 0, unresolved: 0 },
    byFormat: { md: 0, adoc: NOTES.length, txt: 0, rst: 0, djot: 0 },
  });
  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: NOTES.map((id) => ({ id, label: id.split("/").pop()!, resolved: true, degree: 1 })),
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
  });
  await new Promise((r) => setTimeout(r, 350));
  await react.act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="graph-mode-folder"]')?.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
  });
  await new Promise((r) => setTimeout(r, 350));
}

afterEach(async () => {
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("issue #369 — folder mode circle force", () => {
  it("registers the circle force and updates its strength when the slider moves", async () => {
    await mountFolderMode();
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="graph-settings-toggle"]');
    expect(toggle).not.toBeNull();
    await react.act(async () => {
      toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const input = host.querySelector<HTMLInputElement>('[data-testid="graph-force-circle"]');
    expect(input).not.toBeNull();

    // The most recently built simulation is the folder-mode one.
    const folderSim = state.sims.at(-1);
    expect(folderSim).toBeDefined();
    expect(folderSim?.force("circle")).toBeDefined();

    // d3 force getters return the strength accessor function, not a scalar.
    const strengthOf = (): number | undefined => {
      const getter = folderSim?.force("circle")?.strength();
      return typeof getter === "function" ? (getter as (d: unknown) => number)({}) : undefined;
    };
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    const before = strengthOf();
    await react.act(async () => {
      setter?.call(input, "0.25");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(strengthOf()).toBeCloseTo(0.25, 6);
    expect(before).not.toBeCloseTo(0.25, 6);
  });
});
