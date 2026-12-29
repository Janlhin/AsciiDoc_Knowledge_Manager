/**
 * Issue #277 P1 — pure, structured-cloneable payload shared by the doc-audit
 * worker and its main-thread bridge. No functions, Vault or Workspace instances
 * ever cross the worker boundary.
 */
import type { AntoraComponent } from "@core/antora";
import type { AuditConfig, AuditNoteInput, AuditReport } from "./docAudit";

/** Session-level Antora version pin (mirrors `AntoraActiveVersion`). */
export interface DocAuditActiveVersion {
  readonly component: string;
  readonly version: string;
}

/**
 * Snapshot of `MetadataIndex.resolveLink` for every link the scan will check.
 * Key is `${fromPath}\u0000${target}`; value is the resolved vault path or null.
 * This lets the worker reproduce the exact same broken-link verdicts without
 * shipping the MetadataIndex / Vault instance into the worker.
 */
export interface DocAuditLinkSnapshot {
  readonly resolved: Readonly<Record<string, string | null>>;
}

export interface DocAuditWorkerRequest {
  id: number;
  notes: AuditNoteInput[];
  linkSnapshot: DocAuditLinkSnapshot;
  antoraDescriptors: AntoraComponent[];
  allPaths: string[];
  active: DocAuditActiveVersion | null;
  config: AuditConfig;
}

export interface DocAuditWorkerResponse {
  id: number;
  report?: AuditReport;
  error?: string;
  computeMs?: number;
}

/** Pure inputs needed to run one vault-wide audit off-thread. */
export interface DocAuditWorkerInput {
  notes: AuditNoteInput[];
  linkSnapshot: DocAuditLinkSnapshot;
  antoraDescriptors: AntoraComponent[];
  allPaths: string[];
  active: DocAuditActiveVersion | null;
  config: AuditConfig;
}
