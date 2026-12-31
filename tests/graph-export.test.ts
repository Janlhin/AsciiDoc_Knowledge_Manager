/**
 * #324 P2: visible-subgraph export — model build (node kinds, three-state edge
 * status, member/dangling drop), adjacency JSON, SVG markup and the PNG canvas
 * painter contract. No real canvas / browser required: the painter is checked
 * against a recorded 2D context mock.
 */
import { describe, expect, it } from "vitest";
import {
  buildExportGraph,
  downloadBlob,
  exportAdjacencyJson,
  exportSvg,
  renderGraphToCanvas,
  safeFileName,
  type ExportSourceLink,
  type ExportSourceNode,
} from "@features/graph/graphExport";

const NODES: ExportSourceNode[] = [
  { id: "notes/a.adoc", label: "Alpha", resolved: true, degree: 2, x: 0, y: 0, nodeKind: "doc" },
  { id: "notes/b.adoc", label: "Beta", resolved: true, degree: 1, x: 10, y: 10 },
  { id: "tag:meta", label: "#meta", resolved: true, degree: 1, x: 5, y: 5 },
  { id: "attachment:img.png", label: "img.png", resolved: true, degree: 1, x: 6, y: 6 },
  { id: "folder:Design", label: "Design", resolved: true, degree: 3, x: -5, y: -5, nodeKind: "folder" },
  { id: "unresolved:ghost", label: "ghost", resolved: false, degree: 0, x: 20, y: 20 },
];

const LINKS: ExportSourceLink[] = [
  { source: "notes/a.adoc", target: "notes/b.adoc", status: "resolved" },
  { source: "notes/a.adoc", target: "tag:meta" },
  { source: "notes/a.adoc", target: "attachment:img.png" },
  { source: "notes/b.adoc", target: "unresolved:ghost", kind: "broken" },
  { source: "notes/a.adoc", target: "unresolved:ghost", status: "unresolved" },
  { source: "notes/a.adoc", target: "folder:Design", count: 4 },
  { source: "notes/a.adoc", target: "notes/a.adoc", linkKind: "member" },
  { source: "notes/a.adoc", target: "missing.adoc" },
];

describe("buildExportGraph", () => {
  it("keeps visible nodes and tags their coarse kind", () => {
    const g = buildExportGraph(NODES, LINKS);
    const byId = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
    expect(byId["notes/a.adoc"].kind).toBe("note");
    expect(byId["tag:meta"].kind).toBe("tag");
    expect(byId["attachment:img.png"].kind).toBe("attachment");
    expect(byId["folder:Design"].kind).toBe("folder");
    expect(byId["unresolved:ghost"].kind).toBe("unresolved");
  });

  it("drops member edges and dangling endpoints, keeps three-state + count", () => {
    const g = buildExportGraph(NODES, LINKS);
    const keys = g.edges.map((e) => `${e.source}->${e.target}`);
    expect(keys).not.toContain("notes/a.adoc->notes/a.adoc");
    expect(keys).not.toContain("notes/a.adoc->missing.adoc");
    expect(keys).toContain("notes/b.adoc->unresolved:ghost");
    const ghostEdge = g.edges.find((e) => e.source === "notes/b.adoc");
    expect(ghostEdge?.status).toBe("broken");
    const unresEdge = g.edges.find((e) => e.source === "notes/a.adoc" && e.target === "unresolved:ghost");
    expect(unresEdge?.status).toBe("unresolved");
    expect(ghostEdge?.directed).toBe(true);
    const folderEdge = g.edges.find((e) => e.target === "folder:Design");
    expect(folderEdge?.count).toBe(4);
  });

  it("builds the adjacency list", () => {
    const g = buildExportGraph(NODES, LINKS);
    expect(g.adjacency["notes/a.adoc"]).toEqual(
      expect.arrayContaining(["notes/b.adoc", "tag:meta", "attachment:img.png", "folder:Design"]),
    );
  });

  it("reports node/edge counts in the meta", () => {
    const g = buildExportGraph(NODES, LINKS);
    expect(g.meta.nodeCount).toBe(NODES.length);
    expect(g.meta.edgeCount).toBe(6);
  });
});

describe("exportAdjacencyJson", () => {
  it("serializes a parseable document with all sections", () => {
    const g = buildExportGraph(NODES, LINKS);
    const text = exportAdjacencyJson(g);
    const parsed = JSON.parse(text);
    expect(parsed.meta.format).toBe("adkm-graph-export");
    expect(parsed.nodes).toHaveLength(NODES.length);
    expect(parsed.edges).toHaveLength(6);
    expect(parsed.adjacency["notes/a.adoc"]).toBeInstanceOf(Array);
  });
});

