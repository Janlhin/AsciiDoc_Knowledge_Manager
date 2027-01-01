/**
 * T-057 / D-026 — optional OFF-DISK backup ("分盘备份", and the shortest honest
 * path to "cloud": point the target at a folder your cloud client already syncs).
 *
 * Shape of the feature: the user picks ONE directory (another disk, a network
 * share, or e.g. `OneDrive\ADKM`); each run writes a timestamped ZIP there —
 * vault documents + the `.obsidian` config tree (bookmarks, workspaces, snapshots)
 * — and old archives are pruned to `keep`.
 *
 * Deliberate non-goals: no sync engine, no merge, no conflict resolution, no
 * background daemon, and no silent writes anywhere the user did not choose.
 * A ZIP per run is atomic (temp + rename), trivially pruned by name, and can be
 * copied further by any tool afterwards.
 *
 * Path safety (R-01): the renderer never passes an absolute write/delete/restore
 * target to the backend. Folders are chosen through backend-native dialogs and
 * handed back as opaque tokens; list/delete/export/restore only resolve those
 * tokens inside the approved directory. The target may never be the vault or
 * anything inside it (that would recurse and grow the vault with its own
 * backups); only files matching the app's own `adkm-backup-*` contract (`.zip`,
 * `.adkmenc`, `.manifest.json`) are ever listed or deleted, and that guard is
 * enforced in Rust as well.
 */
import JSZip from "jszip";
import { isEditableTextPath } from "../attachments";
import { Store } from "../store";
import { decideChainMode, groupBackupChains, MANIFEST_MEMBER } from "./backupChain";
import { normalizeSchedule } from "./backupSchedule";
import type { BackupSchedule } from "./backupSchedule";
import { decryptArchive, encryptArchive, isEncryptedArchive } from "./backupCrypto";
import {
  buildManifest,
  parseManifest,
  serializeManifest,
  type BackupDiff,
  type BackupManifest,
} from "./backupManifest";
import {
  BACKUP_PREFIX,
  BACKUP_SUFFIX,
  ENCRYPTED_SUFFIX,
  backupFileName,
  isBackupFileName,
  isBackupSidecarName,
  manifestSidecarName,
  SIDECAR_SUFFIX,
} from "./backupNames";
import { restoreSelectedEntries } from "./restorePlan";
import type { RestoreInspectIO } from "./restorePlan";
import type { Vault } from "../vault";

// The name contract lives in `backupNames.ts` (a leaf module shared with the
// chain rules); re-exported here so existing `@core/backup` imports keep working.
export {
  BACKUP_PREFIX,
  BACKUP_SUFFIX,
  ENCRYPTED_SUFFIX,
  SIDECAR_SUFFIX,
  backupFileName,
  isBackupFileName,
  manifestSidecarName,
};

const STORAGE_KEY = "adkm.backup";
const DEFAULT_KEEP = 10;

export type BackupFrequency = "daily" | "weekly";

export interface BackupSettings {
  /** Display path of the last approved backup folder (for the UI only). */
  dir: string | null;
  /** Backend-issued grant token for that folder; session-scoped. */
  dirToken: string | null;
  keep: number;
  lastAt: number | null;
  lastName: string | null;
  schedule: BackupSchedule;
}

function readInitial(): BackupSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<BackupSettings>;
      return {
        dir: typeof p.dir === "string" && p.dir !== "" ? p.dir : null,
        dirToken: typeof p.dirToken === "string" && p.dirToken !== "" ? p.dirToken : null,
        keep: typeof p.keep === "number" && p.keep > 0 ? Math.min(p.keep, 100) : DEFAULT_KEEP,
        lastAt: typeof p.lastAt === "number" ? p.lastAt : null,
        lastName: typeof p.lastName === "string" ? p.lastName : null,
        schedule: normalizeSchedule(p.schedule),
      };
    }
  } catch {
    /* corrupt settings → defaults; never block startup */
  }
  return {
    dir: null,
    dirToken: null,
    keep: DEFAULT_KEEP,
    lastAt: null,
    lastName: null,
    schedule: normalizeSchedule(null),
  };
}

