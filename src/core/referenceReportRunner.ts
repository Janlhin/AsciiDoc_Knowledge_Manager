/**
 * T-070: runner for the independent reference-check panel (D-15 A).
 *
 * Reads the vault, parses any note whose cached metadata is stale, then hands
 * the notes to the pure `buildReferenceReport` engine. The report is published
 * to `workspace.referenceReport`; the panel reads it. This runner does NOT reuse
 * the doc-audit categories — only the shared Antora descriptor loader.
 */
import { buildAntoraIndex } from "./antora";
import { loadAntoraBaseIndex } from "@core/audit/docAuditRunner";
import { parseDocument, type MetadataIndex } from "./metadata";
import { buildReferenceReport, type ReferenceReport, type ReferenceReportNote } from "./referenceReport";
import { Store } from "./store";
import type { Vault } from "./vault";

/** One-shot running flag so a second command while scanning returns the
 *  in-flight result instead of launching a second vault scan. Session-only. */
export const referenceReportRunning = new Store<boolean>(false);

/** Metadata index revision the currently published report was computed against.
 *  Lets consumers (e.g. folder-mode graph edges) detect a stale report after
 *  notes/index changes without keeping a second copy of the report. -1 = none. */
export const referenceReportRevision = new Store<number>(-1);

/** Single-flight promise: set before the first await, cleared in `finally`. */
let inFlight: Promise<ReferenceReport> | null = null;

/** Maximum concurrent file reads / parses during one vault scan. */
const SCAN_CONCURRENCY = 4;

/** Run `fn` over `items` with a fixed worker count, preserving result order. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (true) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        out[index] = await fn(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

export interface ReferenceCheckDeps {
  vault: Vault;
  metadata: MetadataIndex;
  workspace: {
    referenceReport: Store<ReferenceReport | null>;
  };
}

/** Scan the whole vault and publish the three-state reference report. */
export async function runReferenceCheck(deps: ReferenceCheckDeps): Promise<ReferenceReport> {
  const { vault, metadata, workspace } = deps;

  // A second caller must join the scan that is already running, not start a
  // second `Promise.all` over the whole vault. The old check only returned an
  // *already published* report, so two commands during the first scan (or an
  // auto-run plus a click) could both pass the `null` check and scan twice.
  if (inFlight !== null) return inFlight;
  const current = workspace.referenceReport.get();
  if (referenceReportRunning.get() && current !== null) return current;

  referenceReportRunning.set(true);
  const scan = (async (): Promise<ReferenceReport> => {
    const files = vault.getIndexableFiles();
    const notes: ReferenceReportNote[] = await mapLimit(
      files,
      SCAN_CONCURRENCY,
      async (f) => {
        const content = await vault.read(f.path);
        // Parse what we actually read. A same-length edit (e.g. `[[Old]]` ->
        // `[[New]]`) leaves cached metadata with a matching contentLength but
        // stale links, so length alone is not a cache-identity proof.
        const meta = parseDocument(f.path, content);
        return { path: f.path, content, meta };
      },
    );

    const allPaths = vault.getFiles().map((f) => f.path);
    const descriptors = await loadAntoraBaseIndex(vault, allPaths);
    const antora = buildAntoraIndex(descriptors, allPaths);

    const report = buildReferenceReport(notes, {
      resolveByKind: (link, fromPath) => metadata.resolveByKind(link, fromPath),
      // Resolve against every vault path (attachments included); only the
      // scanned *bodies* stay limited to indexable files.
      files: allPaths,
      antora,
    });
    // Publish the revision alongside the report so folder-mode consumers know
    // whether the three-state edges still match the current index.
    referenceReportRevision.set(metadata.revision.get());
    workspace.referenceReport.set(report);
    return report;
  })();

  inFlight = scan;
  try {
    return await scan;
  } finally {
    inFlight = null;
    referenceReportRunning.set(false);
  }
}
