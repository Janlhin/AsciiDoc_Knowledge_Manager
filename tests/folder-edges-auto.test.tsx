// @vitest-environment jsdom
/**
 * Issue #299: folder mode must never silently render zero connecting lines.
 *
 * Drives the real `GraphView` + real `runReferenceCheck` + real `MetadataIndex`
 * against a small in-memory vault (no Tauri I/O) and pins:
 *  - a fresh vault with `referenceReport === null` auto-populates the report;
 *  - neutral metadata-graph fallback edges appear before the report arrives;
 *  - the runner's single-flight guard dedupes auto + manual triggers;
 *  - index revision changes refresh the report and folder edges (debounced);
 *  - unmount cancels pending work and never updates React state afterwards;
 *  - a failed check degrades to a visible hint + fallback edges, no white screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { EventBus } from "@core/events";
import { MetadataIndex } from "@core/metadata";
import { isIndexable } from "@core/parsers/indexable";
import type { ReferenceReport } from "@core/referenceReport";
import {
  referenceReportRevision,
  referenceReportRunning,
  runReferenceCheck,
} from "@core/referenceReportRunner";
import { Store } from "@core/store";
import type { Vault } from "@core/vault";
import { buildFolderGraph, buildRepresentativeEdges, entriesFromGraphEdges, selectVisible } from "@features/graph/folderGraph";

const { appRef } = vi.hoisted(() => ({ appRef: { current: undefined as unknown } }));
vi.mock("@app/AppContext", () => ({ useApp: () => appRef.current }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const flush = () => new Promise((r) => setTimeout(r, 0));
/** Wait until `pred()` is true or the deadline passes (polling beats fixed sleeps). */
async function waitFor(pred: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(pred()).toBe(true);
}

interface Env {
  files: Record<string, string>;
  vault: Vault;
  metadata: MetadataIndex;
  report: Store<ReferenceReport | null>;
  reads: number;
  readDelayMs: number;
  failReads: boolean;
  refreshIndex: () => Promise<void>;
}

async function makeEnv(initial: Record<string, string>): Promise<Env> {
  const env: Env = {
    files: { ...initial },
    vault: undefined as unknown as Vault,
    metadata: undefined as unknown as MetadataIndex,
    report: new Store<ReferenceReport | null>(null),
    reads: 0,
    readDelayMs: 0,
    failReads: false,
    refreshIndex: async () => undefined,
  };
  const nodesOf = (files: Record<string, string>) =>
    Object.entries(files).map(([path, content]) => {
      const name = path.split("/").pop() ?? path;
      const dot = name.lastIndexOf(".");
      return {
        kind: "file" as const,
        path,
        name,
        basename: dot > 0 ? name.slice(0, dot) : name,
        extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
        size: content.length,
        mtime: 1,
      };
    });
  const rawVault = {
    getFiles: () => nodesOf(env.files),
    getIndexableFiles: () => nodesOf(env.files).filter((n) => isIndexable(n.path)),
    read: async (p: string) => {
      env.reads += 1;
      if (env.readDelayMs > 0) await new Promise((r) => setTimeout(r, env.readDelayMs));
      if (env.failReads) throw new Error("vault read failed");
      return env.files[p] ?? "";
    },
    getVaultPath: () => "C:\\FakeVault",
    fileExists: (p: string) => p in env.files,
  };
  env.vault = rawVault as unknown as Vault;
  const metadata = new MetadataIndex(env.vault, new EventBus());
  await metadata.rebuildAll();
  env.metadata = metadata;
  env.refreshIndex = () => metadata.rebuildAll();
  // Reset the published revision after the initial index build.
  env.reads = 0;
  return env;
}

let root: Root;
let host: HTMLDivElement;
let env: Env;
let mounted = false;

interface FolderSnap {
  mode: string;
  links: Array<{ source: string; target: string; status: string; linkKind: string; count: number }>;
}

function probe(): FolderSnap | null {
  const g = globalThis as unknown as {
    __geodeFolderGraph?: () => FolderSnap | null;
  };
  return g.__geodeFolderGraph?.() ?? null;
}

const visibleLinks = (snap: FolderSnap | null) =>
  (snap?.links ?? []).filter((l) => l.linkKind !== "member");

async function mountGraphView() {
  const react = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { GraphView } = await import("@features/graph/GraphView");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.ResizeObserver === "undefined") {
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  await react.act(async () => {
    root.render(react.createElement(GraphView));
  });
  mounted = true;
  await flush();
}

async function switchToFolder() {
  const react = await import("react");
  await react.act(async () => {
    host.querySelector('[data-testid="graph-mode-folder"]')!.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
  });
  await flush();
}

beforeEach(async () => {
  localStorage.clear();
  referenceReportRevision.set(-1);
  referenceReportRunning.set(false);
  env = await makeEnv({
    "notes/alpha.md": "# Alpha\n\n[[Beta]]\n",
    "notes/beta.md": "# Beta\n\n[[Gamma]]\n",
    "docs/gamma.md": "# Gamma\n\n[[Missing]]\n",
  });
  appRef.current = {
    vault: env.vault,
    metadata: env.metadata,
    workspace: {
      referenceReport: env.report,
      lastActiveFile: new Store<string | null>(null),
      openLocalGraphRequest: new Store(false),
      openFile: vi.fn(),
      requestSearch: vi.fn(),
      getActiveFile: () => null,
      openGpuGraph: vi.fn(),
      requestRevealInExplorer: vi.fn(),
    },
    events: new EventBus(),
  };
  await mountGraphView();
});

