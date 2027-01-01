/**
 * Issue #387: AsciiDoc include:: assembly-relation view + [source,query] block.
 *
 * Acceptance witnesses:
 *  1. includeRelationsFor() derives "included by / includes" from includeEdges;
 *  2. graphPrefs.includeEdges defaults OFF, and include edges are partitioned out
 *     of normal link edges into a separate styled bucket (CPU + GPU);
 *  3. Asciidoctor's `[source,query]` listing block becomes a `.geode-query`
 *     placeholder that hydrateEmbeds fills with live query results.
 */
// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { buildDocIndex, includeEdges, includeRelationsFor } from "@core/docsAsCode";
import { IncludeRelationsBar } from "@features/editor/IncludeRelationsBar";
import { setLocale } from "@core/i18n";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { renderAsciiDocPreview, sanitizeAsciiDocHtml } from "@core/asciidoctorPreview";
import { hydrateEmbeds } from "@core/embeds";
import type { MetadataIndex } from "@core/metadata";
import type { Vault } from "@core/vault";
import type { LinkRef } from "@core/types";
import { DEFAULT_PREFS, parseGraphPrefs, partitionIncludeEdges } from "@features/graph/graphPrefs";
import { buildGpuGraph } from "@features/graph/gpu/model";
import { packNodeInstances } from "@features/graph/gpu/geometry";
import { buildEdgeOrder } from "@features/graph/gpu/culling";

function link(target: string, from: number, syntax: LinkRef["syntax"]): LinkRef {
  return { target, from, to: from + target.length, kind: "markdown", syntax };
}

const notes = [
  { path: "docs/index.adoc", links: [link("part.adoc", 0, "include"), link("xref:guide.adoc[Guide]", 30, "xref")] },
  { path: "docs/part.adoc", links: [link("shared.adoc", 0, "include")] },
  { path: "docs/other.adoc", links: [link("index.adoc", 0, "include"), link("ghost.adoc", 20, "include")] },
  { path: "docs/guide.adoc", links: [] },
];
const index = buildDocIndex(notes.map((n) => n.path));

describe("#387 include relations", () => {
  it("reuses includeEdges to resolve direct includers and included fragments", () => {
    expect(includeEdges(notes, index).map((e) => `${e.from}>${e.to}`).sort()).toEqual([
      "docs/index.adoc>docs/part.adoc",
      "docs/other.adoc>docs/index.adoc",
    ]);
    const rel = includeRelationsFor("docs/index.adoc", notes, index);
    expect(rel.includedBy).toEqual(["docs/other.adoc"]);
    expect(rel.includes).toEqual(["docs/part.adoc"]);
    const part = includeRelationsFor("docs/part.adoc", notes, index);
    expect(part.includedBy).toEqual(["docs/index.adoc"]);
    expect(part.includes).toEqual([]); // unresolved shared.adoc produces no edge
  });

  it("deduplicates repeated include lines and ignores non-include links", () => {
    const dup = [
      { path: "a.adoc", links: [link("b.adoc", 0, "include"), link("b.adoc", 20, "include"), link("c.adoc", 40, "xref")] },
      { path: "b.adoc", links: [] },
      { path: "c.adoc", links: [] },
    ];
    const rel = includeRelationsFor("b.adoc", dup, buildDocIndex(dup.map((n) => n.path)));
    expect(rel.includedBy).toEqual(["a.adoc"]);
    expect(includeRelationsFor("a.adoc", dup, buildDocIndex(dup.map((n) => n.path))).includes).toEqual(["b.adoc"]);
  });
});

describe("#387 IncludeRelationsBar", () => {
  it("renders included-by count and included fragments with jump links", async () => {
    setLocale("zh");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onJump = vi.fn();
    const rel = { includedBy: ["docs/other.adoc"], includes: ["docs/part.adoc"] };
    await act(async () => {
      root.render(createElement(IncludeRelationsBar, { relations: rel, onJump }));
    });
    const bar = host.querySelector('[data-testid="include-relations-bar"]');
    expect(bar?.textContent).toContain("被 1 篇引用");
    expect(bar?.textContent).toContain("本文件引入了片段");
    const links = Array.from(host.querySelectorAll<HTMLButtonElement>(".adoc-include-relations-link"));
    expect(links.map((b) => b.dataset.target)).toEqual(["docs/other.adoc", "docs/part.adoc"]);
    await act(async () => {
      links[1]?.click();
    });
    expect(onJump).toHaveBeenCalledWith("docs/part.adoc");
    await act(async () => root.unmount());
    host.remove();
  });

  it("renders nothing when there are no include relations", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(IncludeRelationsBar, { relations: { includedBy: [], includes: [] }, onJump: () => {} }));
    });
    expect(host.querySelector('[data-testid="include-relations-bar"]')).toBeNull();
    await act(async () => root.unmount());
    host.remove();
  });
});

