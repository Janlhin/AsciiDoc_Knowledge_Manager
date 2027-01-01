/**
 * R89 (㊽): "Default location for new notes" — Obsidian's Files & Links setting.
 * Governs where a brand-new note (no explicit folder context) is created:
 *   root    — vault root
 *   current — same folder as the active file
 *   folder  — the folder specified below (`newNoteFolder`)
 *
 * The right-click "New note here" / extract-to-note paths pass their own folder
 * and DON'T consult this setting (matches Obsidian). Default "root" = the prior
 * hard-coded `uniquePath("", …)` behaviour → zero regression.
 */
import { Store } from "./store";
import { parentPath, type Vault } from "./vault";

export type NewNoteLocation = "root" | "current" | "folder";
/** Configurable default format for newly created notes. Default ".adoc";
 *  ".md", ".rst", ".djot" and ".txt" are optional user choices and never
 *  change the out-of-the-box default format. */
export type NewNoteFormat = ".adoc" | ".md" | ".rst" | ".djot" | ".txt";

const LOCATION_KEY = "geode.newNoteLocation";
const FOLDER_KEY = "geode.newNoteFolder";
const FORMAT_KEY = "geode.newNoteFormat";

function readLocation(): NewNoteLocation {
  try {
    const v = localStorage.getItem(LOCATION_KEY);
    return v === "current" || v === "folder" ? v : "root";
  } catch {
    return "root";
  }
}
function readFolder(): string {
  try {
    return localStorage.getItem(FOLDER_KEY) ?? "";
  } catch {
    return "";
  }
}
/** Whitelist coercion for persisted and UI-supplied format values. */
export function coerceNewNoteFormat(value: string): NewNoteFormat {
  return value === ".adoc" ||
    value === ".md" ||
    value === ".rst" ||
    value === ".djot" ||
    value === ".txt"
    ? value
    : ".adoc";
}
function readFormat(): NewNoteFormat {
  try {
    return coerceNewNoteFormat(localStorage.getItem(FORMAT_KEY) ?? "");
  } catch {
    return ".adoc";
  }
}
function persist(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable — session-only */
  }
}

export const newNoteLocation = new Store<NewNoteLocation>(readLocation());
export const newNoteFolder = new Store<string>(readFolder());
export const newNoteFormat = new Store<NewNoteFormat>(readFormat());

export function setNewNoteLocation(loc: NewNoteLocation): void {
  newNoteLocation.set(loc);
  persist(LOCATION_KEY, loc === "root" ? "" : loc);
}
export function setNewNoteFolder(folder: string): void {
  newNoteFolder.set(folder);
  persist(FOLDER_KEY, folder.trim());
}
export function setNewNoteFormat(format: NewNoteFormat): void {
  const next = coerceNewNoteFormat(format);
  newNoteFormat.set(next);
  persist(FORMAT_KEY, next);
}

/** Extension (without leading dot) for `Vault.uniquePath`; invalid values fall back to "adoc". */
export function resolveNewNoteExtension(): "adoc" | "md" | "rst" | "djot" | "txt" {
  switch (coerceNewNoteFormat(newNoteFormat.get())) {
    case ".md":
      return "md";
    case ".rst":
      return "rst";
    case ".djot":
      return "djot";
    case ".txt":
      return "txt";
    default:
      return "adoc";
  }
}

/**
 * Validate a vault-relative note folder: trim + strip leading/trailing slashes,
 * reject traversal / hidden / empty segments (mirrors dailyNote/uniqueNote's
 * effFolder), and fall back to `fallback` on any invalid input. Reused by Quick
 * Capture's `geode.quickCaptureFolder` (issue #397) so all note-folder settings
 * share one validation path before `Vault.assertSafeRelPath`.
 */
export function validateNoteFolder(raw: string, fallback = ""): string {
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  if (cleaned === "") return fallback;
  for (const seg of cleaned.split("/")) {
    if (seg === "" || seg === "." || seg === ".." || seg.startsWith(".")) return fallback;
  }
  return cleaned;
}

/** The folder a brand-new note should go in, per the setting. Pure (reads Stores
 *  + the passed active path); exported for the probe. */
export function resolveNewNoteFolder(activePath: string | null): string {
  switch (newNoteLocation.get()) {
    case "current":
      return activePath ? parentPath(activePath) : "";
    case "folder":
      return validateNoteFolder(newNoteFolder.get(), "");
    default:
      return "";
  }
}

/**
 * Create a new note honouring the default-location setting, then return its path.
 * A `name` that carries its own folder ("sub/Note") is treated as vault-relative
 * and is NOT nested under the configured folder. Ensures the target folder exists
 * (mirrors uniqueNote) before the collision-safe create.
 */
export async function createNewNote(
  vault: Vault,
  name: string,
  activePath: string | null,
  content = "",
): Promise<string> {
  const folder = name.includes("/") ? "" : resolveNewNoteFolder(activePath);
  if (folder) {
    try {
      await vault.createFolder(folder);
    } catch {
      /* folder already exists — fine */
    }
  }
  const path = vault.uniquePath(folder, name, resolveNewNoteExtension());
  await vault.create(path, content);
  return path;
}
