/**
 * A6: include-aware preview expansion (review doc §A6).
 *
 * Pins the expansion contract:
 *  - a resolvable partial is inlined into the preview source;
 *  - cycles, remote targets, missing targets and jail escapes warn back and
 *    keep the original line; they must not throw or hang;
 *  - `tag` / `tags` / `lines` selection narrows the inlined content;
 *  - includes inside fenced listing blocks are not expanded;
 *  - file-count / depth / byte ceilings stop expansion with a reason;
 *  - the expansion module is pure apart from the injected `read` callback.
 */
import { describe, expect, it, vi } from "vitest";
import { expandIncludes } from "@core/includeExpand";

function readFrom(files: Record<string, string>): (p: string) => Promise<string> {
  return async (p) => files[p] ?? "";
}

describe("A6 include expansion", () => {
  it("inlines a resolvable partial and records it", async () => {
    const files = {
      "root.adoc": "= Root\n\ninclude::partials/intro.adoc[]\n",
      "partials/intro.adoc": "= Intro\n\npartial body\n",
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
    });
    expect(res.text).toContain("partial body");
    expect(res.included).toContain("partials/intro.adoc");
    expect(res.warnings).toEqual([]);
  });

  it("reports a cycle without recursing or hanging", async () => {
    const files = {
      "a.adoc": "include::b.adoc[]\n",
      "b.adoc": "include::a.adoc[]\n",
    };
    const res = await expandIncludes({
      fromPath: "a.adoc",
      files: Object.keys(files),
      read: readFrom(files),
    });
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.warnings.some((w) => w.message.includes("环"))).toBe(true);
    // The original include line is kept, not expanded into the cycle.
    expect(res.text).toContain("include::b.adoc[]");
  });

  it("selects content by a single tag", async () => {
    const files = {
      "root.adoc": "include::part.adoc[tag=foo]\n",
      "part.adoc": [
        "untagged line",
        "// tag::foo[]",
        "tagged foo line",
        "// end::foo[]",
        "after line",
      ].join("\n"),
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
    });
    expect(res.text).toContain("tagged foo line");
    expect(res.text).not.toContain("untagged line");
    expect(res.text).not.toContain("after line");
  });

  it("selects by tags=a;b and by lines ranges", async () => {
    const files = {
      "root.adoc": "include::part.adoc[tags=a;b]\n",
      "part.adoc": [
        "// tag::a[]", "A line", "// end::a[]",
        "// tag::b[]", "B line", "// end::b[]",
        "C line",
      ].join("\n"),
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
    });
    expect(res.text).toContain("A line");
    expect(res.text).toContain("B line");
    expect(res.text).not.toContain("C line");

    const files2 = {
      "root2.adoc": "include::part2.adoc[lines=1;3..3]\n",
      "part2.adoc": ["one", "two", "three", "four"].join("\n"),
    };
    const res2 = await expandIncludes({
      fromPath: "root2.adoc",
      files: Object.keys(files2),
      read: readFrom(files2),
    });
    expect(res2.text).toContain("one");
    expect(res2.text).toContain("three");
    expect(res2.text).not.toContain("two");
    expect(res2.text).not.toContain("four");
  });

  it("rejects remote includes and warns on missing targets", async () => {
    const files = {
      "root.adoc": "include::https://example.com/x.adoc[]\n\ninclude::ghost.adoc[]\n",
    };
    const readPaths: string[] = [];
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: async (p) => {
        readPaths.push(p);
        return files[p] ?? "";
      },
    });
    // Only the root file may be read; neither the remote nor the ghost target is.
    expect(readPaths).toEqual(["root.adoc"]);
    expect(res.warnings).toHaveLength(2);
    expect(res.text).toContain("include::https://example.com/x.adoc[]");
  });

  it("does not expand an include inside a fenced listing block", async () => {
    const files = {
      "root.adoc": ["----", "include::secret.adoc[]", "----", ""].join("\n"),
      "secret.adoc": "secret body\n",
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
    });
    expect(res.included).toEqual([]);
    expect(res.text).not.toContain("secret body");
  });

  it("stops at the file-count ceiling with a reason", async () => {
    const files = {
      "root.adoc": "include::a.adoc[]\ninclude::b.adoc[]\n",
      "a.adoc": "a body\n",
      "b.adoc": "b body\n",
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
      maxFiles: 1,
    });
    expect(res.warnings.some((w) => w.message.includes("文件数"))).toBe(true);
  });

  it("stops at the depth ceiling with a reason", async () => {
    const files = {
      "root.adoc": "include::a.adoc[]\n",
      "a.adoc": "include::nested.adoc[]\n",
      "nested.adoc": "nested body\n",
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
      maxDepth: 1,
    });
    expect(res.warnings.some((w) => w.message.includes("深度"))).toBe(true);
    expect(res.text).not.toContain("nested body");
  });

  it("stops at the byte ceiling with a reason and keeps the include line", async () => {
    const files = {
      "root.adoc": "include::big.adoc[]\n",
      "big.adoc": "x".repeat(500),
    };
    const res = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: readFrom(files),
      maxBytes: 10,
    });
    expect(res.warnings.some((w) => w.message.includes("字节"))).toBe(true);
    expect(res.text).not.toContain("xxxxx");
  });

  // #409: `lines=1..100000000` must not allocate a Set proportional to the
  // declared range; indices are clamped to the included file's line count.
  it("clamps unbounded line ranges to the included file length", async () => {
    const files = {
      "root.adoc": "include::part.adoc[lines=1..2000000]\n",
      "part.adoc": ["one", "two", "three"].join("\n"),
    };
    const addSpy = vi.spyOn(Set.prototype, "add");
    try {
      const res = await expandIncludes({
        fromPath: "root.adoc",
        files: Object.keys(files),
        read: readFrom(files),
      });
      expect(res.warnings).toEqual([]);
      expect(res.text).toContain("one\ntwo\nthree");
      expect(addSpy.mock.calls.length).toBeLessThan(50);
    } finally {
      addSpy.mockRestore();
    }
  });

  it("prechecks maxBytes before constructing the line-selection Set", async () => {
    const files = {
      "root.adoc": "include::part.adoc[lines=1..2000000]\n",
      "part.adoc": ["one", "two", "three"].join("\n"),
    };
    const addSpy = vi.spyOn(Set.prototype, "add");
    try {
      const res = await expandIncludes({
        fromPath: "root.adoc",
        files: Object.keys(files),
        read: readFrom(files),
        maxBytes: 5,
      });
      expect(res.warnings.some((w) => w.message.includes("字节"))).toBe(true);
      expect(res.text).toContain("include::part.adoc[lines=1..2000000]");
      expect(addSpy.mock.calls.length).toBeLessThan(50);
    } finally {
      addSpy.mockRestore();
    }
  });

  it("handles the exact lines=1..100000000 repro and negative bounds", async () => {
    for (const spec of ["1..100000000", "-1000000000..100000000", "1..3;1..3"]) {
      const files = {
        "root.adoc": `include::part.adoc[lines=${spec}]\n`,
        "part.adoc": ["one", "two", "three"].join("\n"),
      };
      const addSpy = vi.spyOn(Set.prototype, "add");
      try {
        const res = await expandIncludes({
          fromPath: "root.adoc",
          files: Object.keys(files),
          read: readFrom(files),
        });
        expect(res.warnings, spec).toEqual([]);
        expect(res.text, spec).toContain("one\ntwo\nthree");
        expect(addSpy.mock.calls.length, spec).toBeLessThan(50);
      } finally {
        addSpy.mockRestore();
      }
    }
  });

  it("prechecks a huge file before Set allocation but still allows narrow selections", async () => {
    const big = Array.from({ length: 50_000 }, (_, i) => `line ${i}`).join("\n");
    const files = {
      "root.adoc": "include::big.adoc[lines=1..100000000]\n",
      "big.adoc": big,
    };
    const addSpy = vi.spyOn(Set.prototype, "add");
    try {
      const res = await expandIncludes({
        fromPath: "root.adoc",
        files: Object.keys(files),
        read: readFrom(files),
        maxBytes: 20,
      });
      expect(res.warnings.some((w) => w.message.includes("字节"))).toBe(true);
      expect(res.text).toContain("include::big.adoc[lines=1..100000000]");
      expect(addSpy.mock.calls.length).toBeLessThan(50);
    } finally {
      addSpy.mockRestore();
    }

    const narrow = {
      "root.adoc": "include::big.adoc[lines=1..2]\n",
      "big.adoc": big,
    };
    const res2 = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(narrow),
      read: readFrom(narrow),
      maxBytes: 20,
    });
    expect(res2.warnings).toEqual([]);
    expect(res2.text).toContain("line 0\nline 1");
    expect(res2.text).not.toContain("line 2");
  });
});
