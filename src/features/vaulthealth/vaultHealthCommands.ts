/**
 * Issue #384 — command contribution for the vault health summary.
 *
 * Read-only: refreshes the existing reference-check + doc-audit reports (both
 * scan the vault without writing), then opens the singleton digest card which
 * derives every number from the current reports and `metadata.getGraph()`.
 */
import type { GeodeApp } from "@app/AppContext";
import { runDocAudit } from "@core/audit/docAuditRunner";
import { t } from "@core/i18n";
import { runReferenceCheck } from "@core/referenceReportRunner";
import {
  buildVaultHealthDigest,
  recordVaultHealthDigestAt,
  vaultHealthStartupHint,
  type VaultHealthDigest,
} from "@core/vaultHealth";

export type VaultHealthApp = Pick<GeodeApp, "vault" | "metadata" | "workspace" | "commands">;

/** Refresh reports read-only and record the digest timestamp for startup hints. */
export async function runVaultHealthDigest(app: VaultHealthApp): Promise<VaultHealthDigest> {
  await Promise.all([runReferenceCheck(app), runDocAudit(app)]);
  const digest = buildVaultHealthDigest({
    referenceReport: app.workspace.referenceReport.get(),
    docAuditReport: app.workspace.docAuditReport.get(),
    graphNodes: app.metadata.getGraph().nodes,
  });
  recordVaultHealthDigestAt(digest.generatedAt);
  vaultHealthStartupHint.set(null);
  return digest;
}

/** Register the `tools:vault-health-digest` command. Returns its disposer. */
export function registerVaultHealthCommands(app: VaultHealthApp): Array<() => void> {
  return [
    app.commands.register({
      id: "tools:vault-health-digest",
      name: () => t("cmd.vaultHealthDigest"),
      callback: () => {
        app.workspace.openVaultHealth();
        void runVaultHealthDigest(app);
      },
    }),
  ];
}
