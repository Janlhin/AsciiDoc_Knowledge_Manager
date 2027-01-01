/**
 * #473: derive the link-aware `SearchInput` fields (`outgoingLinks` /
 * `backlinks`) from the metadata index.
 *
 * Outgoing links are the note's own `NoteMetadata.links` with each target
 * resolved once (`resolveByKind`); backlinks are one lookup in the cached
 * reverse map (`MetadataIndex.getBacklinkMap`). Neither path scans the vault
 * per candidate file.
 */
import type { IncomingLinkRef, MetadataIndex } from "../metadata";
import type { LinkRef, NoteMetadata } from "../types";
import type { SearchBacklink, SearchInput, SearchOutLink } from "./search";

/** Shape `outLinksOf` needs from the metadata index. */
export type LinkResolver = Pick<MetadataIndex, "resolveByKind">;

/** Outgoing links of one note → `SearchOutLink[]`. */
export function outLinksOf(
  metadata: LinkResolver,
  path: string,
  links: readonly LinkRef[] | undefined,
): SearchOutLink[] {
  if (!links || links.length === 0) return [];
  return links.map((link) => ({
    target: link.target,
    alias: link.alias,
    resolvedPath: metadata.resolveByKind(link, path),
    syntax: link.syntax,
    from: link.from,
    to: link.to,
    context: link.context,
  }));
}

/** Incoming links of one note (from the cached reverse map) → `SearchBacklink[]`. */
export function backlinksOf(
  backlinkMap: ReadonlyMap<string, readonly IncomingLinkRef[]>,
  path: string,
): SearchBacklink[] {
  const incoming = backlinkMap.get(path);
  if (!incoming || incoming.length === 0) return [];
  return incoming.map(({ sourcePath, link }) => ({
    sourcePath,
    sourceBasename: sourcePath.split("/").pop() ?? sourcePath,
    syntax: link.syntax,
    from: link.from,
    to: link.to,
    context: link.context,
  }));
}

/** Both link sets for one note, ready to spread into a `SearchInput`. */
export function linkFieldsFor(
  metadata: LinkResolver,
  path: string,
  meta: Pick<NoteMetadata, "links"> | undefined,
  backlinkMap: ReadonlyMap<string, readonly IncomingLinkRef[]>,
): Required<Pick<SearchInput, "outgoingLinks" | "backlinks">> {
  return {
    outgoingLinks: outLinksOf(metadata, path, meta?.links),
    backlinks: backlinksOf(backlinkMap, path),
  };
}
