/**
 * Issue #402 — differential backup chain rules (pure, no IO).
 *
 * Shape of a chain: one full baseline archive (`adkm-backup-<ts>-<uuid>.zip`)
 * followed by zero or more incremental archives whose stem ends in `-inc`
 * (`adkm-backup-<ts>-<uuid>-inc.zip`). The name is self-describing, so chain
 * membership is known from a directory listing alone — which is what prune has
 * after `listBackups`. Each incremental archive additionally embeds its
 * manifest as `adkm-manifest.json` (kind / previous / baseline / deleted) so a
 * restore can validate and replay the chain from the archive bytes alone.
 *
 * Rules pinned here:
 *  - build: link to the previous archive only while the chain is intact
 *    (previous archive + its sidecar + chain root present), otherwise fall back
 *    to a fresh full baseline with `warning: "chain-broken"`;
 *  - prune: chains are kept or deleted as whole units, oldest chain first, so a
 *    baseline is never removed while an increment that depends on it survives;
 *  - restore: resolve the chain ending at the newest selected archive, overlay
 *    increments in order and apply their delete lists; an incomplete chain
 *    degrades to standalone replay of the newest archive and reports why.
 */
import {
  isBackupFileName,
  isIncrementalBackupName,
  manifestSidecarName,
} from "./backupNames";
import { parseManifest, type BackupManifest } from "./backupManifest";

/** Member inside an incremental archive holding its chain manifest. */
export const MANIFEST_MEMBER = "adkm-manifest.json";

/* --------------------------------- build --------------------------------- */

export interface ChainModeInput {
  /** Whether the incremental setting is on for this run. */
  enabled: boolean;
  /** Previous run's archive name + manifest (the stored diff baseline). */
  previous: { archive: string; manifest: BackupManifest } | null;
  /** Names currently present in the backup folder (archives + sidecars). */
  listed: string[];
}

export interface ChainModeDecision {
  kind: "full" | "incremental";
  /** Set when incremental was requested but the chain could not be extended. */
  warning: "chain-broken" | null;
  /** Archive this run links to; null for a fresh chain root. */
  previous: string | null;
  /** Chain root archive name; null for a fresh chain root. */
  baseline: string | null;
}

function hasArchiveWithSidecar(listed: Set<string>, archive: string): boolean {
  return listed.has(archive) && listed.has(manifestSidecarName(archive));
}

/**
 * Decide whether this run extends the existing chain or starts a new full
 * baseline. A missing previous archive, a missing sidecar, or a missing chain
 * root means the chain is broken: back up in full and say so.
 */
export function decideChainMode(input: ChainModeInput): ChainModeDecision {
  const fresh: ChainModeDecision = { kind: "full", warning: null, previous: null, baseline: null };
  if (!input.enabled || input.previous === null) return fresh;
  const { archive, manifest } = input.previous;
  const listed = new Set(input.listed);
  const broken: ChainModeDecision = { kind: "full", warning: "chain-broken", previous: null, baseline: null };

  if (!hasArchiveWithSidecar(listed, archive)) return broken;
  if (manifest.kind === "full") {
    return { kind: "incremental", warning: null, previous: archive, baseline: archive };
  }
  const root = manifest.baseline;
  if (root === null || root === archive || !hasArchiveWithSidecar(listed, root)) return broken;
  return { kind: "incremental", warning: null, previous: archive, baseline: root };
}

/* --------------------------------- names --------------------------------- */

/**
 * Group archive names into chains, oldest first. Every non-incremental archive
 * starts a new chain; `-inc` archives join the chain before them (a leading
 * run of `-inc` names with no baseline forms its own broken group so prune can
 * still remove it as a unit).
 */
export function groupBackupChains(names: string[]): string[][] {
  const archives = names.filter(isBackupFileName).sort();
  const groups: string[][] = [];
  for (const name of archives) {
    if (isIncrementalBackupName(name) && groups.length > 0) {
      groups[groups.length - 1]!.push(name);
    } else {
      groups.push([name]);
    }
  }
  return groups;
}

/* --------------------------------- replay -------------------------------- */

