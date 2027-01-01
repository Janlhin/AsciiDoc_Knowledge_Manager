/**
 * Issue #623 — bounded LRU blob URL cache.
 *
 * Verifies entry/byte caps, LRU recency, URL.revokeObjectURL on eviction and
 * invalidation, including entries evicted while their load is still in flight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlobUrlCache } from "../src/core/blobUrlCache";

describe("BlobUrlCache (#623)", () => {
  const createObjectURL = vi.fn((_blob: Blob) => "blob:mock");
  const revokeObjectURL = vi.fn((_url: string) => {});

  beforeEach(() => {
    createObjectURL.mockReset();
    revokeObjectURL.mockReset();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("evicts least-recently-used entries when maxEntries is exceeded and revokes them", async () => {
    const cache = new BlobUrlCache({ maxEntries: 2, maxBytes: 1_000_000 });
    cache.set("a", Promise.resolve("blob:a"), 10);
    cache.set("b", Promise.resolve("blob:b"), 10);
    expect(cache.get("a")).toBeDefined(); // refresh a → b becomes oldest
    cache.set("c", Promise.resolve("blob:c"), 10);
    await Promise.resolve();
    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:b");
  });

  it("evicts by total bytes while keeping the newest entry", async () => {
    const cache = new BlobUrlCache({ maxEntries: 100, maxBytes: 100 });
    cache.set("a", Promise.resolve("blob:a"), 60);
    cache.set("b", Promise.resolve("blob:b"), 60);
    await Promise.resolve();
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(60);
    expect(cache.get("b")).toBeDefined();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:a");
  });

  it("revokes an in-flight entry when it is evicted before settling", async () => {
    const cache = new BlobUrlCache({ maxEntries: 1, maxBytes: 1_000_000 });
    let resolveA!: (url: string) => void;
    cache.set("a", new Promise<string>((r) => { resolveA = r; }), 10);
    cache.set("b", Promise.resolve("blob:b"), 10);
    resolveA("blob:a");
    await Promise.resolve();
    await Promise.resolve();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:a");
  });

  it("delete revokes the settled URL and tolerates repeated calls", async () => {
    const cache = new BlobUrlCache({ maxEntries: 10, maxBytes: 10_000 });
    cache.set("a", Promise.resolve("blob:a"), 10);
    await new Promise((r) => setTimeout(r, 0));
    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:a");
  });

  it("caps entries across 1,000 distinct attachments", async () => {
    const cache = new BlobUrlCache({ maxEntries: 128, maxBytes: 64 * 1024 * 1024 });
    for (let i = 0; i < 1000; i++) {
      cache.set(`img-${i}.png`, Promise.resolve(`blob:${i}`), 4096);
    }
    await Promise.resolve();
    expect(cache.size).toBe(128);
    expect(cache.bytes).toBe(128 * 4096);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1000 - 128);
  });
});
