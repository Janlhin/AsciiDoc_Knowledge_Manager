/**
 * FNV-1a 32-bit shared hash: pins the standard vectors and the equivalence
 * between the vault fingerprint and the plugin trust digest.
 */
import { describe, expect, it } from "vitest";
import { fnv1a32 } from "@core/hash";
import { hashPluginContent } from "@core/plugins";

describe("fnv1a32", () => {
  it("matches the standard FNV-1a 32-bit vectors", () => {
    expect(fnv1a32("")).toBe(0x811c9dc5);
    expect(fnv1a32("a")).toBe(0xe40c292c);
    expect(fnv1a32("foobar")).toBe(0xbf9cf968);
  });

  it("is an unsigned 32-bit value that is stable across calls", () => {
    const hash = fnv1a32("vault content");
    expect(hash).toBe(fnv1a32("vault content"));
    expect(hash).toBeGreaterThanOrEqual(0);
    expect(hash).toBeLessThan(2 ** 32);
  });
});

describe("hashPluginContent", () => {
  it("digests script content as a zero-padded 8-hex value of the shared hash", () => {
    const content = "console.log('trusted')";
    expect(hashPluginContent(content)).toBe(
      fnv1a32(content).toString(16).padStart(8, "0"),
    );
    expect(hashPluginContent(content)).toMatch(/^[0-9a-f]{8}$/);
  });
});