afterEach(async () => {
  if (mounted) {
    const react = await import("react");
    await react.act(async () => {
      root.unmount();
    });
    mounted = false;
  }
  host.remove();
  // Let any already-started scan finish so core singletons are clean for the next test.
  await waitFor(() => !referenceReportRunning.get(), 3000);
});

describe("issue #299 — folder-mode edges", () => {
  it("shows neutral fallback edges immediately and replaces them with three-state report edges", async () => {
    // Delay the vault scan so the first folder frame definitely precedes the report.
    env.readDelayMs = 600;
    await switchToFolder();

    // First frame: no report, yet visible representative edges are already drawn.
    await waitFor(() => visibleLinks(probe()).length > 0);
    expect(env.report.get()).toBeNull();
    expect(host.querySelector('[data-testid="graph-folder-computing"]')).not.toBeNull();

    await waitFor(() => env.report.get() !== null && !referenceReportRunning.get());
    await waitFor(() => host.querySelector('[data-testid="graph-folder-computing"]') === null);
    await waitFor(() => visibleLinks(probe()).some((l) => l.status === "broken"));

    const report = env.report.get()!;
    expect(referenceReportRevision.get()).toBe(env.metadata.revision.get());
    expect(report.entries.length).toBeGreaterThanOrEqual(3);
    expect(report.entries.some((e) => e.status === "resolved")).toBe(true);
    expect(report.entries.some((e) => e.status === "broken")).toBe(true);

    // Independently verify buildRepresentativeEdges on the resulting entries.
    const nodes = env.metadata.getGraph().nodes;
    const entries = report.entries.map((e) => ({ sourcePath: e.path, target: e.target, status: e.status }));
    const fg = buildFolderGraph(nodes, entries, {
      resolveTarget: (target, sourcePath) =>
        env.metadata.resolveByKind({ target, kind: "wikilink", from: 0, to: 0 }, sourcePath),
    });
    const vis = selectVisible(fg, { collapsed: new Set(["notes", "docs"]), depthCap: 1 });
    expect(buildRepresentativeEdges(fg, vis, { showInternal: true }).length).toBeGreaterThan(0);
  });

  it("auto-trigger dedupes with an in-flight manual reference check (single vault scan)", async () => {
    env.readDelayMs = 25;
    await switchToFolder();
    const expectedReads = Object.keys(env.files).length;
    // A concurrent manual trigger must join the same scan, not start a second one.
    await runReferenceCheck(appRef.current as Parameters<typeof runReferenceCheck>[0]);
    expect(env.reads).toBe(expectedReads);
    expect(env.report.get()).not.toBeNull();
  });

  it("refreshes folder edges after the metadata index revision changes", async () => {
    await switchToFolder();
    await waitFor(() => env.report.get() !== null);
    expect(env.report.get()!.entries.some((e) => e.target === "Alpha")).toBe(false);

    // Add a new cross-folder link and reindex (bumps app.metadata.revision).
    env.files["docs/gamma.md"] = "# Gamma\n\n[[Missing]]\n\n[[Alpha]]\n";
    await env.refreshIndex();
    // Ignore the reindex's own reads; count only the auto-check scan's reads.
    env.reads = 0;
    await waitFor(() => env.report.get()!.entries.some((e) => e.path === "docs/gamma.md" && e.target === "Alpha"));
    expect(env.reads).toBeGreaterThanOrEqual(Object.keys(env.files).length);
    expect(referenceReportRevision.get()).toBe(env.metadata.revision.get());
    await waitFor(() => host.querySelector('[data-testid="graph-folder-computing"]') === null);
  });

  it("cancels a pending debounced refresh on unmount without starting a scan", async () => {
    await switchToFolder();
    await waitFor(() => env.report.get() !== null && !referenceReportRunning.get());

    // Bump the revision: the hook schedules a 300 ms debounced refresh.
    const react = await import("react");
    env.files["notes/alpha.md"] = "# Alpha\n\n[[Beta]]\n\n[[Gamma]]\n";
    await react.act(async () => {
      await env.refreshIndex();
    });
    // Ignore the reindex's own reads, then verify no auto-check scan starts after unmount.
    env.reads = 0;
    await react.act(async () => {
      root.unmount();
    });
    mounted = false;
    host.remove();
    await new Promise((r) => setTimeout(r, 450));
    expect(env.reads).toBe(0);
    expect(referenceReportRunning.get()).toBe(false);
  });

  it("degrades gracefully with a visible hint and fallback edges when the check fails", async () => {
    env.failReads = true;
    await switchToFolder();
    await waitFor(() => host.querySelector('[data-testid="graph-folder-degraded"]') !== null);
    await waitFor(() => visibleLinks(probe()).length > 0);
    expect(env.report.get()).toBeNull();
    expect(host.querySelector('[data-testid="graph-folder-computing"]')).toBeNull();
    expect(env.metadata.getGraph().edges.length).toBeGreaterThan(0);
    expect(entriesFromGraphEdges(env.metadata.getGraph().edges).length).toBeGreaterThan(0);
  });
});
