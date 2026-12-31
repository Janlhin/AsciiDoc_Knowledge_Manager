// @vitest-environment jsdom
/**
 * #400 — batch HTML site export (folder / search results → self-contained
 * HTML pages + index.html inside one ZIP).
 *
 *  - page names are flat, deterministic, collision-free and never steal
 *    `index.html` from the directory page;
 *  - the ZIP carries one standalone page per note plus index.html linking
 *    every page relatively;
 *  - `preserveInternalLinks` rewrites in-package internal links to
 *    `./<page>.html`; links outside the package (and everything when the
 *    option is off) stay inert `href="#"` with the index page as the way in;
 *  - `includeImages: false` keeps images/media out of the package (no data:
 *    URIs, visibly dimmed placeholders); `true` inlines them as before;
 *  - a note that fails to render is reported per file and does not abort the
 *    rest of the package; the export only reads the vault.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildExportSite,
  buildSiteIndexHtml,
  exportNotesSite,
  planSitePages,
  siteArchiveName,
} from "@features/export/exportSite";
import { inlineAdocImages } from "@features/export/export";
import type { ExportDeps } from "@features/export/export";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const DOC_EXT = /\.(md|adoc|rst|djot|txt)$/i;

function stripExt(path: string): string {
  return path.replace(DOC_EXT, "");
}

/** Minimal metadata resolver over the fake vault: exact path, then basename.
 *  `ghosts` are index-known paths whose content read fails (broken notes). */
function makeResolver(files: Record<string, string>, ghosts: readonly string[] = []) {
  const paths = [...Object.keys(files), ...ghosts];
  return (target: string): string | null => {
    const clean = stripExt(target.replace(/^\.\//, "")).toLowerCase();
    const exact = paths.find((p) => stripExt(p).toLowerCase() === clean);
    if (exact !== undefined) return exact;
    const base = clean.split("/").pop();
    return paths.find((p) => (p.split("/").pop() ?? "").replace(DOC_EXT, "").toLowerCase() === base) ?? null;
  };
}

interface FakeVault {
  files: Record<string, string>;
  binaries: Record<string, Uint8Array>;
  reads: string[];
}

function makeApp(
  files: Record<string, string>,
  binaries: Record<string, Uint8Array> = {},
  ghosts: readonly string[] = [],
): {
  app: ExportDeps;
  vault: FakeVault;
} {
  const vault: FakeVault = { files: { ...files }, binaries: { ...binaries }, reads: [] };
  const resolve = makeResolver(vault.files, ghosts);
  const app = {
    vault: {
      read: async (p: string) => {
        vault.reads.push(p);
        const c = vault.files[p];
        if (c === undefined) throw new Error(`missing file ${p}`);
        return c;
      },
      readBinary: async (p: string) => {
        const b = vault.binaries[p];
        if (b === undefined) throw new Error(`missing binary ${p}`);
        return b;
      },
      fileExists: (p: string) => p in vault.files || p in vault.binaries,
    },
    documents: { get: () => undefined },
    metadata: {
      resolveLink: (target: string) => resolve(target),
      resolveMarkdownLink: (target: string) => resolve(target),
      resolveAttachment: (target: string) => (target in vault.binaries || target in vault.files ? target : null),
    },
  } as unknown as ExportDeps;
  return { app, vault };
}

const createObjectURL = vi.fn(() => "blob:export-zip");
const revokeObjectURL = vi.fn();

beforeEach(() => {
  Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true, writable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true, writable: true });
});

afterEach(() => {
  document.querySelector(".export-notice")?.remove();
  document.querySelector('[data-testid="export-download"]')?.remove();
  createObjectURL.mockReset();
  revokeObjectURL.mockReset();
  vi.restoreAllMocks();
});

