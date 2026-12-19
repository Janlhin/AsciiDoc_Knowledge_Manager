/**
 * FNV-1a 32-bit hash, shared by the watcher self-write fingerprints and the
 * plugin trust/consent records. One implementation so the two fingerprints
 * cannot silently drift apart.
 */
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** FNV-1a 32-bit hash over a string, returned as an unsigned 32-bit integer. */
export function fnv1a32(input: string): number {
  let h = FNV_OFFSET_BASIS;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME);
  }
  return h >>> 0;
}
