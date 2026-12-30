/**
 * Issue #468 (⑤): bound automatic ```query regexes so a note cannot freeze the
 * main thread by embedding an expensive regex that scans the whole vault.
 */
import { describe, expect, it } from "vitest";
import { evaluateSearch, parseSearchQuery } from "@core/search";
import { MAX_QUERY_BLOCK_SOURCE, runQueryBlock } from "@core/search/queryEmbed";
import type { MetadataIndex } from "@core/metadata";
import type { Vault } from "@core/vault";

function doc(path: string, content: string) {
  return {
    path,
    basename: path.split("/").pop() ?? path,
    content,
  };
}

function ctx(files: ReturnType<typeof doc>[]) {
  const vault = {
    getIndexableFiles: () => files.map((f) => ({ path: f.path, basename: f.basename })),
    read: async (path: string) => files.find((f) => f.path === path)?.content ?? "",
  } as unknown as Vault;
  const metadata = { getMetadata: () => undefined } as unknown as MetadataIndex;
  return { vault, metadata };
}

describe("parseSearchQuery regex guardrails (#468)", () => {
  it("rejects regex literals longer than 200 characters", () => {
    const parsed = parseSearchQuery(`/${"a".repeat(201)}/`);
    expect(parsed.expr).toBeNull();
    expect(parsed.error?.code).toBe("bad-regex");
    expect(parsed.error?.detail).toContain("too long");
  });

  it("rejects nested quantifiers that cause exponential backtracking", () => {
    for (const pattern of ["(a+)+", "(a*)*", "(a+){2,}", "((a+))?", "(?:a+)+"]) {
      const parsed = parseSearchQuery(`/${pattern}$/`);
      expect(parsed.expr, pattern).toBeNull();
      expect(parsed.error?.code, pattern).toBe("bad-regex");
    }
  });

  it("still accepts ordinary regexes, character classes and non-nested groups", () => {
    for (const pattern of ["a+", "(?:a|b)+", "[+]+", "a\\.b", "(foo|bar){1,3}"]) {
      const parsed = parseSearchQuery(`/${pattern}/`);
      expect(parsed.error, pattern).toBeNull();
      expect(parsed.expr, pattern).not.toBeNull();
    }
    const parsed = parseSearchQuery("/(?:foo|bar)+/");
    expect(evaluateSearch(parsed.expr!, {
      path: "a.md", fileName: "a.md", basename: "a",
      content: "foobar", tags: [],
    }).matched).toBe(true);
  });
});

describe("runQueryBlock guardrails (#468)", () => {
  it("rejects an oversized query block before reading any file", async () => {
    const files = [doc("a.md", "needle")];
    const result = await runQueryBlock("needle " + "x".repeat(MAX_QUERY_BLOCK_SOURCE), ctx(files));
    expect(result.error).toContain("too long");
    expect(result.total).toBe(0);
  });

  it("surfaces the regex complexity guard as a query error instead of hanging", async () => {
    const result = await runQueryBlock("/(a+)+$/", ctx([doc("a.md", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaab")]));
    expect(result.error).toContain("nested quantifiers");
    expect(result.total).toBe(0);
  });

  it("returns normal results for safe queries", async () => {
    const result = await runQueryBlock("/foo/", ctx([
      doc("a.md", "foo here"),
      doc("b.md", "bar"),
    ]));
    expect(result.error).toBeUndefined();
    expect(result.total).toBe(1);
    expect(result.files[0]?.path).toBe("a.md");
  });
});
