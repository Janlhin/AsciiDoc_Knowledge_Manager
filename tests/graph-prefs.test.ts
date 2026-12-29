/**
 * Prefs parse backward-compat tests: an old persisted blob that predates the
 * folder-mode fields must fall back to the folder defaults rather than keep
 * undefined/out-of-range values.
 */
import { describe, expect, it } from "vitest";
import {
  applyGraphFilters,
  edgeKey,
  parseGraphPrefs,
  DEFAULT_PREFS,
} from "@features/graph/graphPrefs";

describe("graph prefs backward compatibility", () => {
  it("m-5: a blob without folder fields defaults mode→global, folderDepth→1, folderInternal→true", () => {
    const p = parseGraphPrefs(JSON.stringify({ mode: "global", depth: 1, showAll: false }));
    expect(p.mode).toBe("global");
    expect(p.folderDepth).toBe(1);
    expect(p.folderInternal).toBe(true);
  });

  it("clamps folderDepth to the 1–8 range (#271 widens the old 1–3 cap)", () => {
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: 0 })).folderDepth).toBe(1);
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: -2 })).folderDepth).toBe(1);
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: 9 })).folderDepth).toBe(8);
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: 4 })).folderDepth).toBe(4);
  });

  it("defaults folderHideEmpty on and folderHidePseudo off for backward compatibility", () => {
    const old = parseGraphPrefs(JSON.stringify({ mode: "folder" }));
    expect(old.folderHideEmpty).toBe(true);
    expect(old.folderHidePseudo).toBe(false);
    const custom = parseGraphPrefs(JSON.stringify({ folderHideEmpty: false, folderHidePseudo: true }));
    expect(custom.folderHideEmpty).toBe(false);
    expect(custom.folderHidePseudo).toBe(true);
  });

  it("#324 P1: new status/degree filters default to all; invalid values fall back", () => {
    const old = parseGraphPrefs(JSON.stringify({ mode: "global" }));
    expect(old.filters.statusFilter).toBe("all");
    expect(old.filters.degreeFilter).toBe("all");
    const weird = parseGraphPrefs(
      JSON.stringify({ filters: { statusFilter: "nope", degreeFilter: "also-no" } }),
    );
    expect(weird.filters.statusFilter).toBe("all");
    expect(weird.filters.degreeFilter).toBe("all");
    const ok = parseGraphPrefs(
      JSON.stringify({ filters: { statusFilter: "broken", degreeFilter: "orphan" } }),
    );
    expect(ok.filters.statusFilter).toBe("broken");
    expect(ok.filters.degreeFilter).toBe("orphan");
  });
});

describe("#324 P1: applyGraphFilters three-state + degree filters", () => {
  const nodes = [
    { id: "a", resolved: true },
    { id: "b", resolved: true },
    { id: "c", resolved: true },
    { id: "ghost", resolved: false },
  ];
  const edges = [
    { source: "a", target: "b" },
    { source: "b", target: "ghost", kind: "broken" as const },
    { source: "c", target: "ghost", kind: "broken" as const },
  ];
  // explicit verdict for c→ghost (unresolved); b→ghost falls back to kind=broken
  const edgeStatus = new Map([
    [edgeKey("a", "b"), "resolved" as const],
    [edgeKey("c", "ghost"), "unresolved" as const],
  ]);

  it("status filter keeps only the selected three-state bucket", () => {
    const all = applyGraphFilters(nodes, edges, DEFAULT_PREFS.filters, edgeStatus);
    expect(all.edges.map((e) => edgeKey(e.source, e.target))).toHaveLength(3);

    const resolved = applyGraphFilters(nodes, edges, { ...DEFAULT_PREFS.filters, statusFilter: "resolved" }, edgeStatus);
    expect(resolved.edges.map((e) => edgeKey(e.source, e.target))).toEqual([edgeKey("a", "b")]);

    const broken = applyGraphFilters(nodes, edges, { ...DEFAULT_PREFS.filters, statusFilter: "broken" }, edgeStatus);
    expect(broken.edges.map((e) => edgeKey(e.source, e.target))).toEqual([edgeKey("b", "ghost")]);

    const unresolved = applyGraphFilters(nodes, edges, { ...DEFAULT_PREFS.filters, statusFilter: "unresolved" }, edgeStatus);
    expect(unresolved.edges.map((e) => edgeKey(e.source, e.target))).toEqual([edgeKey("c", "ghost")]);
  });

  it("degree filter keeps nodes by outgoing / incoming / orphan profile", () => {
    const outgoing = applyGraphFilters(nodes, edges, { ...DEFAULT_PREFS.filters, degreeFilter: "outgoing" }, edgeStatus);
    expect(outgoing.nodes.map((n) => n.id).sort()).toEqual(["a", "b", "c"]);

    const incoming = applyGraphFilters(nodes, edges, { ...DEFAULT_PREFS.filters, degreeFilter: "incoming" }, edgeStatus);
    expect(incoming.nodes.map((n) => n.id).sort()).toEqual(["b", "ghost"]);

    const orphanNodes = [
      { id: "alone", resolved: true },
      { id: "a", resolved: true },
      { id: "b", resolved: true },
    ];
    const orphanEdges = [{ source: "a", target: "b" }];
    const orphan = applyGraphFilters(orphanNodes, orphanEdges, { ...DEFAULT_PREFS.filters, degreeFilter: "orphan" });
    expect(orphan.nodes.map((n) => n.id)).toEqual(["alone"]);
  });

  it("existingOnly still drops unresolved nodes and touching edges after the new filters", () => {
    const r = applyGraphFilters(
      nodes,
      edges,
      { ...DEFAULT_PREFS.filters, existingOnly: true, statusFilter: "all" },
      edgeStatus,
    );
    expect(r.nodes.map((n) => n.id)).toEqual(["a", "b", "c"]);
    // a→b links two resolved notes, so it survives; edges to the ghost are gone.
    expect(r.edges.map((e) => edgeKey(e.source, e.target))).toEqual([edgeKey("a", "b")]);
  });
});