describe("#400 site page planning", () => {
  it("plans flat, deterministic, collision-free page names and keeps index.html for the TOC", () => {
    const pages = planSitePages([
      "Projects/50 Project/Plan.md",
      "b/Two.adoc",
      "b/Two.md",
      "index.md",
      "b/Two.md", // duplicate input collapses
    ]);
    expect(pages.map((p) => [p.path, p.fileName, p.title])).toEqual([
      ["Projects/50 Project/Plan.md", "Projects-50 Project-Plan.html", "Plan"],
      ["b/Two.adoc", "b-Two.html", "Two"],
      ["b/Two.md", "b-Two-2.html", "Two"],
      ["index.md", "index-2.html", "index"],
    ]);
  });

  it("sanitizes the archive name and falls back for an empty title", () => {
    expect(siteArchiveName("50 Project")).toBe("50 Project.zip");
    expect(siteArchiveName("a/b:c")).toBe("a-b-c.zip");
    expect(siteArchiveName("  ")).toBe("export-site.zip");
  });

  it("builds index.html with relative links to every page", () => {
    const pages = planSitePages(["a/One.md", "b/Two.md"]);
    const html = buildSiteIndexHtml("My Site", pages);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<title>My Site</title>");
    expect(html).toContain('<a href="./a-One.html">One</a>');
    expect(html).toContain('<a href="./b-Two.html">Two</a>');
  });
});