export const backupSettings = new Store<BackupSettings>(readInitial());

export function saveBackupSettings(next: BackupSettings): void {
  backupSettings.set(next);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage full / blocked — the in-memory value still drives this session */
  }
}

/** Issue #402: localStorage key of the differential-backup-chain switch. */
export const INCREMENTAL_KEY = "geode.backupIncremental";

function readIncrementalInitial(): boolean {
  try {
    return localStorage.getItem(INCREMENTAL_KEY) === "true";
  } catch {
    return false;
  }
}

/** `geode.backupIncremental` — off by default; every archive is a full snapshot until turned on. */
export const backupIncremental = new Store<boolean>(readIncrementalInitial());

export function saveBackupIncremental(enabled: boolean): void {
  backupIncremental.set(enabled);
  try {
    localStorage.setItem(INCREMENTAL_KEY, enabled ? "true" : "false");
  } catch {
    /* storage full / blocked — the in-memory value still drives this session */
  }
}

/** Issue #405 (settings batch 2): full baseline + incremental chain backups.
 *  Default OFF = the historical full-archive behaviour. The chain engine and
 *  archive read-back verification are tracked by the differential-backup
 *  feature issue; these stores are the setting skeletons. */
const BACKUP_INCREMENTAL_KEY = "geode.backupIncremental";
const BACKUP_VERIFY_ZIP_KEY = "geode.backupVerifyZip";
function readBackupFlag(key: string, fallback: boolean): boolean {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
    return fallback;
function persistBackupFlag(key: string, value: boolean): void {
    localStorage.setItem(key, String(value));
    /* storage unavailable — session-only */
export const backupIncremental = new Store<boolean>(readBackupFlag(BACKUP_INCREMENTAL_KEY, false));
export function setBackupIncremental(on: boolean): void {
  backupIncremental.set(on);
  persistBackupFlag(BACKUP_INCREMENTAL_KEY, on);
/** Read the written archive back and verify entry count + CRC after writing
 *  (guards against silent truncation). Default OFF = prior behaviour. */
export const backupVerifyZip = new Store<boolean>(readBackupFlag(BACKUP_VERIFY_ZIP_KEY, false));
export function setBackupVerifyZip(on: boolean): void {
  backupVerifyZip.set(on);
  persistBackupFlag(BACKUP_VERIFY_ZIP_KEY, on);
const BASELINE_KEY = "adkm.backup.baseline";

/** Last successful backup's baseline manifest; null on a fresh or corrupt store. */
function loadBaseline(): BackupManifest | null {
  try {
    const raw = localStorage.getItem(BASELINE_KEY);
    return raw === null ? null : parseManifest(raw);
  } catch {
    return null;
  }
}

function saveBaseline(manifest: BackupManifest): void {
  try {
    localStorage.setItem(BASELINE_KEY, serializeManifest(manifest));
  } catch {
    /* storage full / blocked — this session still uses the in-memory value */
  }
}

/** Snapshots for the change-detection baseline: path → mtime + size. */
function currentSnapshots(vault: Vault): { path: string; mtime: number; size: number }[] {
  return vault
    .getFiles()
    .filter((f) => isBackedUpPath(f.path))
    .map((f) => ({ path: f.path, mtime: f.mtime ?? 0, size: f.size ?? 0 }));
}

/* ------------------------------- pure rules ------------------------------ */

async function writeManifestSidecar(
  io: BackupIO,
  dirToken: string,
  archiveName: string,
  manifest: BackupManifest,
): Promise<void> {
  const body = new TextEncoder().encode(serializeManifest(manifest));
  await io.writeBinary(dirToken, manifestSidecarName(archiveName), body);
}

/** Accept `C:\x`, `C:/x`, `\\server\share`, `/home/x`; reject plain relative names. */
export function isAbsoluteDir(dir: string): boolean {
  const d = dir.trim();
  if (d === "") return false;
  if (/^[a-zA-Z]:[\\/]/.test(d)) return true;
  if (d.startsWith("\\\\") || d.startsWith("//")) return true;
  return d.startsWith("/");
}

/** Lower-case, "/"-separated, SEGMENT-normalised with an explicit namespace
 *  prefix (`win:c/`, `unc:/`, `posix:/`): "." is dropped and ".." pops the
 *  previous segment, so `C:/vault/../vault/sub` cannot pass a containment check
 *  against `C:/vault`, and `C:/..` stays at the C: root instead of leaking into
 *  the POSIX namespace. */
function normalizeDir(dir: string): string {
  let rest = dir.trim().replace(/\\/g, "/");
  let prefix: string;
  const drive = /^([a-zA-Z]):/.exec(rest);
  if (drive) {
    prefix = `win:${drive[1].toLowerCase()}`;
    rest = rest.slice(2);
  } else if (rest.startsWith("//")) {
    prefix = "unc:";
  } else {
    prefix = "posix:";
  }
  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part.toLowerCase());
  }
  return `${prefix}/${out.join("/")}`;
}

/** Segment-level containment: roots (`posix:/`, `win:c/`, `unc:/`) contain
 *  every path in their own namespace, and `.../home` never matches `.../home2`. */
function isWithinDir(child: string, parent: string): boolean {
  const c = child.split("/").filter(Boolean);
  const p = parent.split("/").filter(Boolean);
  if (c[0] !== p[0]) return false;
  return c.length >= p.length && p.every((seg, i) => c[i] === seg);
}

/**
 * The target must be absolute and must NOT be the vault or inside it — writing
 * backups into the backed-up folder would both recurse and inflate the vault.
 * A folder NEXT TO the vault on the same disk is allowed (user's call; it still
 * protects against "deleted the vault folder" even if not against disk death).
 */
export function checkBackupDir(dir: string, vaultPath: string | null): { ok: boolean; reason?: "empty" | "relative" | "inside-vault" } {
  if (dir.trim() === "") return { ok: false, reason: "empty" };
  if (!isAbsoluteDir(dir)) return { ok: false, reason: "relative" };
  if (vaultPath !== null && isWithinDir(normalizeDir(dir), normalizeDir(vaultPath))) {
    return { ok: false, reason: "inside-vault" };
  }
  return { ok: true };
}

/**
 * Names to delete so that at most `keep` archives (`.zip` and `.adkmenc` alike)
 * remain. Issue #402: an incremental chain is a unit — a full baseline plus the
 * `-inc` archives that follow it. Prune drops whole chains, oldest first, and
 * always keeps the newest chain complete, so a baseline is never deleted while
 * an increment depending on it survives (the newest chain may therefore exceed
 * `keep`). Without increments every archive is its own chain, which keeps the
 * historical "oldest first down to keep" behaviour. Each pruned archive's
 * `.manifest.json` sidecar is deleted along with it, as are orphaned sidecars
 * left by earlier runs. Only names present in `names` are returned, so a delete
 * never targets a missing file.
 */
export function planPrune(names: string[], keep: number): string[] {
  const present = new Set(names);
  const archives = names.filter(isBackupFileName).sort();
  const chains = groupBackupChains(archives);
  const limit = Math.max(1, keep);
  let firstKept = 0;
  let remaining = archives.length;
  while (chains.length - firstKept > 1 && remaining > limit) {
    remaining -= chains[firstKept]!.length;
    firstKept += 1;
  }
  const kept = new Set(chains.slice(firstKept).flat());
  const doomed = archives.filter((archive) => !kept.has(archive));
  const deletions = new Set<string>(doomed);
  for (const old of doomed) {
    const sidecar = manifestSidecarName(old);
    if (present.has(sidecar)) deletions.add(sidecar);
  }
  for (const name of names) {
    if (!isBackupSidecarName(name)) continue;
    const base = name.slice(0, -SIDECAR_SUFFIX.length);
    const hasArchive = present.has(`${base}${BACKUP_SUFFIX}`) || present.has(`${base}${ENCRYPTED_SUFFIX}`);
    if (!hasArchive) deletions.add(name);
  }
  return [...deletions].sort();
}

/** Which vault files go into the archive. `.trash/` and dot-directories are out:
 *  the former is a deletion-recovery aid that can be large, the latter holds
 *  machine state (`.git`, plugin caches) or is added explicitly (`.obsidian`). */
export function isBackedUpPath(path: string): boolean {
  const segs = path.split("/");
  if (segs[0] === ".trash") return false;
  return !segs.some((s) => s.startsWith("."));
}

export interface BackupPlan {
  text: string[];
  binary: string[];
}

export function planBackup(paths: string[]): BackupPlan {
  const plan: BackupPlan = { text: [], binary: [] };
  for (const path of paths) {
    if (!isBackedUpPath(path)) continue;
    if (isEditableTextPath(path)) plan.text.push(path);
    else plan.binary.push(path);
  }
  plan.text.sort();
  plan.binary.sort();
  return plan;
}

/* ------------------------------ orchestration ---------------------------- */

/** Everything outside the vault that backup needs, injected so unit tests can
 *  exercise the whole flow without Tauri. Targets are backend-issued tokens +
 *  archive names, never absolute paths. */
export interface BackupIO {
  writeBinary: (dirToken: string, name: string, bytes: Uint8Array) => Promise<void>;
  listBackups: (dirToken: string) => Promise<string[]>;
  deleteBackup: (dirToken: string, name: string) => Promise<void>;
}

/** An opaque backend grant for an approved folder: token for later calls,
 *  display path for the settings UI. */
export interface BackupDirGrant {
  token: string;
  dir: string;
}

/** Every file under `<vault>/.obsidian/`, recursively, as `relPath → content`. */
async function collectConfig(vault: Vault): Promise<Record<string, string | Uint8Array>> {
  const out: Record<string, string | Uint8Array> = {};
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await vault.adapter.listConfigDir(rel);
    } catch {
      return; // a vault without a config dir still backs up its documents
    }
    for (const entry of entries) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDir) {
        await walk(child);
        continue;
      }
      // rejected = not text (a theme font, .DS_Store): keep its bytes
      const raw = await vault.adapter
        .readConfig(child)
        .catch(() => vault.adapter.readBinary(`.obsidian/${child}`));
      if (raw !== null) out[child] = raw;
    }
  };
  await walk("");
  return out;
}

