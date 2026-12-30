/**
 * URI executor — runs a parsed action against the app (open file/heading/block,
 * create note, search). Bridges the pure parser (core/obsidianUri) to live app
 * actions. Reused by the reading-view link router, the __geodeUri probe and
 * the desktop OS deep-link bridge.
 *
 * Layering: features/editor may import core + app/AppContext. `open` reuses
 * openWikilink (resolution + #heading/#^block reveal) after a path-safety check
 * and a metadata existence check, so it only ever opens existing vault files;
 * the `vault` parameter is not enforced (single-vault handling).
 */
import type { GeodeApp } from "@app/AppContext";
import { isSafeVaultRelativePath, parseAdkmUri, parseObsidianUri } from "@core/obsidianUri";
import { openWikilink } from "./wikilinks";

function openSubpath(action: { heading?: string; block?: string }): string | undefined {
  return action.heading ? "#" + action.heading : action.block ? "#^" + action.block : undefined;
}

async function openExistingTarget(
  app: GeodeApp,
  target: string,
  subpath?: string,
): Promise<boolean> {
  if (!isSafeVaultRelativePath(target)) return false;
  const from = app.workspace.getActiveFile() ?? "";
  // Opening an existing file only — never create a note for a missing or
  // out-of-vault target.
  if (app.metadata.resolveLink(target, from) === null) return false;
  await openWikilink(app, target, from, subpath);
  return true;
}

/** Parse + execute an `adkm://` URI. Read-only: existing vault files only. */
export async function handleAdkmUri(app: GeodeApp, uri: string): Promise<boolean> {
  const action = parseAdkmUri(uri);
  if (!action || action.kind !== "open") return false;
  const target = action.file || action.path;
  if (!target) return false;
  return openExistingTarget(app, target, openSubpath(action));
}

/** Parse + execute an `obsidian://` URI (inbound compatibility). */
export async function handleObsidianUri(app: GeodeApp, uri: string): Promise<boolean> {
  const action = parseObsidianUri(uri);
  if (!action) return false;
  switch (action.kind) {
    case "open": {
      // `||` not `??`: a present-but-empty `file=` must fall through to path.
      const target = action.file || action.path;
      if (!target) return false;
      return openExistingTarget(app, target, openSubpath(action));
    }
    case "new": {
      const raw = action.file || action.name; // `||` not `??`
      if (!raw || !isSafeVaultRelativePath(raw)) return false;
      const path = /\.md$/i.test(raw) ? raw : raw + ".md";
      if (!app.vault.fileExists(path)) {
        try {
          await app.vault.create(path, action.content ?? "");
        } catch (err) {
          console.error("[uri] failed to create note", err);
        }
      }
      // Only open if it actually exists — a rejected/failed create (unsafe path,
      // illegal name) must not leave a ghost tab on a non-existent file.
      if (!app.vault.fileExists(path)) return false;
      app.workspace.openFile(path);
      return true;
    }
    case "search":
      app.workspace.requestSearch(action.query ?? "");
      return true;
    default:
      return false;
  }
}

/** Route either supported scheme to its executor. */
export async function handleAppUri(app: GeodeApp, uri: string): Promise<boolean> {
  const trimmed = uri.trim();
  if (/^adkm:/i.test(trimmed)) return handleAdkmUri(app, trimmed);
  if (/^obsidian:/i.test(trimmed)) return handleObsidianUri(app, trimmed);
  return false;
}