describe("#387 graphPrefs.includeEdges", () => {
  it("defaults OFF for zero regression, and parses an explicit true", () => {
    expect(DEFAULT_PREFS.includeEdges).toBe(false);
    expect(parseGraphPrefs(null).includeEdges).toBe(false);
    expect(parseGraphPrefs(JSON.stringify({ mode: "global" })).includeEdges).toBe(false);
    expect(parseGraphPrefs(JSON.stringify({ includeEdges: true })).includeEdges).toBe(true);
    expect(parseGraphPrefs("not json").includeEdges).toBe(false);
  });

  it("partitions include edges out of normal link edges without mutating input", () => {
    const edges = [
      { source: "a.adoc", target: "b.adoc" },
      { source: "b.adoc", target: "c.adoc" },
      { source: "c.adoc", target: "d.adoc" },
    ];
    const keys = new Set(["a.adoc\u0000b.adoc"]);
    const out = partitionIncludeEdges(edges, keys);
    expect(out.normal.map((e) => `${e.source}>${e.target}`)).toEqual(["b.adoc>c.adoc", "c.adoc>d.adoc"]);
    expect(out.include.map((e) => `${e.source}>${e.target}`)).toEqual(["a.adoc>b.adoc"]);
    expect(edges).toHaveLength(3);
    expect(partitionIncludeEdges(edges, new Set()).include).toEqual([]);
  });
});

describe("#387 GPU include bucket", () => {
  const graph = {
    nodes: [
      { id: "a.adoc", label: "a", resolved: true, degree: 1 },
      { id: "b.adoc", label: "b", resolved: true, degree: 1 },
      { id: "c.adoc", label: "c", resolved: true, degree: 1 },
    ],
    edges: [
      { source: "a.adoc", target: "b.adoc" },
      { source: "b.adoc", target: "c.adoc" },
    ],
  };
  const includeEdgesInput = [{ source: "a.adoc", target: "b.adoc" }];

  it("marks include edges only when prefs.includeEdges is on", () => {
    const off = buildGpuGraph({ graph, prefs: DEFAULT_PREFS, includeEdges: includeEdgesInput });
    expect(off.edges.some((e) => e.include)).toBe(false);
    const pref = { ...DEFAULT_PREFS, includeEdges: true };
    const on = buildGpuGraph({ graph, prefs: pref, includeEdges: includeEdgesInput });
    expect(on.edges.filter((e) => e.include)).toHaveLength(1);
    expect(on.edges.find((e) => e.include)).toMatchObject({ source: 0, target: 1 });
  });

  it("packs include edges into their own draw bucket and culling blocks", () => {
    const pref = { ...DEFAULT_PREFS, includeEdges: true };
    const gpu = buildGpuGraph({ graph, prefs: pref, includeEdges: includeEdgesInput });
    const pack = packNodeInstances(gpu);
    expect(Array.from(pack.normalEdges)).toEqual([1, 2]);
    expect(Array.from(pack.includeEdges)).toEqual([0, 1]);
    const x = new Float32Array([0, 0, 10, 0, 20, 0]);
    const y = new Float32Array([0, 0, 0, 0, 0, 0]);
    const { edgeOrder, edgeBlocks } = buildEdgeOrder(gpu, x, y, {
      minX: -100, minY: -100, cellSize: 100, cols: 4, rows: 4,
    });
    expect(Array.from(edgeOrder.include)).toEqual([0]);
    expect(edgeBlocks.include).toHaveLength(1);
    expect(edgeBlocks.normal).toHaveLength(1);
  });
});

describe("#387 [source,query] → hydrateEmbeds", () => {
  const source = "[source,query]\n----\nneedle\n----\n";
  const expectedPlaceholder = 'class="geode-query" data-query="needle"';

  it("translates Asciidoctor's [source,query] listing block into a geode-query placeholder", () => {
    const html = sanitizeAsciiDocHtml(
      '<div class="listingblock"><div class="content"><pre class="highlight"><code class="language-query" data-lang="query">needle</code></pre></div></div>',
    );
    expect(html).toContain(expectedPlaceholder);
    expect(html).toContain('class="geode-query-source"');
    expect(html).toContain("needle");
  });

  it("hydrates the rendered AsciiDoc block into live query results", async () => {
    const rendered = await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true });
    expect(rendered.html).toContain(expectedPlaceholder);
    document.body.innerHTML = rendered.html;
    const files = [
      { path: "a.adoc", basename: "a", content: "needle here" },
      { path: "b.adoc", basename: "b", content: "haystack" },
    ];
    const ctx = {
      vault: {
        getIndexableFiles: () => files.map((f) => ({ path: f.path, basename: f.basename })),
        read: async (path: string) => files.find((f) => f.path === path)?.content ?? "",
      } as unknown as Vault,
      metadata: { getMetadata: () => undefined } as unknown as MetadataIndex,
      imageSrc: async () => "",
    };
    await hydrateEmbeds(document.body, ctx);
    const placeholder = document.body.querySelector(".geode-query[data-query]");
    expect(placeholder?.classList.contains("geode-query-hydrated")).toBe(true);
    const links = Array.from(document.body.querySelectorAll(".geode-query-results a.internal-link"));
    expect(links.map((a) => a.getAttribute("data-target"))).toEqual(["a.adoc"]);
    document.body.innerHTML = "";
  });
});