export type BackupResult =
  | {
      ok: true;
      name: string;
      documents: number;
      configFiles: number;
      pruned: string[];
      diff: BackupDiff;
      /** Issue #402: true when the archive holds only a chain's added/modified files. */
      incremental: boolean;
      /** Set when incremental was requested but the chain was broken: a full baseline was written instead. */
      warning?: "chain-broken";
    }
  | { ok: false; reason: "no-dir" | "empty" | "relative" | "inside-vault" | "busy" | "io"; message?: string };

export interface BackupRunOptions {
  dir: string | null;
  dirToken: string | null;
  keep: number;
  now: number;
  /** Overrides the persisted `geode.backupIncremental` switch for this run. */
  incremental?: boolean;
}

/**
 * Build and write one archive. Never throws: a failure comes back as `{ok:false}`
 * so callers can surface it instead of dying in a promise.
 */
let backupRunning = false;

export async function runBackup(
  vault: Vault,
  io: BackupIO,
  opts: BackupRunOptions,
): Promise<BackupResult> {
  if (backupRunning) return { ok: false, reason: "busy", message: "A backup is already running" };
  backupRunning = true;
  try { return await runBackupOnce(vault, io, opts); }
  finally { backupRunning = false; }
}

interface PreparedBackup {
  name: string;
  zip: JSZip;
  plan: BackupPlan;
  config: Record<string, string | Uint8Array>;
  manifest: BackupManifest;
  diff: BackupDiff;
  incremental: boolean;
  warning: "chain-broken" | null;
}

