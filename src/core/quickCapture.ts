/**
 * Issue #397 — global Quick Capture to `00 Inbox/YYYYMMDD-HHmmss.adoc`.
 *
 * Deliberately a distinct creation path from daily notes (`Daily Notes/YYYY-MM-DD.md`,
 * idempotent open-or-create) and unique notes (`YYYYMMDDHHmmss.<configured format>`):
 * Quick Capture always writes a NEW AsciiDoc file with a second-resolution stamp in a
 * configurable Inbox folder, via `Vault.uniquePath` so a same-second collision never
 * overwrites an existing note. Folder validation is shared with `newNote.ts`.
 */
import moment from "moment/min/moment-with-locales";
import { Store } from "./store";
import { validateNoteFolder } from "./newNote";
import type { Vault } from "./vault";
import type { Workspace } from "./workspace";

const FOLDER_KEY = "geode.quickCaptureFolder";
const DEFAULT_FOLDER = "00 Inbox";
const STAMP_FORMAT = "YYYYMMDD-HHmmss";

function readFolder(): string {
  try {
    const stored = localStorage.getItem(FOLDER_KEY);
    return stored === null ? DEFAULT_FOLDER : stored;
  } catch {
    return DEFAULT_FOLDER;
  }
}

/** Quick Capture folder (default "00 Inbox"; persisted RAW, validated at use). */
export const quickCaptureFolder = new Store<string>(readFolder());
export function setQuickCaptureFolder(v: string): void {
  quickCaptureFolder.set(v);
  try {
    localStorage.setItem(FOLDER_KEY, v);
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Validated folder used for every capture (falls back to "00 Inbox"). */
export function resolveQuickCaptureFolder(): string {
  return validateNoteFolder(quickCaptureFolder.get(), DEFAULT_FOLDER);
}

/** The second-resolution stamp for a capture (local time). */
export function quickCaptureStamp(date: Date): string {
  return moment(date).format(STAMP_FORMAT);
}

/** The would-be path before collision suffixing (pure → probe/preview). */
export function quickCapturePathPreview(date: Date): string {
  return `${resolveQuickCaptureFolder()}/${quickCaptureStamp(date)}.adoc`;
}

/** Ephemeral one-line capture draft, shared between the capture commands and the
 *  modal so clipboard/selection text is APPENDED, never replacing typed text. */
export const quickCaptureDraft = new Store<string>("");

/** Append `addition` to `existing` as a separate line without overwriting. */
export function appendCaptureText(existing: string, addition: string): string {
  const add = addition.trim();
  if (!add) return existing;
  const base = existing.replace(/\s+$/, "");
  return base ? `${base}\n${add}` : add;
}

/**
 * Create a new timestamped Inbox note (folder created if missing), write `content`
 * and open it for further editing. Returns the created path, or null on failure.
 * `uniquePath` + create-failure retry guarantee that an existing same-second note
 * is never overwritten (even under concurrent same-tick triggers).
 */
export async function createQuickCapture(
  vault: Vault,
  workspace: Workspace,
  date: Date,
  content = "",
): Promise<string | null> {
  const folder = resolveQuickCaptureFolder();
  try {
    await vault.createFolder(folder);
  } catch {
    /* folder already exists */
  }
  const base = quickCaptureStamp(date);
  const body = content ? `${content}\n` : "";
  for (let attempt = 0; attempt < 50; attempt++) {
    const path = vault.uniquePath(folder, base, "adoc");
    try {
      await vault.create(path, body);
      workspace.openFile(path);
      return path;
    } catch (err) {
      if (!vault.fileExists(path)) {
        console.error("[quick-capture] create failed", err);
        return null;
      }
      // a concurrent create won this path — recompute with the next free suffix
    }
  }
  console.error("[quick-capture] create gave up after repeated path collisions");
  return null;
}
