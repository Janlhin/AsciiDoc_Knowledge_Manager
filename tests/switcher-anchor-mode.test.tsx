// @vitest-environment jsdom
/**
 * Issue #383 — Quick Switcher `@anchor` / `anchor:` operator, configurable
 * result cap and approximate-anchor labelling.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import {
  setSwitcherAnchorModeEnabled,
  setSwitcherMaxResults,
  switcherAnchorModeEnabled,
  switcherMaxResults,
} from "@core/appearance";
import { setLocale } from "@core/i18n";
import { parseAsciiDoc } from "@core/parsers/asciidoc";
import {
  searchAnchors,
  searchBlocks,
  searchHeadings,
  stripSigil,
  switcherMode,
} from "@core/search/switcherSearch";
import { Store } from "@core/store";
import type { AnchorRef, BlockRef, HeadingRef, NoteMetadata } from "@core/types";
import { QuickSwitcher } from "@features/palette/QuickSwitcher";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function meta(
  path: string,
  anchors: AnchorRef[] = [],
  headings: HeadingRef[] = [],
  blocks: BlockRef[] = [],
): NoteMetadata {
  return {
    path,
    links: [],
    tags: [],
    headings,
    blocks,
    footnotes: [],
    footnoteRefs: [],
    aliases: [],
    contentLength: 1000,
    anchors,
  };
}

function anchor(id: string, from: number, exact = false): AnchorRef {
  return { id, from, line: 1, kind: "explicit", exact };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  setLocale("en");
  setSwitcherAnchorModeEnabled(true);
  setSwitcherMaxResults(100);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
});

describe("switcherMode / stripSigil — @ and anchor: (#383)", () => {
  it("recognises @ and anchor: as anchor mode and strips the operator", () => {
    expect(switcherMode("@spec-flow")).toBe("anchor");
    expect(switcherMode("anchor:spec-flow")).toBe("anchor");
    expect(switcherMode("ANCHOR:spec-flow")).toBe("anchor");
    expect(stripSigil("@spec-flow")).toBe("spec-flow");
    expect(stripSigil("anchor:spec-flow")).toBe("spec-flow");
    expect(stripSigil("anchor: spec-flow")).toBe("spec-flow");
  });

  it("does not change #/^/file modes", () => {
    expect(switcherMode("# Intro")).toBe("heading");
    expect(switcherMode("^block-1")).toBe("block");
    expect(switcherMode("spec-flow")).toBe("file");
    expect(stripSigil("# Intro")).toBe("Intro");
    expect(stripSigil("^block-1")).toBe("block-1");
  });

  it("falls back to file mode when switcherAnchorModeEnabled is false", () => {
    setSwitcherAnchorModeEnabled(false);
    expect(switcherAnchorModeEnabled.get()).toBe(false);
    expect(switcherMode("@spec-flow", false)).toBe("file");
    expect(switcherMode("anchor:spec-flow", false)).toBe("file");
    expect(switcherMode("# Intro", false)).toBe("heading");
  });
});

describe("searchAnchors (#383)", () => {
  it("finds [[id]] and [#id] anchors from real AsciiDoc metadata with exact=false", () => {
    const source = "= Spec\n\n[[spec-flow]]\nA section.\n\n[#spec-flow-alt,role=x]\nAnother.\n";
    const parsed = parseAsciiDoc("spec.adoc", source);
    expect(parsed.anchors?.map((a) => a.id)).toEqual(["spec-flow", "spec-flow-alt"]);
    expect(parsed.anchors?.every((a) => a.exact === false)).toBe(true);

    const hits = searchAnchors([parsed], "spec-flow", null);
    expect(hits.map((h) => h.anchor.id)).toEqual(["spec-flow", "spec-flow-alt"]);
    expect(hits.every((h) => h.path === "spec.adoc")).toBe(true);
    expect(hits[0]?.indices).toEqual(Array.from({ length: "spec-flow".length }, (_, i) => i));
    expect(hits[0]?.anchor.from).toBe(source.indexOf("[[spec-flow]]"));
    expect(hits[1]?.anchor.from).toBe(source.indexOf("[#spec-flow-alt"));
  });

  it("browse mode (empty query) prioritises the active file and respects cap", () => {
    const metas = [
      meta("a.adoc", [anchor("a1", 1), anchor("a2", 2)]),
      meta("b.adoc", [anchor("b1", 1), anchor("b2", 2)]),
    ];
    expect(searchAnchors(metas, "", "b.adoc", 3).map((h) => `${h.path}:${h.anchor.id}`)).toEqual([
      "b.adoc:b1",
      "b.adoc:b2",
      "a.adoc:a1",
    ]);
  });

  it("ranks exact anchors above approximate ones on an equal fuzzy score", () => {
    const metas = [
      meta("approx.adoc", [anchor("spec-flow", 10, false)]),
      meta("exact.adoc", [anchor("spec-flow", 20, true)]),
    ];
    expect(searchAnchors(metas, "spec-flow", null).map((h) => h.path)).toEqual([
      "exact.adoc",
      "approx.adoc",
    ]);
  });
});

describe("switcherMaxResults replaces the hardcoded CAP (#383)", () => {
  it("defaults to 100 and is persisted through setSwitcherMaxResults", () => {
    expect(switcherMaxResults.get()).toBe(100);
    setSwitcherMaxResults(25);
    expect(localStorage.getItem("geode.switcherMaxResults")).toBe("25");
    expect(switcherMaxResults.get()).toBe(25);
  });

  it("caps heading, block and anchor searches by the setting", () => {
    const metas = [
      meta(
        "many.adoc",
        Array.from({ length: 12 }, (_, i) => anchor(`anc-${i}`, i)),
        Array.from({ length: 12 }, (_, i) => ({ level: 2, text: `Heading ${i}`, from: i })),
        Array.from({ length: 12 }, (_, i) => ({ id: `blk-${i}`, from: i, to: i + 5 })),
      ),
    ];
    setSwitcherMaxResults(3);
    expect(searchAnchors(metas, "", null)).toHaveLength(3);
    expect(searchHeadings(metas, "", null)).toHaveLength(3);
    expect(searchBlocks(metas, "", null)).toHaveLength(3);
    expect(searchAnchors(metas, "anc-", null)).toHaveLength(3);
    expect(searchHeadings(metas, "Heading", null)).toHaveLength(3);
    expect(searchBlocks(metas, "blk-", null)).toHaveLength(3);
  });
});

function makeApp(metas: NoteMetadata[]) {
  const openFile = vi.fn();
  const requestReveal = vi.fn();
  const app = {
    vault: {
      tree: new Store({ children: [] }),
      getFiles: () => [],
      getIndexableFiles: () => [],
    },
    metadata: {
      getAll: () => metas,
      getAliasMap: () => new Map(),
      resolveSubpath: () => null,
    },
    workspace: {
      state: new Store({ root: { children: [] } }),
      getActiveFile: () => null,
      openFile,
      requestReveal,
      closeModal: vi.fn(),
    },
  };
  return { app, openFile, requestReveal };
}

async function renderSwitcher(metas: NoteMetadata[]) {
  const { app, openFile, requestReveal } = makeApp(metas);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app as never }, createElement(QuickSwitcher)));
  });
  const input = host.querySelector('[data-testid="switcher-input"]') as HTMLInputElement;
  const type = async (value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const press = async (key: string) => {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  };
  const items = () => Array.from(host?.querySelectorAll('[data-testid="switcher-item"]') ?? []);
  return { input, type, press, items, openFile, requestReveal };
}

describe("QuickSwitcher anchor mode UI (#383)", () => {
  beforeEach(() => {
    setLocale("zh");
  });

  it("lists @ matches, labels approximate anchors and reveals the anchor offset", async () => {
    const metas = [
      meta("spec.adoc", [anchor("spec-flow", 42, false), anchor("spec-flow-exact", 99, true)]),
    ];
    const ui = await renderSwitcher(metas);
    await ui.type("@spec-flow");

    const rows = ui.items();
    expect(rows).toHaveLength(2);
    const approx = host?.querySelector('[data-anchor-id="spec-flow"]');
    const exact = host?.querySelector('[data-anchor-id="spec-flow-exact"]');
    expect(approx?.textContent).toContain("近似");
    expect(exact?.textContent).not.toContain("近似");
    expect(exact?.getAttribute("data-anchor-exact")).toBe("true");

    await ui.press("Enter");
    expect(ui.openFile).toHaveBeenCalledWith("spec.adoc");
    expect(ui.requestReveal).toHaveBeenCalledWith("spec.adoc", 42, 42);
  });

  it("supports the anchor: operator", async () => {
    const ui = await renderSwitcher([meta("spec.adoc", [anchor("spec-flow", 7, false)])]);
    await ui.type("anchor:spec-flow");
    expect(ui.items()).toHaveLength(1);
    expect(ui.items()[0]?.textContent).toContain("spec-flow");
    expect(ui.items()[0]?.textContent).toContain("近似");
  });

  it("does not enter anchor mode when switcherAnchorModeEnabled is false", async () => {
    setSwitcherAnchorModeEnabled(false);
    const ui = await renderSwitcher([meta("spec.adoc", [anchor("spec-flow", 7, false)])]);
    await ui.type("@spec-flow");
    expect(host?.querySelector("[data-anchor-id]")).toBeNull();
    expect(host?.querySelector('[data-testid="switcher-approx"]')).toBeNull();
  });

  it("respects the configured result cap in the rendered list", async () => {
    setSwitcherMaxResults(2);
    const metas = [
      meta("spec.adoc", [
        anchor("anc-1", 1),
        anchor("anc-2", 2),
        anchor("anc-3", 3),
        anchor("anc-4", 4),
      ]),
    ];
    const ui = await renderSwitcher(metas);
    await ui.type("@anc-");
    expect(ui.items()).toHaveLength(2);
  });
});