/**
 * Decide full vs incremental, build the manifest and fill the ZIP (not yet
 * compressed). Legacy runs (switch off) behave exactly as before. With the
 * switch on, the first run is a full chain root; later runs pack only the
 * added/modified documents plus the config tree and embed their manifest.
 */
async function prepareBackup(
  vault: Vault,
  io: BackupIO,
  opts: { dirToken: string; now: number; incremental?: boolean },
  suffix: string,
): Promise<PreparedBackup> {
  const requested = opts.incremental ?? backupIncremental.get();
  const prevManifest = loadBaseline();
  const prevArchive = backupSettings.get().lastName;
  const previous = prevManifest !== null && prevArchive !== null
    ? { archive: prevArchive, manifest: prevManifest }
    : null;
  // Only an incremental request needs the folder listing up front, to prove
  // the chain it would extend is still intact. Legacy runs stay list-free until
  // after a successful write.
  const listed = requested && previous !== null ? await io.listBackups(opts.dirToken) : [];
  const decision = decideChainMode({ enabled: requested, previous, listed });
  const incremental = decision.kind === "incremental";
  const name = backupFileName(opts.now).replace(
    /\.zip$/,
    `-${crypto.randomUUID()}${incremental ? "-inc" : ""}${suffix}`,
  );

  const snapshots = currentSnapshots(vault);
  // Legacy mode keeps linking `previous` to the last archive, as before. Chain
  // mode links only incremental links; a chain root starts with `previous: null`.
  const previousLink = requested ? decision.previous : prevArchive;
  const { manifest: baseManifest, diff } = buildManifest(snapshots, prevManifest, opts.now, previousLink, {
    kind: decision.kind,
    baseline: incremental ? decision.baseline : requested ? name : null,
  });
  const manifest: BackupManifest = incremental ? { ...baseManifest, deleted: diff.removed } : baseManifest;

  const changed = incremental ? new Set([...diff.added, ...diff.modified]) : null;
  const plan = planBackup(
    vault.getFiles().map((f) => f.path).filter((path) => changed === null || changed.has(path)),
  );
  const zip = new JSZip();
  for (const path of plan.text) {
    // read() changes line endings and rejects non-UTF-8 text, but takes larger files
    zip.file(path, await vault.readBinary(path).catch(() => vault.read(path)));
  }
  for (const path of plan.binary) {
    zip.file(path, await vault.readBinary(path));
  }
  const config = await collectConfig(vault);
  for (const [rel, content] of Object.entries(config)) {
    zip.file(`.obsidian/${rel}`, content);
  }
  if (incremental) {
    // Self-describing link: restore reads this member to validate and replay the chain.
    zip.file(MANIFEST_MEMBER, serializeManifest(manifest));
  }
  return { name, zip, plan, config, manifest, diff, incremental, warning: decision.warning };
}