describe("#400 buildExportSite", () => {
  const FILES: Record<string, string> = {
    "a/One.md": [
      "See [[Two]] and [[Missing]] and [md](./b/Two.md) and [ext](https://example.com).",
      "",
      "![[pic.png]]",
    ].join("\n"),
    "b/Two.md": "Back to [[One]].",
  };
  const BINARIES: Record<string, Uint8Array> = { "pic.png": PNG_BYTES };

  it("packs one page per note plus index.html and reports failed notes per file", async () => {
    const { app } = makeApp(FILES, BINARIES);
    const result = await buildExportSite(app, "Pack", ["a/One.md", "b/Two.md", "broken/Bad.md"], {
      includeImages: true,
      preserveInternalLinks: true,
    });
    expect(result.failed).toEqual(["broken/Bad.md"]);
    expect(result.pages.map((p) => p.fileName)).toEqual(["a-One.html", "b-Two.html"]);
    expect(result.zipName).toBe("Pack.zip");

    const zip = await JSZip.loadAsync(result.bytes);
    expect(Object.keys(zip.files).sort()).toEqual(["a-One.html", "b-Two.html", "index.html"]);

    const index = await zip.file("index.html")!.async("string");
    expect(index).toContain('<a href="./a-One.html">One</a>');
    expect(index).toContain('<a href="./b-Two.html">Two</a>');
    expect(index).not.toContain("Bad");
  });

  it("rewrites in-package internal links to ./<page>.html and keeps others inert", async () => {
    const { app } = makeApp(FILES, BINARIES);
    const result = await buildExportSite(app, "Pack", ["a/One.md", "b/Two.md"], {
      includeImages: false,
      preserveInternalLinks: true,
    });
    const zip = await JSZip.loadAsync(result.bytes);
    const one = await zip.file("a-One.html")!.async("string");
    const doc = new DOMParser().parseFromString(one, "text/html");
    const anchors = Array.from(doc.querySelectorAll("a"));
    const byText = (text: string) => anchors.find((a) => a.textContent === text);

    const two = byText("Two")!;
    expect(two.getAttribute("href")).toBe("./b-Two.html");
    expect(two.classList.contains("geode-export-site-link")).toBe(true);
    expect(two.classList.contains("geode-export-inert")).toBe(false);
    expect(two.hasAttribute("data-target")).toBe(false);

    const md = byText("md")!;
    expect(md.getAttribute("href")).toBe("./b-Two.html");

    const missing = byText("Missing")!;
    expect(missing.getAttribute("href")).toBe("#");
    expect(missing.classList.contains("geode-export-inert")).toBe(true);

    const ext = byText("ext")!;
    expect(ext.getAttribute("href")).toBe("https://example.com");

    const back = await zip.file("b-Two.html")!.async("string");
    expect(back).toContain('href="./a-One.html"');
  });

  it("keeps every internal link inert when preserveInternalLinks is off", async () => {
    const { app } = makeApp(FILES, BINARIES);
    const result = await buildExportSite(app, "Pack", ["a/One.md", "b/Two.md"], {
      includeImages: false,
      preserveInternalLinks: false,
    });
    const zip = await JSZip.loadAsync(result.bytes);
    const one = await zip.file("a-One.html")!.async("string");
    expect(one).not.toContain('href="./b-Two.html"');
    const doc = new DOMParser().parseFromString(one, "text/html");
    for (const anchor of Array.from(doc.querySelectorAll("a.internal-link"))) {
      expect(anchor.getAttribute("href")).toBe("#");
      expect(anchor.classList.contains("geode-export-inert")).toBe(true);
      expect(anchor.hasAttribute("data-target")).toBe(false);
    }
    // the directory page is still the way into every exported note
    const index = await zip.file("index.html")!.async("string");
    expect(index).toContain('<a href="./b-Two.html">Two</a>');
  });

  it("omits images when includeImages is false and inlines them when true", async () => {
    const { app } = makeApp(FILES, BINARIES);

    const light = await buildExportSite(app, "Pack", ["a/One.md"], {
      includeImages: false,
      preserveInternalLinks: false,
    });
    const lightZip = await JSZip.loadAsync(light.bytes);
    const lightHtml = await lightZip.file("a-One.html")!.async("string");
    expect(lightHtml).not.toContain("data:image");
    expect(lightHtml).toContain("geode-embed-failed");

    const full = await buildExportSite(app, "Pack", ["a/One.md"], {
      includeImages: true,
      preserveInternalLinks: false,
    });
    const fullZip = await JSZip.loadAsync(full.bytes);
    const fullHtml = await fullZip.file("a-One.html")!.async("string");
    expect(fullHtml).toContain("data:image/png;base64,");
    expect(fullHtml).not.toContain("geode-embed-failed");
  });

  it("demotes links to a note that failed to render back to inert", async () => {
    const { app } = makeApp({ "a/One.md": "See [[Two]]." }, {}, ["b/Two.md"]);
    const result = await buildExportSite(app, "Pack", ["a/One.md", "b/Two.md"], {
      includeImages: false,
      preserveInternalLinks: true,
    });
    expect(result.failed).toEqual(["b/Two.md"]);
    expect(result.pages.map((p) => p.fileName)).toEqual(["a-One.html"]);
    const zip = await JSZip.loadAsync(result.bytes);
    const one = await zip.file("a-One.html")!.async("string");
    const anchor = new DOMParser().parseFromString(one, "text/html").querySelector("a")!;
    expect(anchor.getAttribute("href")).toBe("#");
    expect(anchor.classList.contains("geode-export-inert")).toBe(true);
    expect(anchor.classList.contains("geode-export-site-link")).toBe(false);
    const index = await zip.file("index.html")!.async("string");
    expect(index).not.toContain("b-Two.html");
  });

  it("renders adoc, rst and djot notes through the same pipeline into the package", async () => {
    const files: Record<string, string> = {
      "g/Guide.adoc": "= Guide\n\nHello AsciiDoc.\n",
      "r/List.rst": "See `Two <b/Two.md>`_.\n",
      "d/Note.djot": "See [Two](b/Two.md).\n",
      "b/Two.md": "Body.",
    };
    const { app } = makeApp(files, {});
    const result = await buildExportSite(app, "Formats", [...Object.keys(files)], {
      includeImages: false,
      preserveInternalLinks: true,
    });
    expect(result.failed).toEqual([]);
    const zip = await JSZip.loadAsync(result.bytes);
    expect(Object.keys(zip.files).sort()).toEqual([
      "b-Two.html",
      "d-Note.html",
      "g-Guide.html",
      "index.html",
      "r-List.html",
    ]);
    const guide = await zip.file("g-Guide.html")!.async("string");
    expect(guide).toContain("Hello AsciiDoc.");
    const rst = await zip.file("r-List.html")!.async("string");
    expect(rst).toContain('href="./b-Two.html"');
    const djot = await zip.file("d-Note.html")!.async("string");
    expect(djot).toContain('href="./b-Two.html"');
    const index = await zip.file("index.html")!.async("string");
    expect(index).toContain('<a href="./g-Guide.html">Guide</a>');
  });

  it("only reads the vault (read-only export)", async () => {
    const { app, vault } = makeApp(FILES, BINARIES);
    const snapshot = JSON.stringify(vault.files);
    await buildExportSite(app, "Pack", ["a/One.md", "b/Two.md"], {
      includeImages: true,
      preserveInternalLinks: true,
    });
    expect(JSON.stringify(vault.files)).toBe(snapshot);
    expect(vault.reads.length).toBeGreaterThan(0);
    // the fake vault exposes no write surface at all — any write would throw
    expect(Object.keys(app.vault)).not.toContain("write");
  });

  it("leaves local adoc images as external references when images are excluded", async () => {
    const { app } = makeApp({ "guide.adoc": "" }, { "logo.png": PNG_BYTES });
    const html = await inlineAdocImages(app, "guide.adoc", '<img src="logo.png" alt="Logo">', {
      inline: false,
    });
    const img = new DOMParser().parseFromString(html, "text/html").querySelector("img")!;
    expect(img.getAttribute("src")).toBe("logo.png");
    expect(img.getAttribute("alt")).toBe("Logo");
    expect(img.classList.contains("geode-embed-failed")).toBe(true);
    expect(html).not.toContain("data:image");
  });
});

