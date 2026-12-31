/**
 * Issue #277 P1 — doc-audit Worker isolation.
 *
 * The shared `workerPool.submit` is mocked so tests run in Node/jsdom without a
 * real WebView, but the payload is structured-cloned and handed to the EXACT
 * pure worker computation (`computeDocAuditReport`) and compared field-for-field
 * with the original in-page `auditVault()` path. Also pins visible degradation
 * on worker failure, AbortSignal cancellation, and reentrancy.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { isIndexable } from "@core/parsers/indexable";
import { MetadataIndex, parseDocument, type NoteMetadata } from "@core/metadata";
import { Store } from "@core/store";
import type { Vault } from "@core/vault";
import type { Workspace } from "@core/workspace";
import { auditVault, type AuditReport, type AuditNoteInput } from "@core/audit/docAudit";
import { buildAntoraIndex, listComponentVersions, withActiveVersion } from "@core/antora";
import { getAuditConfig } from "@core/auditSettings";
import { computeDocAuditReport } from "@core/audit/docAuditWorkerCompute";
import type { DocAuditWorkerInput } from "@core/audit/docAuditWorkerProtocol";

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  hasActiveKind: vi.fn(() => false),
  isWorkerEnabled: vi.fn(() => true),
}));

vi.mock("@core/workers/workerPool", async (importOriginal) => {
  const real = await importOriginal<typeof import("@core/workers/workerPool")>();
  return {
    ...real,
    workerPool: {
      submit: mocks.submit,
      hasActiveKind: mocks.hasActiveKind,
      isWorkerEnabled: mocks.isWorkerEnabled,
    },
  };
});

import { TaskCanceledError } from "@core/workers/workerPool";
import { buildLinkSnapshot, docAuditFallback, runDocAuditWithFallback } from "@core/audit/docAuditWorker";
import {
  docAuditActiveVersion,
  docAuditRunning,
  loadAntoraBaseIndex,
  runDocAudit,
} from "@core/audit/docAuditRunner";

const FILES: Record<string, string> = {
  "docs/catalog/1.0/antora.yml": "name: catalog\nversion: '1.0'\n",
  "docs/catalog/2.0/antora.yml": "name: catalog\nversion: '2.0'\n",
  "docs/catalog/1.0/modules/ROOT/pages/index.adoc":
    "= Index\n\nfront matter here, 中文,逗号\nxref:guide.adoc[]\n",
  "docs/catalog/2.0/modules/ROOT/pages/index.adoc":
    "= Index\n\nClean body.\nxref:guide.adoc[]\n",
  "docs/catalog/2.0/modules/ROOT/pages/guide.adoc":
    "= Guide\n\nSee [[Missing Note]] and [[Target]].\n",
  "Target.md": "---\ntitle: Target\n---\n\n# Target\n\nfrontmatter is canonical.\n",
  "links.md": "# Links\n\nSee [[Missing Note]] and [[Target]].\n",
};

interface Harness {
  deps: { vault: Vault; metadata: MetadataIndex; workspace: Workspace };
  notes: AuditNoteInput[];
  allPaths: string[];
  descriptors: Awaited<ReturnType<typeof loadAntoraBaseIndex>>;
}

async function makeHarness(): Promise<Harness> {
  const events = new EventBus();
  const nodes = Object.entries(FILES).map(([path, content]) => {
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
  const vault = {
    getFiles: () => nodes,
    getIndexableFiles: () => nodes.filter((n) => isIndexable(n.path)),
    read: async (p: string) => FILES[p] ?? "",
    getVaultPath: () => "C:\\FakeVault",
    fileExists: (p: string) => p in FILES,
  } as unknown as Vault;
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  const workspace = {
    docAuditReport: new Store<AuditReport | null>(null),
  } as unknown as Workspace;

  const notes: AuditNoteInput[] = vault.getIndexableFiles().map((f) => {
    const content = FILES[f.path];
    const meta = metadata.getMetadata(f.path) as Pick<NoteMetadata, "headings" | "links" | "frontmatter">;
    return { path: f.path, content, meta };
  });
  const allPaths = vault.getFiles().map((f) => f.path);
  const descriptors = await loadAntoraBaseIndex(vault, allPaths);
  return { deps: { vault, metadata, workspace }, notes, allPaths, descriptors };
}

function expectedReport(h: Harness, active: { component: string; version: string } | null): AuditReport {
  const baseAntora = buildAntoraIndex(h.descriptors, h.allPaths);
  const antora = active === null
    ? baseAntora
    : withActiveVersion(baseAntora, active.component, active.version);
  const report = auditVault(h.notes, {
    resolveLink: (t, p) => h.deps.metadata.resolveLink(t, p),
    antora,
    config: getAuditConfig(),
  });
  return { ...report, antoraVersions: listComponentVersions(baseAntora) };
}

function normalize(report: AuditReport): Omit<AuditReport, "generatedAt"> {
  const { generatedAt: _generatedAt, ...rest } = report;
  return rest;
}

type SubmitOptions = {
  payload: Record<string, unknown>;
  signal?: AbortSignal;
  decode: (reply: Record<string, unknown>) => AuditReport;
};

let mode: "ok" | "error" | "abort" = "ok";

beforeEach(() => {
  mode = "ok";
  vi.clearAllMocks();
  mocks.isWorkerEnabled.mockReturnValue(true);
  mocks.hasActiveKind.mockReturnValue(false);
  docAuditFallback.set(null);
  docAuditActiveVersion.set(null);
  docAuditRunning.set(false);
  mocks.submit.mockImplementation((options: SubmitOptions) => {
    if (options.signal?.aborted) return Promise.reject(new TaskCanceledError());
    if (mode === "error") return Promise.reject(new Error("worker boot failed"));
    if (mode === "abort") {
      return new Promise<AuditReport>((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new TaskCanceledError()), { once: true });
      });
    }
    const input = structuredClone(options.payload) as unknown as DocAuditWorkerInput;
    const report = computeDocAuditReport(input);
    return Promise.resolve(options.decode({ id: 1, report }));
  });
});

describe("issue #277 P1 — doc-audit worker", () => {
  it("sends only plain data and produces an identical report (auto Antora mode)", async () => {
    const h = await makeHarness();
    const report = await runDocAudit(h.deps, null);

    expect(mocks.submit).toHaveBeenCalledTimes(1);
    const payload = mocks.submit.mock.calls[0][0].payload as Record<string, unknown>;
    // Plain-data guarantee: no functions, no Vault/Workspace/MetadataIndex.
    expect(() => JSON.stringify(payload)).not.toThrow();
    expect(Object.keys(payload).sort()).toEqual([
      "active", "allPaths", "antoraDescriptors", "config", "linkSnapshot", "notes",
    ]);
    expect(docAuditFallback.get()).toBeNull();
    expect(docAuditRunning.get()).toBe(false);
    expect(normalize(report)).toEqual(normalize(expectedReport(h, null)));
    expect(report.antoraVersions?.map((v) => `${v.component}@${v.version}`)).toEqual([
      "catalog@1.0", "catalog@2.0",
    ]);
    expect(h.deps.workspace.docAuditReport.get()).toBe(report);
  });

  it("honours the `active` version pin through the worker payload", async () => {
    const h = await makeHarness();
    const pinned = { component: "catalog", version: "2.0" };
    const report = await runDocAudit(h.deps, pinned);

    expect((mocks.submit.mock.calls[0][0].payload as DocAuditWorkerInput).active).toEqual(pinned);
    expect(normalize(report)).toEqual(normalize(expectedReport(h, pinned)));
    expect(docAuditActiveVersion.get()).toEqual(pinned);
  });

  it("falls back in-page with a visible degradation reason on worker failure", async () => {
    const h = await makeHarness();
    mode = "error";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const report = await runDocAudit(h.deps, null);
      expect(docAuditFallback.get()).toContain("worker boot failed");
      expect(warn).toHaveBeenCalled();
      expect(docAuditRunning.get()).toBe(false);
      expect(normalize(report)).toEqual(normalize(expectedReport(h, null)));
    } finally {
      warn.mockRestore();
    }
  });

  it("clears the degradation notice once the worker recovers", async () => {
    const h = await makeHarness();
    mode = "error";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await runDocAudit(h.deps, null);
    expect(docAuditFallback.get()).not.toBeNull();
    mode = "ok";
    await runDocAudit(h.deps, null);
    expect(docAuditFallback.get()).toBeNull();
  });

  it("propagates cancellation as TaskCanceledError without falling back", async () => {
    const h = await makeHarness();
    const controller = new AbortController();
    controller.abort();
    await expect(runDocAudit(h.deps, null, controller.signal)).rejects.toBeInstanceOf(TaskCanceledError);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(docAuditFallback.get()).toBeNull();
    expect(docAuditRunning.get()).toBe(false);
  });

  it("cancels an in-flight worker scan without in-page fallback", async () => {
    const h = await makeHarness();
    mode = "abort";
    const controller = new AbortController();
    const pending = runDocAudit(h.deps, null, controller.signal);
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(TaskCanceledError);
    expect(docAuditFallback.get()).toBeNull();
    expect(docAuditRunning.get()).toBe(false);
  });

  it("guards reentrancy while an audit is in flight", async () => {
    const h = await makeHarness();
    let release!: (report: AuditReport) => void;
    const report = expectedReport(h, null);
    mocks.submit.mockReturnValueOnce(new Promise<AuditReport>((r) => { release = r; }));
    const first = runDocAudit(h.deps, null);
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    expect(docAuditRunning.get()).toBe(true);
    const second = await runDocAudit(h.deps, null);
    expect(second).toBeNull(); // returns workspace.docAuditReport while first is running
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    release(report);
    expect(await first).toBe(report);
    expect(docAuditRunning.get()).toBe(false);
  });

  it("builds an exact link snapshot for broken-link resolution", async () => {
    const h = await makeHarness();
    const snapshot = buildLinkSnapshot(h.notes, (t, p) => h.deps.metadata.resolveLink(t, p));
    expect(snapshot.resolved["links.md\u0000Missing Note"]).toBeNull();
    expect(snapshot.resolved["links.md\u0000Target"]).toBe("Target.md");
    // xref / include / external are intentionally not part of the snapshot.
    expect(Object.keys(snapshot.resolved).some((k) => k.includes("guide.adoc"))).toBe(false);
  });

  it("excludes link-macro from the link snapshot and matches the in-page audit", () => {
    const content = [
      "= Guide", "",
      "link:./sub/a.adoc[sub]",
      "link:/a.adoc[root]",
      "link:./sub/gone.adoc[gone]",
    ].join("\n");
    const noteFiles: Record<string, string> = {
      "docs/guide.adoc": content,
      "docs/sub/a.adoc": "= Sub\n",
      "a.adoc": "= Root\n",
    };
    const notes: AuditNoteInput[] = Object.entries(noteFiles).map(([path, body]) => ({
      path,
      content: body,
      meta: parseDocument(path, body),
    }));
    const snapshot = buildLinkSnapshot(notes, () => null);
    expect(snapshot.resolved).toEqual({});

    const allPaths = ["docs/guide.adoc", "docs/sub/a.adoc", "a.adoc"];
    const input: DocAuditWorkerInput = {
      notes,
      linkSnapshot: snapshot,
      antoraDescriptors: [],
      allPaths,
      active: null,
      config: getAuditConfig(),
    };
    const workerReport = computeDocAuditReport(input);
    const inPage = auditVault(notes, {
      resolveLink: () => null,
      antora: buildAntoraIndex([], allPaths),
      config: getAuditConfig(),
    });
    expect(normalize(workerReport)).toEqual(normalize({ ...inPage, antoraVersions: [] }));
    expect(workerReport.issues.filter((i) => i.category === "broken-link")).toEqual([]);
    const xref = workerReport.issues.filter((i) => i.category === "broken-xref");
    expect(xref).toHaveLength(1);
    expect(xref[0].message).toContain("./sub/gone.adoc");
  });

  it("runDocAuditWithFallback supports forceInPage and visible degradation", async () => {
    const h = await makeHarness();
    const input: DocAuditWorkerInput = {
      notes: h.notes,
      linkSnapshot: buildLinkSnapshot(h.notes, (t, p) => h.deps.metadata.resolveLink(t, p)),
      antoraDescriptors: h.descriptors,
      allPaths: h.allPaths,
      active: null,
      config: getAuditConfig(),
    };
    const computeInPage = vi.fn(() => expectedReport(h, null));
    const result = await runDocAuditWithFallback(input, { forceInPage: true, computeInPage });
    expect(result.degraded).toBe(true);
    expect(result.reason).toBe("forced in-page");
    expect(computeInPage).toHaveBeenCalledTimes(1);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(docAuditFallback.get()).toBe("forced in-page");
  });
});
