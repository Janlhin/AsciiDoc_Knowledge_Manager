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
import { restoreSelectedEntries } from "./restorePlan";
import type { RestoreInspectIO } from "./restorePlan";
import type { Vault } from "../vault";

const STORAGE_KEY = "adkm.backup";
export const BACKUP_PREFIX = "adkm-backup-";
export const BACKUP_SUFFIX = ".zip";
/** Encrypted envelope suffix; these envelopes are encrypted archives to prune. */
export const ENCRYPTED_SUFFIX = ".adkmenc";
export const SIDECAR_SUFFIX = ".manifest.json";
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

/** `adkm-backup-20261116-121930.zip` — sortable, and the only name we may prune. */
export function backupFileName(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${BACKUP_PREFIX}${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${BACKUP_SUFFIX}`;
}

/** An app-owned archive (plain ZIP or encrypted envelope), never a sidecar. */
export function isBackupFileName(name: string): boolean {
  return name.startsWith(BACKUP_PREFIX) &&
    (name.endsWith(BACKUP_SUFFIX) || name.endsWith(ENCRYPTED_SUFFIX));
}

function isBackupSidecarName(name: string): boolean {
  return name.startsWith(BACKUP_PREFIX) && name.endsWith(SIDECAR_SUFFIX);
}

/**
 * Manifest sidecar sitting next to the archive: strip the archive suffix (`.zip`
 * or `.adkmenc`) and append `.manifest.json`. The archive itself gains no member,
 * so the existing on-disk ZIP format is untouched.
 */
export function manifestSidecarName(archiveName: string): string {
  const base = archiveName.replace(/\.(zip|adkmenc)$/, "");
  return `${base}${SIDECAR_SUFFIX}`;
}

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
 * remain, oldest first by name. Each pruned archive's `.manifest.json` sidecar
 * is deleted along with it, as are orphaned sidecars left by earlier runs. Only
 * names present in `names` are returned, so a delete never targets a missing file.
 */
export function planPrune(names: string[], keep: number): string[] {
  const present = new Set(names);
  const archives = names.filter(isBackupFileName).sort();
  const excess = archives.length - Math.max(1, keep);
  const doomed = excess > 0 ? archives.slice(0, excess) : [];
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
  | { ok: true; name: string; documents: number; configFiles: number; pruned: string[]; diff: BackupDiff }
  | { ok: false; reason: "no-dir" | "empty" | "relative" | "inside-vault" | "busy" | "io"; message?: string };

/**
 * Build and write one archive. Never throws: a failure comes back as `{ok:false}`
 * so callers can surface it instead of dying in a promise.
 */
let backupRunning = false;

export async function runBackup(
  vault: Vault,
  io: BackupIO,
  opts: { dir: string | null; dirToken: string | null; keep: number; now: number },
): Promise<BackupResult> {
  if (backupRunning) return { ok: false, reason: "busy", message: "A backup is already running" };
  backupRunning = true;
  try { return await runBackupOnce(vault, io, opts); }
  finally { backupRunning = false; }
}

async function buildBackup(vault: Vault): Promise<{
  zip: JSZip;
  plan: BackupPlan;
  config: Record<string, string | Uint8Array>;
}> {
  const plan = planBackup(vault.getFiles().map((f) => f.path));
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
  return { zip, plan, config };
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
  opts: { dir: string | null; dirToken: string | null; keep: number; now: number },
): Promise<BackupResult> {
  const { dir, dirToken } = opts;
  if (dir === null || dirToken === null) return { ok: false, reason: "no-dir" };
  const check = checkBackupDir(dir, vault.getVaultPath());
  if (!check.ok) return { ok: false, reason: check.reason ?? "io" };

  try {
    const { zip, plan, config } = await buildBackup(vault);
    const { manifest, diff } = buildManifest(
      currentSnapshots(vault),
      loadBaseline(),
      opts.now,
      backupSettings.get().lastName,
    );
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const name = backupFileName(opts.now).replace(/\.zip$/, `-${crypto.randomUUID()}.zip`);
    await io.writeBinary(dirToken, name, bytes);
    await writeManifestSidecar(io, dirToken, name, manifest);

    const pruned = await pruneBackups(io, dirToken, name, opts.keep);

    saveBackupSettings({ ...backupSettings.get(), dir, dirToken, keep: opts.keep, lastAt: opts.now, lastName: name });
    saveBaseline(manifest);
    return {
      ok: true,
      name,
      documents: plan.text.length + plan.binary.length,
      configFiles: Object.keys(config).length,
      pruned,
      diff,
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
  opts: { dir: string | null; dirToken: string | null; keep: number; now: number },
  credential: EncryptCredential,
): Promise<BackupResult> {
  if (backupRunning) return { ok: false, reason: "busy", message: "A backup is already running" };
  backupRunning = true;
  try {
    const { dir, dirToken } = opts;
    if (dir === null || dirToken === null) return { ok: false, reason: "no-dir" };
    const check = checkBackupDir(dir, vault.getVaultPath());
    if (!check.ok) return { ok: false, reason: check.reason ?? "io" };

    const { zip, plan, config } = await buildBackup(vault);
    const { manifest, diff } = buildManifest(
      currentSnapshots(vault),
      loadBaseline(),
      opts.now,
      backupSettings.get().lastName,
    );
    const plain = await zip.generateAsync({ type: "uint8array" });
    const envelope = await encryptArchive(plain, credential.password, credential.recoveryCode);
    const name = backupFileName(opts.now).replace(/\.zip$/, `-${crypto.randomUUID()}${ENCRYPTED_SUFFIX}`);
    await io.writeBinary(dirToken, name, envelope);
    await writeManifestSidecar(io, dirToken, name, manifest);
    const pruned = await pruneBackups(io, dirToken, name, opts.keep);

    saveBackupSettings({ ...backupSettings.get(), dir, dirToken, keep: opts.keep, lastAt: opts.now, lastName: name });
    saveBaseline(manifest);
    return {
      ok: true,
      name,
      documents: plan.text.length + plan.binary.length,
      configFiles: Object.keys(config).length,
      pruned,
      diff,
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