/**
 * Shared retention step for plain and encrypted backups. The listing may not
 * yet include the archive (and its sidecar) we just wrote, so add them when
 * absent; never list a name twice or `keep` would prune one archive too many.
 * Returns the pruned archive names (sidecars are deleted but not counted here).
 */
async function pruneBackups(
  io: BackupIO,
  dirToken: string,
  writtenName: string,
  keep: number,
): Promise<string[]> {
  const listed = await io.listBackups(dirToken);
  const names = [...listed];
  for (const fresh of [writtenName, manifestSidecarName(writtenName)]) {
    if (!names.includes(fresh)) names.push(fresh);
  }
  const deletions = planPrune(names, keep);
  for (const old of deletions) {
    await io.deleteBackup(dirToken, old);
  }
  return deletions.filter(isBackupFileName);
}

async function runBackupOnce(
  vault: Vault,
  io: BackupIO,
  opts: BackupRunOptions,
): Promise<BackupResult> {
  const { dir, dirToken } = opts;
  if (dir === null || dirToken === null) return { ok: false, reason: "no-dir" };
  const check = checkBackupDir(dir, vault.getVaultPath());
  if (!check.ok) return { ok: false, reason: check.reason ?? "io" };

  try {
    const prepared = await prepareBackup(vault, io, {
      dirToken,
      now: opts.now,
      incremental: opts.incremental,
    }, ".zip");
    const bytes = await prepared.zip.generateAsync({ type: "uint8array" });
    await io.writeBinary(dirToken, prepared.name, bytes);
    await writeManifestSidecar(io, dirToken, prepared.name, prepared.manifest);

    const pruned = await pruneBackups(io, dirToken, prepared.name, opts.keep);

    saveBackupSettings({ ...backupSettings.get(), dir, dirToken, keep: opts.keep, lastAt: opts.now, lastName: prepared.name });
    saveBaseline(prepared.manifest);
    return {
      ok: true,
      name: prepared.name,
      documents: prepared.plan.text.length + prepared.plan.binary.length,
      configFiles: Object.keys(prepared.config).length,
      pruned,
      diff: prepared.diff,
      incremental: prepared.incremental,
      ...(prepared.warning !== null ? { warning: prepared.warning } : {}),
    };
  } catch (err) {
    return { ok: false, reason: "io", message: err instanceof Error ? err.message : String(err) };
  }
}