describe("exportSvg", () => {
  it("emits a placeholder frame for an empty graph", () => {
    const empty = buildExportGraph([], []);
    const svg = exportSvg(empty);
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("No visible nodes");
  });

  it("draws edges, circles and labels, with status dash styles", () => {
    const g = buildExportGraph(NODES, LINKS);
    const svg = exportSvg(g, { labels: true });
    expect(svg).toContain("<line");
    expect(svg).toContain("<circle");
    expect(svg).toContain(">Alpha<");
    // broken = dashed, unresolved = dotted
    expect(svg).toContain('stroke-dasharray="6,4"');
    expect(svg).toContain('stroke-dasharray="2,4"');
  });

  it("escapes XML-special characters in labels", () => {
    const g = buildExportGraph(
      [{ id: "x", label: 'A & <b>"x"', resolved: true, degree: 0, x: 0, y: 0 }],
      [],
    );
    const svg = exportSvg(g);
    expect(svg).toContain("A &amp; &lt;b&gt;&quot;x&quot;");
  });

  it("omits labels when requested", () => {
    const g = buildExportGraph(NODES, LINKS);
    expect(exportSvg(g, { labels: false })).not.toContain(">Alpha<");
  });
});

describe("renderGraphToCanvas painter contract", () => {
  function makeCtx() {
    const calls: string[] = [];
    const texts: string[] = [];
    return {
      calls,
      texts,
      ctx: {
        fillRect: () => calls.push("fillRect"),
        beginPath: () => calls.push("beginPath"),
        arc: () => calls.push("arc"),
        fill: () => calls.push("fill"),
        stroke: () => calls.push("stroke"),
        moveTo: () => undefined,
        lineTo: () => undefined,
        setLineDash: () => undefined,
        fillText: (text: string) => {
          calls.push("fillText");
          texts.push(text);
        },
        measureText: () => ({ width: 10 }),
        set fillStyle(_v: string) {},
        set strokeStyle(_v: string) {},
        set lineWidth(_v: number) {},
        set font(_v: string) {},
        set textAlign(_v: string) {},
      } as unknown as CanvasRenderingContext2D,
    };
  }

  it("paints background, edges, nodes and labels onto the supplied canvas", () => {
    const g = buildExportGraph(NODES, LINKS);
    const { ctx, calls } = makeCtx();
    const canvas = { width: 0, height: 0, getContext: () => ctx } as HTMLCanvasElement;
    renderGraphToCanvas(canvas, g);
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(1000);
    expect(calls).toContain("fillRect");
    expect(calls).toContain("beginPath");
    expect(calls).toContain("arc");
    expect(calls).toContain("fill");
    expect(calls).toContain("fillText");
  });

  it("omits node labels when labels is false, while still painting nodes", () => {
    const g = buildExportGraph(NODES, LINKS);
    const { ctx, calls, texts } = makeCtx();
    const canvas = { width: 0, height: 0, getContext: () => ctx } as HTMLCanvasElement;
    renderGraphToCanvas(canvas, g, { labels: false });
    expect(calls).toContain("arc");
    expect(calls).toContain("fill");
    expect(texts).toEqual([]);
  });

  it("draws node labels by default and when explicitly enabled", () => {
    const g = buildExportGraph(NODES, LINKS);
    for (const opts of [{}, { labels: true }]) {
      const { ctx, texts } = makeCtx();
      const canvas = { width: 0, height: 0, getContext: () => ctx } as HTMLCanvasElement;
      renderGraphToCanvas(canvas, g, opts);
      expect(texts).toContain("Alpha");
    }
  });

  it("draws the empty placeholder without throwing", () => {
    const { ctx, calls } = makeCtx();
    const canvas = { width: 0, height: 0, getContext: () => ctx } as HTMLCanvasElement;
    renderGraphToCanvas(canvas, buildExportGraph([], []));
    expect(calls).toContain("fillText");
  });
});

describe("safeFileName", () => {
  it("strips illegal path chars and falls back", () => {
    expect(safeFileName('a/b\\c:d*e?f"g<h>i|j', "graph")).toBe("a b c d e f g h i j");
    expect(safeFileName("   ", "graph")).toBe("graph");
  });
});

describe("downloadBlob", () => {
  it("does not throw outside a browser (document undefined)", () => {
    expect(() => downloadBlob(new Blob(["{}"]), "graph.json")).not.toThrow();
  });
});