export type ChainBreakReason = "missing-baseline" | "missing-link" | "corrupt-manifest";

/** Minimal opened-archive shape needed for replay (structurally a RestoreArchive). */
export interface ReplayArchive {
  relPaths: string[];
  readEntry(relPath: string): Promise<Uint8Array>;
}

/** One opened archive plus its embedded chain manifest (null for legacy full archives). */
export interface OpenedChainMember extends ReplayArchive {
  name: string;
  manifest: BackupManifest | null;
}

export interface ChainReplayPlan {
  /** Newest selected archive — the state the replay reconstructs. */
  target: string;
  /** Archive names to apply, oldest first. `[target]` when the chain is broken. */
  chain: string[];
  /** Non-null when the chain was incomplete and replay fell back to `[target]`. */
  broken: ChainBreakReason | null;
}

/** Read the chain manifest embedded in an opened archive; null when absent or corrupt. */
export async function readArchiveManifest(archive: ReplayArchive): Promise<BackupManifest | null> {
  if (!archive.relPaths.includes(MANIFEST_MEMBER)) return null;
  try {
    const bytes = await archive.readEntry(MANIFEST_MEMBER);
    return parseManifest(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function validateChain(chain: string[], byName: Map<string, OpenedChainMember>): ChainBreakReason | null {
  const baseline = byName.get(chain[0]!);
  if (!baseline) return "missing-baseline";
  if (isIncrementalBackupName(baseline.name)) return "missing-baseline";
  if (baseline.manifest !== null && baseline.manifest.kind === "incremental") return "corrupt-manifest";
  for (let i = 1; i < chain.length; i += 1) {
    const current = byName.get(chain[i]!)!;
    const manifest = current.manifest;
    if (manifest === null || manifest.kind !== "incremental") return "corrupt-manifest";
    if (manifest.previous !== chain[i - 1] || manifest.baseline !== chain[0]) return "missing-link";
  }
  return null;
}

/**
 * Resolve which archives to apply to restore the newest selected archive.
 * Older selected archives are the chain partners the user picked along with
 * it; the target is always the newest by name (the name carries the time).
 */
export function resolveChainReplay(members: OpenedChainMember[]): ChainReplayPlan {
  if (members.length === 0) throw new Error("no archives selected for replay");
  const byName = new Map(members.map((m) => [m.name, m]));
  const groups = groupBackupChains([...byName.keys()]);
  const group = groups[groups.length - 1]!;
  const target = group[group.length - 1]!;
  const candidate = group.slice(0, group.indexOf(target) + 1);
  const broken = validateChain(candidate, byName);
  if (broken !== null) return { target, chain: [target], broken };
  return { target, chain: candidate, broken: null };
}

/**
 * Combine the archives of `chain` (oldest first) into one restore handle:
 * baseline entries first, each increment overlays its added/modified files,
 * then its delete list removes paths. Reads stay lazy — `readEntry` resolves to
 * the newest archive that wrote the path.
 */
export async function replayChain(members: OpenedChainMember[], chain: string[]): Promise<ReplayArchive> {
  const byName = new Map(members.map((m) => [m.name, m]));
  const source = new Map<string, OpenedChainMember>();
  const order: string[] = [];
  for (const name of chain) {
    const member = byName.get(name);
    if (!member) continue;
    // Only incremental archives embed chain metadata; a legacy full archive
    // may legitimately back up a user file that happens to share the name.
    const metadataMember = member.manifest?.kind === "incremental" ? MANIFEST_MEMBER : null;
    for (const rel of member.relPaths) {
      if (rel === metadataMember) continue;
      if (!source.has(rel)) order.push(rel);
      source.set(rel, member);
    }
    for (const removed of member.manifest?.deleted ?? []) {
      source.delete(removed);
    }
  }
  const relPaths = order.filter((p) => source.has(p)).sort();
  return {
    relPaths,
    async readEntry(relPath: string): Promise<Uint8Array> {
      const writer = source.get(relPath);
      if (!writer) throw new Error(`restore entry not found: ${relPath}`);
      return writer.readEntry(relPath);
    },
  };
}
