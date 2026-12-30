/**
 * Issue #277 P1 — pure computation executed inside `docAudit.worker.ts`.
 *
 * Kept in its own module (no `self` / no Worker globals) so unit tests can
 * drive the exact worker-side logic over the structured-cloned payload and
 * compare it field-for-field with the in-page `auditVault()` path.
 */
import { buildAntoraIndex, listComponentVersions, withActiveVersion } from "@core/antora";
import { auditVault, type AuditReport } from "./docAudit";
import type { DocAuditWorkerInput } from "./docAuditWorkerProtocol";

export function computeDocAuditReport(input: DocAuditWorkerInput): AuditReport {
  const baseAntora = buildAntoraIndex(input.antoraDescriptors, input.allPaths);
  const antora = input.active === null
    ? baseAntora
    : withActiveVersion(baseAntora, input.active.component, input.active.version);
  const report = auditVault(input.notes, {
    // Exact mirror of `metadata.resolveLink(target, fromPath)` over the links
    // `auditNote` can actually ask about.
    resolveLink: (target, fromPath) =>
      input.linkSnapshot.resolved[`${fromPath}\u0000${target}`] ?? null,
    antora,
    config: input.config,
  });
  return {
    ...report,
    antoraVersions: listComponentVersions(baseAntora),
  };
}