export interface EncryptCredential {
  password: string;
  recoveryCode: string;
}

/**
 * Build the same archive, encrypt it with AES-GCM, and write the envelope.
 * The password and recovery code live only for this call; neither is persisted.
 */
export async function runEncryptedBackup(
  vault: Vault,
  io: BackupIO,
  opts: BackupRunOptions,
  credential: EncryptCredential,
): Promise<BackupResult> {
  if (backupRunning) return { ok: false, reason: "busy", message: "A backup is already running" };
  backupRunning = true;
  try {
    const { dir, dirToken } = opts;
    if (dir === null || dirToken === null) return { ok: false, reason: "no-dir" };
    const check = checkBackupDir(dir, vault.getVaultPath());
    if (!check.ok) return { ok: false, reason: check.reason ?? "io" };

    const prepared = await prepareBackup(vault, io, {
      dirToken,
      now: opts.now,
      incremental: opts.incremental,
    }, ENCRYPTED_SUFFIX);
    const plain = await prepared.zip.generateAsync({ type: "uint8array" });
    const envelope = await encryptArchive(plain, credential.password, credential.recoveryCode);
    await io.writeBinary(dirToken, prepared.name, envelope);
    await writeManifestSidecar(io, dirToken, prepared.name, prepared.manifest);
    const pruned = await pruneBackups(io, dirToken, prepared.name, opts.keep);

    saveBackupSettings({ ...backupSettings.get(), dir, dirToken, keep: opts.keep, lastAt: opts.now, lastName: prepared.name });
    saveBaseline(prepared.manifest);
    return {
      ok: true,
      name: prepared.name,
      documents: prepared.plan.text.length + prepared.plan.binary.length,
      configFiles: Object.keys(prepared.config).length,
      pruned,
      diff: prepared.diff,
      incremental: prepared.incremental,
      ...(prepared.warning !== null ? { warning: prepared.warning } : {}),
    };
  } catch (err) {
    return { ok: false, reason: "io", message: err instanceof Error ? err.message : String(err) };
  } finally {
    backupRunning = false;
  }
}

/* --------------------------------- restore ------------------------------- */

