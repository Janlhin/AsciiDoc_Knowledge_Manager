/**
 * Issue #277 P1 — off-thread vault-wide documentation audit.
 *
 * `auditVault()` is pure CPU work over pre-read note strings and an injected
 * link resolver. The main thread reads the vault, snapshots the resolver into
 * plain data, and hands this worker only serialisable inputs. The Antora index
 * is rebuilt here from descriptors + path list using the very same pure helper
 * as the runner, so both the worker and the in-page fallback agree on report
 * fields (issues, counts, and `antoraVersions`).
 */
import { computeDocAuditReport } from "./docAuditWorkerCompute";
import type { DocAuditWorkerRequest, DocAuditWorkerResponse } from "./docAuditWorkerProtocol";

const ctx = self as unknown as {
  postMessage(message: DocAuditWorkerResponse): void;
  onmessage: ((event: MessageEvent<DocAuditWorkerRequest>) => void) | null;
};

ctx.onmessage = (event) => {
  const { id } = event.data;
  void (async () => {
    const t0 = performance.now();
    try {
      // Structured clone from postMessage already happened; compute over a
      // clone here so nothing on the worker side can mutate the request object.
      const report = computeDocAuditReport(structuredClone(event.data));
      ctx.postMessage({ id, report, computeMs: performance.now() - t0 });
    } catch (err) {
      ctx.postMessage({
        id,
        error: err instanceof Error ? err.message : String(err),
        computeMs: performance.now() - t0,
      });
    }
  })();
};

export {};