describe("#400 exportNotesSite feedback", () => {
  const files: Record<string, string> = {
    "a/One.md": "# One\n\nBody.",
    "b/Two.adoc": "= Two\n\nBody.",
  };

  it("saves the ZIP through the download channel and reports the package", async () => {
    delete (window as Record<string, unknown>).__TAURI_INTERNALS__;
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const { app } = makeApp(files, {});
    await exportNotesSite(app, "50 Project", ["a/One.md", "b/Two.adoc"], {
      includeImages: false,
      preserveInternalLinks: false,
    });
    expect(click).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledOnce();
    const notice = document.querySelector('[data-testid="export-notice"]');
    expect(notice?.textContent).toContain("50 Project.zip");
  });

  it("reports per-file failures in the notice and still saves the healthy pages", async () => {
    const { app } = makeApp(files, {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await exportNotesSite(app, "Pack", ["a/One.md", "ghost/Missing.md"], {
      includeImages: false,
      preserveInternalLinks: false,
    });
    expect(click).toHaveBeenCalledOnce();
    const notice = document.querySelector('[data-testid="export-notice"]');
    expect(notice?.textContent).toContain("Pack.zip");
    expect(notice?.textContent).toContain("1");
  });

  it("shows an error notice when nothing can be exported", async () => {
    const { app } = makeApp(files, {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await exportNotesSite(app, "Pack", ["only/Attachment.png"], {
      includeImages: false,
      preserveInternalLinks: false,
    });
    expect(click).not.toHaveBeenCalled();
    const notice = document.querySelector('[data-testid="export-notice"]');
    expect(notice?.classList.contains("is-error")).toBe(true);
  });
});

describe("#400 UI wiring", () => {
  it("wires the explorer folder menu, the search results button and the dialog host", () => {
    expect(read("../src/features/explorer/Explorer.tsx")).toContain(
      'data-testid="explorerctx-export-folder-site"',
    );
    expect(read("../src/features/explorer/Explorer.tsx")).toContain("exportSiteRequest");
    expect(read("../src/features/search/SearchPanel.tsx")).toContain('data-testid="search-export"');
    expect(read("../src/features/search/SearchPanel.tsx")).toContain("exportSiteRequest");
    expect(read("../src/app/App.tsx")).toContain("<ExportSiteDialog");
    expect(read("../src/features/settings/settingsSearch.ts")).toContain(
      "settings-export-preserve-internal-links",
    );
  });
});
