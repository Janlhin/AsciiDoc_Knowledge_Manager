import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultIncrementalTarget,
  measureIncremental,
  resolveIncrementalTarget,
} from "../scripts/perf-e2e.mjs";

const temps: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "adkm-perf-e2e-target-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop() as string, { recursive: true, force: true });
  }
});

// Minimal CDP double: installs the reindex hook and observes one event.
const cdp = {
  evaluate: async (expression: string) => {
    if (expression.includes("meta.reindexFile")) return true;
    return { ok: true, endToEndMs: 12, reindexMs: 7 };
  },
};

describe("incremental probe target containment", () => {
  it("accepts nested vault files and restores their original content", async () => {
    const root = tempRoot();
    const vault = path.join(root, "vault");
    const nested = path.join(vault, "sub", "deep");
    mkdirSync(nested, { recursive: true });
    const target = path.join(nested, "note.adoc");
    writeFileSync(target, "= Original", "utf8");

    const result = await measureIncremental(cdp, vault, "sub/deep/note.adoc");

    expect(result.ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("= Original");
  });

  it("rejects path traversal outside the vault", async () => {
    const root = tempRoot();
    const vault = path.join(root, "vault");
    mkdirSync(vault);
    const outside = path.join(root, "outside.adoc");
    writeFileSync(outside, "untouched", "utf8");

    const result = await measureIncremental(cdp, vault, "../outside.adoc");

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("越界");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("rejects a symlinked directory escaping the vault", async () => {
    const root = tempRoot();
    const vault = path.join(root, "vault");
    const outsideDir = path.join(root, "outside");
    mkdirSync(vault);
    mkdirSync(outsideDir);
    const outside = path.join(outsideDir, "note.adoc");
    writeFileSync(outside, "secret", "utf8");
    symlinkSync(outsideDir, path.join(vault, "escape"), "junction");

    const result = await measureIncremental(cdp, vault, "escape/note.adoc");

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("越界");
    expect(readFileSync(outside, "utf8")).toBe("secret");
  });

  it("rejects a root-level symlink whose realpath leaves the vault", () => {
    const root = tempRoot();
    const vault = path.join(root, "vault");
    mkdirSync(vault);
    const outside = path.join(root, "outside.adoc");
    writeFileSync(outside, "secret", "utf8");
    const link = path.join(vault, "link.adoc");
    writeFileSync(link, "placeholder", "utf8");

    const escapingRealpath = (p: string) =>
      path.resolve(p) === path.resolve(link) ? path.resolve(outside) : path.resolve(p);
    expect(resolveIncrementalTarget(vault, "link.adoc", escapingRealpath, () => true)).toBeNull();

    const inside = path.join(vault, "real.adoc");
    writeFileSync(inside, "inside", "utf8");
    const insideRealpath = (p: string) =>
      path.resolve(p) === path.resolve(link) ? path.resolve(inside) : path.resolve(p);
    expect(resolveIncrementalTarget(vault, "link.adoc", insideRealpath, () => true)).toBe(path.resolve(inside));
  });

  it("picks a nested in-vault default target and skips escaping symlinks", () => {
    const root = tempRoot();
    const vault = path.join(root, "vault");
    const outsideDir = path.join(root, "outside");
    mkdirSync(vault);
    mkdirSync(outsideDir);
    writeFileSync(path.join(outsideDir, "aaa.adoc"), "outside", "utf8");
    symlinkSync(outsideDir, path.join(vault, "aaa-link"), "junction");
    mkdirSync(path.join(vault, "sub"));
    writeFileSync(path.join(vault, "sub", "note.adoc"), "inside", "utf8");

    expect(defaultIncrementalTarget(null, vault)).toBe("sub/note.adoc");
  });
});
