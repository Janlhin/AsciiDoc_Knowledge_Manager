/**
 * Issue #277 P1 — bridge between the doc-audit runner and the shared WorkerPool.
 *
 * `auditVault()` is pure CPU work (366–472 ms on 1,000 notes synthetically,
 * longer on real vaults), so it belongs off the renderer thread. We reuse
 * `workerPool` (same lane reuse, priority queue, backlog cap, 30 s idle
 * reclamation and AbortSignal cancellation as `xlsx.worker.ts` / `asciidoctor.worker.ts`)
 * rather than spawning a bespoke unmanaged Worker: cancellation and tier
 * degradation are already solved there and the scan is a one-shot task.
 *
 * On Worker creation/load failure (tier C, restricted WebView, broken lane) the
 * bridge falls back to the caller's in-page `auditVault()` and publishes a
 * visible degradation reason on `docAuditFallback`, so the downgrade is never
 * silent. Intentional cancellation is never mistaken for a Worker failure.
 */
import { Store } from "@core/store";
import { TaskCanceledError, workerPool } from "@core/workers/workerPool";
import type { AuditNoteInput, AuditReport } from "./docAudit";
import type { DocAuditLinkSnapshot, DocAuditWorkerInput } from "./docAuditWorkerProtocol";

/** Non-null when the last audit had to run on the main thread; drives the UI notice. */
export const docAuditFallback = new Store<string | null>(null);

/** True once a pooled Worker lane for doc audit has actually been spawned. */
export function isDocAuditWorkerActive(): boolean {
  return workerPool.hasActiveKind("docAudit");
}

/**
 * Snapshot `MetadataIndex.resolveLink` for the links the audit can inspect.
 * `auditNote` only calls `env.resolveLink(target, fromPath)` for wikilink /
 * markdown links with the `#anchor` stripped, so the snapshot is exact while
 * staying plain JSON data (no functions, no Vault / MetadataIndex instances).
 */
export function buildLinkSnapshot(
  notes: readonly AuditNoteInput[],
  resolveLink: (target: string, fromPath: string) => string | null,
): DocAuditLinkSnapshot {
  const resolved: Record<string, string | null> = {};
  for (const note of notes) {
    for (const link of note.meta.links) {
      if (link.syntax === "include" || link.syntax === "xref" || link.syntax === "xref-short"
        || link.syntax === "link-macro") continue;
      const raw = link.target.trim();
      if (!raw || /^(?:https?:|mailto:|tel:|ftp:|data:)/i.test(raw) || raw.startsWith("#")) continue;
      const target = raw.split("#")[0].trim();
      if (!target) continue;
      const key = `${note.path}\u0000${target}`;
      if (!Object.hasOwn(resolved, key)) resolved[key] = resolveLink(target, note.path);
    }
  }
  return { resolved };
}

/** Submit the pure scan to the shared WorkerPool. */
export async function auditVaultInWorker(
  input: DocAuditWorkerInput,
  signal?: AbortSignal,
): Promise<AuditReport> {
  if (signal?.aborted) throw new TaskCanceledError();
  return workerPool.submit<AuditReport>({
    spec: {
      kind: "docAudit",
      url: new URL("./docAudit.worker.ts", import.meta.url),
      create: () => new Worker(new URL("./docAudit.worker.ts", import.meta.url), { type: "module" }),
    },
    payload: {
      notes: input.notes,
      linkSnapshot: input.linkSnapshot,
      antoraDescriptors: input.antoraDescriptors,
      allPaths: input.allPaths,
      active: input.active,
      config: input.config,
    },
    priority: "background",
    signal,
    decode: (reply) => {
      if (reply.report !== undefined && reply.report !== null && typeof reply.report === "object") {
        return reply.report as AuditReport;
      }
      throw new Error(
        typeof reply.error === "string" && reply.error !== ""
          ? reply.error
          : "Doc audit worker returned no report",
      );
    },
  });
}

export interface DocAuditFallbackOptions {
  forceInPage?: boolean;
  signal?: AbortSignal;
  /** Exact in-page `auditVault()` path (same metadata / Antora index as before). */
  computeInPage: () => AuditReport;
}

export interface DocAuditExecutionResult {
  report: AuditReport;
  /** True when the renderer thread had to run `auditVault()`. */
  degraded: boolean;
  reason?: string;
}

/** Worker-first execution with visible, never-silent in-page degradation. */
export async function runDocAuditWithFallback(
  input: DocAuditWorkerInput,
  options: DocAuditFallbackOptions,
): Promise<DocAuditExecutionResult> {
  const { forceInPage, signal, computeInPage } = options;
  if (signal?.aborted) throw new TaskCanceledError();

  if (!forceInPage) {
    try {
      const report = await auditVaultInWorker(input, signal);
      docAuditFallback.set(null);
      return { report, degraded: false };
    } catch (err) {
      if (signal?.aborted || err instanceof TaskCanceledError) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      console.warn("[doc-audit] worker unavailable, falling back to in-page scan", reason);
      docAuditFallback.set(reason);
      if (signal?.aborted) throw new TaskCanceledError();
      return { report: computeInPage(), degraded: true, reason };
    }
  }

  const reason = "forced in-page";
  docAuditFallback.set(reason);
  return { report: computeInPage(), degraded: true, reason };
}