/**
 * An opened restore archive: entry names are known up front, but bytes are read
 * lazily one at a time. The renderer therefore keeps only the raw ZIP bytes
 * plus a single largest entry in memory; the old `Promise.all` path used to
 * materialize every decompressed entry at once.
 */
export interface RestoreArchive {
  relPaths: string[];
  readEntry(relPath: string): Promise<Uint8Array>;
}

/** Pre-write conflict probe result (mirrors the Rust `RestoreProbe` shape). */
export interface RestoreProbe {
  conflicts: string[];
  conflictCount: number;
  newCount: number;
}

/** End-of-restore tally. */
export interface RestoreSummary {
  written: number;
  skipped: number;
  /** Existing files replaced after explicit approval (#401); 0 when absent. */
  overwritten?: number;
  /** Target-side folder holding pre-overwrite copies (#401), when any overwrite happened. */
  undoDir?: string | null;
}

/** Per-entry write outcome: create-only, replaced (approved overwrite), or skipped. */
export type RestoreWriteStatus = "written" | "skipped" | "overwritten";

/** Per-file write back-end for restore; injected so the flow is testable without Tauri. */
export interface RestoreIO {
  probe: (session: string, relPaths: string[]) => Promise<RestoreProbe>;
  /** Native gate; `overwriteCount` is the number of existing files the user approved replacing. */
  confirm: (session: string, total: number, overwriteCount?: number) => Promise<boolean>;
  /** `overwrite` must be true only for conflicts the user explicitly approved (#401). */
  writeRestoredFile: (session: string, relPath: string, bytes: Uint8Array, overwrite?: boolean) => Promise<RestoreWriteStatus>;
  finish: (session: string) => Promise<RestoreSummary>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Decrypt (when encrypted) and open an archive for streaming restore. Only the
 * entry names are listed; `readEntry` decompresses one entry on demand, so the
 * pre-confirmation phase never allocates extracted bytes. A plain, unencrypted
 * archive passes straight through, so older backups still restore through the
 * same path.
 */
export async function openRestoreArchive(
  envelope: Uint8Array,
  credential: { password?: string; recoveryCode?: string },
): Promise<RestoreArchive> {
  const plain = isEncryptedArchive(envelope) ? await decryptArchive(envelope, credential) : envelope;
  const zip = await JSZip.loadAsync(plain);
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  return {
    relPaths: entries.map((entry) => entry.name),
    async readEntry(relPath: string): Promise<Uint8Array> {
      const entry = byName.get(relPath);
      if (!entry) throw new Error(`restore entry not found: ${relPath}`);
      return entry.async("uint8array");
    },
  };
}

/**
 * Read entries one at a time and write them into a confirmed restore session,
 * returning the tally. Conflict probe and the native confirmation gate run
 * before this call. This is the all-files, create-only default; the selective
 * restore (#401) goes through `restoreSelectedEntries`.
 */
export async function restoreEntries(
  session: string,
  archive: RestoreArchive,
  io: RestoreIO,
): Promise<RestoreSummary> {
  return restoreSelectedEntries(session, archive, io, { paths: archive.relPaths, overwrite: [] });
}

/** Desktop restore back-end. Each entry is confined under the session target. */
export function tauriRestoreIO(): RestoreIO & RestoreInspectIO {
  const invoke = async <T>(cmd: string, args: Record<string, unknown>): Promise<T> => {
    const { invoke: call } = await import("@tauri-apps/api/core");
    return call<T>(cmd, args);
  };
  return {
    async probe(session, relPaths) {
      return invoke<RestoreProbe>("restore_probe", { session, relPaths });
    },
    async confirm(session, total, overwriteCount) {
      return invoke<boolean>("restore_confirm", {
        session,
        total,
        overwriteCount: overwriteCount ?? 0,
      });
    },
    async writeRestoredFile(session, relPath, bytes, overwrite) {
      const res = await invoke<{ status: string }>("restore_write_file", {
        session,
        relPath,
        data: bytesToBase64(bytes),
        overwrite: overwrite === true,
      });
      if (res.status === "skipped") return "skipped";
      return res.status === "overwritten" ? "overwritten" : "written";
    },
    async finish(session) {
      return invoke<RestoreSummary>("restore_finish", { session });
    },
    async readExisting(session, relPath, maxBytes) {
      const res = await invoke<{ exists: boolean; size: number; data: string | null }>(
        "restore_read_existing",
        { session, relPath, maxBytes },
      );
      return {
        exists: res.exists,
        size: res.size,
        bytes: res.data === null ? null : base64ToBytes(res.data),
      };
    },
  };
}

/* --------------------------------- Tauri --------------------------------- */

/** Desktop IO. Loaded lazily so the browser build never pulls Tauri in. */
export function tauriBackupIO(): BackupIO {
  const invoke = async <T>(cmd: string, args: Record<string, unknown>): Promise<T> => {
    const { invoke: call } = await import("@tauri-apps/api/core");
    return call<T>(cmd, args);
  };
  return {
    writeBinary: async (dirToken, name, bytes) => {
      // A whole-vault archive can be hundreds of MB. A single base64 argument of
      // that size silently produced a 0-byte file in the real app (measured with
      // a 440 MB fixture), so stream it in bounded chunks and append in Rust.
      const session = await invoke<string>("export_begin_binary", {
        dirToken,
        suggestedName: name,
        expectedBytes: bytes.length,
      });
      try {
        const CHUNK = 4 * 1024 * 1024;
        for (let offset = 0; offset < bytes.length; offset += CHUNK) {
          const end = Math.min(bytes.length, offset + CHUNK);
          let binary = "";
          for (let i = offset; i < end; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, end)));
          }
          await invoke<void>("export_append_binary", {
            session,
            data: btoa(binary),
          });
        }
        await invoke<void>("export_finish_binary", { session });
      } catch (err) {
        try { await invoke<void>("export_abort_binary", { session }); } catch { /* preserve original export error */ }
        throw err;
      }
    },
    listBackups: (dirToken) => invoke<string[]>("export_list_backups", { dirToken }),
    deleteBackup: (dirToken, name) => invoke<void>("export_delete_backup", { dirToken, name }),
  };
}

