/**
 * Issue #482 side item — duplicate anchor check.
 *
 * `metadata.getAll().anchors` is scanned per path; ids that occur more than
 * once in the SAME file make `xref:file.adoc#id[]` silently resolve to the
 * first occurrence. The doc audit surfaces them under `duplicate-anchor`.
 */
import { describe, expect, it } from "vitest";
import {
  findDuplicateAnchors,
  findDuplicateAnchorsInNote,
  scanDuplicateAnchors,
} from "@core/duplicateAnchors";
import { parseDocument } from "@core/metadata";
import {
  AUDIT_CATEGORIES,
  AUDIT_RULE_DOCS,
  auditNote,
  auditVault,
  mergeAuditConfig,
} from "@core/audit/docAudit";
import type { AnchorRef } from "@core/types";

const ADOC_DUP = [
  "= Title",
  "",
  "[[intro]]",
  "== First",
  "",
  "[[intro]]",
  "== Second",
  "",
  "anchor:tail[] and anchor:tail[]",
  "",
].join("\n");

const ADOC_CLEAN = ["= Title", "", "[[one]]", "== One", "", "[[two]]", "== Two", ""].join("\n");

function anchor(id: string, line: number, extra: Partial<AnchorRef> = {}): AnchorRef {
  return { id, from: line * 10, line, kind: "explicit", exact: false, ...extra };
}

describe("findDuplicateAnchorsInNote", () => {
  it("reports ids seen twice in one note with every occurrence in document order", () => {
    const meta = parseDocument("a.adoc", ADOC_DUP);
    const dups = findDuplicateAnchorsInNote("a.adoc", meta.anchors);
    const intro = dups.find((d) => d.id === "intro");
    expect(intro).toBeDefined();
    expect(intro?.path).toBe("a.adoc");
    expect(intro?.count).toBe(2);
    expect(intro?.firstLine).toBe(3);
    expect(intro?.occurrences.map((o) => o.line)).toEqual([3, 6]);
    // `anchor:tail[]` twice on one line is also a duplicate.
    expect(dups.find((d) => d.id === "tail")?.count).toBe(2);
  });

  it("returns nothing for a note with unique anchors, missing anchors or a single anchor", () => {
    const clean = parseDocument("clean.adoc", ADOC_CLEAN);
    expect(findDuplicateAnchorsInNote("clean.adoc", clean.anchors)).toEqual([]);
    expect(findDuplicateAnchorsInNote("md.md", undefined)).toEqual([]);
    expect(findDuplicateAnchorsInNote("one.adoc", [anchor("only", 1)])).toEqual([]);
    expect(findDuplicateAnchorsInNote("none.adoc", [])).toEqual([]);
  });

  it("ignores conditional anchors that the ifdef scope did not confirm active", () => {
    const anchors = [
      anchor("dup", 1),
      anchor("dup", 5, { conditional: true }),
      anchor("cond", 2, { conditional: true }),
      anchor("cond", 3, { conditional: true }),
    ];
    expect(findDuplicateAnchorsInNote("a.adoc", anchors)).toEqual([]);
  });

  it("treats ids case-sensitively, matching how xrefs resolve anchors", () => {
    const anchors = [anchor("Intro", 1), anchor("intro", 2)];
    expect(findDuplicateAnchorsInNote("a.adoc", anchors)).toEqual([]);
  });
});

describe("scanning metadata.getAll().anchors by path", () => {
  it("groups by path: the same id in two different files is not a duplicate", () => {
    const a = { path: "a.adoc", anchors: [anchor("shared", 1), anchor("shared", 4)] };
    const b = { path: "b.adoc", anchors: [anchor("shared", 1)] };
    const dups = findDuplicateAnchors([a, b]);
    expect(dups).toHaveLength(1);
    expect(dups[0].path).toBe("a.adoc");
    expect(dups[0].id).toBe("shared");
    expect(dups[0].count).toBe(2);
  });

  it("accepts the live MetadataIndex shape (getAll())", () => {
    const metas = [parseDocument("x.adoc", ADOC_DUP), parseDocument("y.adoc", ADOC_CLEAN)];
    const dups = scanDuplicateAnchors({ getAll: () => metas });
    expect(dups.map((d) => `${d.path}#${d.id}`)).toContain("x.adoc#intro");
    expect(dups.every((d) => d.path === "x.adoc")).toBe(true);
    expect(findDuplicateAnchors([])).toEqual([]);
  });

  it("sorts results by path then first occurrence", () => {
    const metas = [
      { path: "z.adoc", anchors: [anchor("z1", 9), anchor("z1", 12)] },
      { path: "a.adoc", anchors: [anchor("a1", 2), anchor("a1", 5)] },
    ];
    expect(findDuplicateAnchors(metas).map((d) => d.path)).toEqual(["a.adoc", "z.adoc"]);
  });
});

describe("doc audit duplicate-anchor rule (#482)", () => {
  it("registers a documented, default-on category", () => {
    expect(AUDIT_CATEGORIES).toContain("duplicate-anchor");
    expect(AUDIT_RULE_DOCS.some((d) => d.category === "duplicate-anchor")).toBe(true);
    expect(mergeAuditConfig().rules["duplicate-anchor"]).toBe(true);
  });

  it("reports every occurrence after the first as a warning referencing the first line", () => {
    const meta = parseDocument("a.adoc", ADOC_DUP);
    const issues = auditNote(
      { path: "a.adoc", content: ADOC_DUP, meta },
      { resolveLink: () => null },
    );
    const dups = issues.filter((i) => i.category === "duplicate-anchor");
    // intro (line 6) + tail (line 9) — the first occurrence of each is fine.
    expect(dups).toHaveLength(2);
    const intro = dups.find((i) => i.line === 6);
    expect(intro).toBeDefined();
    expect(intro?.severity).toBe("warning");
    expect(intro?.message).toContain("intro");
    expect(intro?.message).toContain("3");
    expect(dups.find((i) => i.line === 9)?.message).toContain("tail");
  });

  it("reports nothing on a clean note and obeys the per-category switch", () => {
    const cleanMeta = parseDocument("clean.adoc", ADOC_CLEAN);
    expect(
      auditNote({ path: "clean.adoc", content: ADOC_CLEAN, meta: cleanMeta }, { resolveLink: () => null })
        .filter((i) => i.category === "duplicate-anchor"),
    ).toEqual([]);

    const dupMeta = parseDocument("a.adoc", ADOC_DUP);
    const off = auditNote(
      { path: "a.adoc", content: ADOC_DUP, meta: dupMeta },
      {
        resolveLink: () => null,
        config: { rules: { ...mergeAuditConfig().rules, "duplicate-anchor": false } },
      },
    );
    expect(off.filter((i) => i.category === "duplicate-anchor")).toEqual([]);
  });

  it("counts duplicate anchors in the vault report byCategory", () => {
    const meta = parseDocument("a.adoc", ADOC_DUP);
    const report = auditVault(
      [{ path: "a.adoc", content: ADOC_DUP, meta }],
      { resolveLink: () => null },
    );
    expect(report.byCategory["duplicate-anchor"]).toBe(2);
    expect(report.issues.some((i) => i.category === "duplicate-anchor")).toBe(true);
  });
});
