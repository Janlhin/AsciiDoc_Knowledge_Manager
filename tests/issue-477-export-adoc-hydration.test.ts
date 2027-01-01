// @vitest-environment jsdom
/**
 * Issue #477 — the `.adoc` export path must hydrate the same diagram / math
 * placeholders the preview emits (mermaid SVG / MathML), reusing the shared
 * `hydrateEmbeds` engine after the AsciiDoc render returns.
 */
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  hydrate: vi.fn(async (root: HTMLElement) => {
    const marker = document.createElement("div");
    marker.setAttribute("data-hydrated", "true");
    root.appendChild(marker);
  }),
  adocHtml:
    '<div class="geode-mermaid" data-mermaid="graph TD\nA-->B"><pre class="geode-mermaid-source"><code>graph TD</code></pre></div>',
}));

vi.mock("@core/embeds", async (importOriginal) => {
  const real = await importOriginal<typeof import("@core/embeds")>();
  return { ...real, hydrateEmbeds: mocks.hydrate };
});

vi.mock("@core/asciidoctorPreview", async (importOriginal) => {
  const real = await importOriginal<typeof import("@core/asciidoctorPreview")>();
  return {
    ...real,
    isAsciiDocPath: (p: string) => p.toLowerCase().endsWith(".adoc"),
    renderAsciiDocForExport: vi.fn(async () => mocks.adocHtml),
  };
});

import { renderActiveNote, type ExportDeps } from "@features/export/export";

describe("issue #477 — adoc export hydration", () => {
  it("runs hydrateEmbeds on the rendered adoc fragment before assembling the export", async () => {
    const source = "= Guide\n\n[source,mermaid]\n----\ngraph TD\nA-->B\n----\n";
    const app = {
      workspace: { getActiveFile: () => "guide.adoc" },
      documents: { get: () => undefined },
      vault: {
        read: async () => source,
        readBinary: async () => {
          throw new Error("no binary expected");
        },
        fileExists: () => false,
      },
      metadata: { resolveAttachment: () => null },
    } as unknown as ExportDeps;

    const out = await renderActiveNote(app);
    expect(out).not.toBeNull();
    expect(mocks.hydrate).toHaveBeenCalled();
    expect(out!.bodyHtml).toContain('data-hydrated="true"');
    expect(out!.bodyHtml).toContain("geode-mermaid");
  });
});