/** Native "pick a backup folder" dialog. Returns null when cancelled / not on
 *  desktop; the backend records the picked folder and returns an opaque token.
 *  null also means "not granted" or an IPC/backend call failure; failures are
 *  logged here, while plain user cancellations are not. */
export async function pickBackupDir(current: string | null): Promise<BackupDirGrant | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const grant = await invoke<BackupDirGrant | null>("export_pick_backup_dir", {
      current: current ?? undefined,
    });
    return grant === null ? null : grant;
  } catch (err) {
    console.error("[backup] pickBackupDir failed", err);
    return null;
  }
}

/** Re-issue a grant for a folder approved in an earlier session. Returns null
 *  when the stored folder was never approved through a native dialog (the UI
 *  must ask the user to pick again). null also means "not granted" or an
 *  IPC/backend call failure; failures are logged here, while plain user
 *  cancellations are not. */
export async function resolveBackupDir(dir: string): Promise<BackupDirGrant | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const grant = await invoke<BackupDirGrant | null>("export_resolve_backup_dir", { dir });
    return grant === null ? null : grant;
  } catch (err) {
    console.error("[backup] resolveBackupDir failed", err);
    return null;
  }
}

/** Native "pick restore target folder" dialog. Returns null when cancelled.
 *  null also means "not granted" or an IPC/backend call failure; failures are
 *  logged here, while plain user cancellations are not. */
export async function restorePickDir(current: string | null): Promise<BackupDirGrant | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const grant = await invoke<BackupDirGrant | null>("restore_pick_dir", {
      current: current ?? undefined,
    });
    return grant === null ? null : grant;
  } catch (err) {
    console.error("[backup] restorePickDir failed", err);
    return null;
  }
}
