/**
 * Bounded LRU cache for `URL.createObjectURL` results (issue #623).
 *
 * Both image embeds and hover previews used to keep unbounded module-level
 * Maps of object URLs, so browsing 1,000 attachments leaked 1,000 blobs for
 * the lifetime of the window. This cache caps entries and total bytes, evicts
 * least-recently-used entries, and always revokes the object URL once its
 * promise settles (including entries evicted while still in flight).
 */
export interface BlobUrlCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

interface CacheEntry {
  promise: Promise<string>;
  bytes: number;
}

export const DEFAULT_MAX_ENTRIES = 128;
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export class BlobUrlCache {
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;
  readonly maxEntries: number;
  readonly maxBytes: number;

  constructor(options: BlobUrlCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Return the cached promise and refresh its recency. */
  get(path: string): Promise<string> | undefined {
    const entry = this.entries.get(path);
    if (!entry) return undefined;
    this.entries.delete(path);
    this.entries.set(path, entry);
    return entry.promise;
  }

  /** Insert/replace an entry and evict LRU entries until within both caps. */
  set(path: string, promise: Promise<string>, bytes: number): void {
    if (this.entries.has(path)) this.delete(path);
    const safeBytes = Math.max(0, Math.floor(bytes));
    this.entries.set(path, { promise, bytes: safeBytes });
    this.totalBytes += safeBytes;
    // Keep at least the newest entry even if a single file exceeds maxBytes.
    while (
      this.entries.size > this.maxEntries ||
      (this.entries.size > 1 && this.totalBytes > this.maxBytes)
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.removeKey(oldest);
    }
  }

  /** Drop one entry and revoke its object URL after the promise settles. */
  delete(path: string): boolean {
    return this.removeKey(path);
  }

  /** Clear all entries (e.g. on app teardown). */
  clear(): void {
    for (const key of [...this.entries.keys()]) this.removeKey(key);
  }

  private removeKey(path: string): boolean {
    const entry = this.entries.get(path);
    if (!entry) return false;
    this.entries.delete(path);
    this.totalBytes -= entry.bytes;
    entry.promise.then(
      (url) => URL.revokeObjectURL(url),
      () => {},
    );
    return true;
  }
}
