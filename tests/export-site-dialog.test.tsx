// @vitest-environment jsdom
/**
 * #400 — the batch HTML site export options dialog.
 *
 *  - opens from the workspace one-shot `exportSiteRequest` and stays hidden
 *    otherwise;
 *  - offers the "include images" opt-in (off by default so large attachment
 *    folders never silently bloat the ZIP) and the internal-link option wired
 *    to the persisted `geode.exportPreserveInternalLinks` setting;
 *  - confirm hands the chosen options to the exporter and clears the request;
 *    cancel clears the request without exporting.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext, type GeodeApp } from "@app/AppContext";
import { Store } from "@core/store";
import { exportPreserveInternalLinks, setExportPreserveInternalLinks } from "@core/exportSettings";

const { exportNotesSite } = vi.hoisted(() => ({
  exportNotesSite: vi.fn(async () => undefined),
}));
vi.mock("@features/export/exportSite", () => ({ exportNotesSite }));

import { ExportSiteDialog } from "@features/export/ExportSiteDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ExportRequest {
  title: string;
  paths: string[];
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let request: Store<ExportRequest | null>;
let app: GeodeApp;

beforeEach(() => {
  localStorage.clear();
  exportPreserveInternalLinks.set(false);
  exportNotesSite.mockClear();
  request = new Store<ExportRequest | null>(null);
  app = { workspace: { exportSiteRequest: request } } as unknown as GeodeApp;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
});

function render(): void {
  act(() => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(ExportSiteDialog)));
  });
}

function byTestId(id: string): HTMLElement | null {
  return host!.querySelector(`[data-testid="${id}"]`);
}

function click(el: Element | null): void {
  act(() => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("#400 ExportSiteDialog", () => {
  it("stays hidden without a request and opens with both options", () => {
    render();
    expect(byTestId("export-site-dialog")).toBeNull();

    act(() => request.set({ title: "50 Project", paths: ["a.md", "b.md"] }));
    expect(byTestId("export-site-dialog")).not.toBeNull();
    expect((byTestId("export-site-include-images") as HTMLInputElement).checked).toBe(false);
    expect((byTestId("export-site-preserve-links") as HTMLInputElement).checked).toBe(false);
  });

  it("starts the link option from the persisted setting", () => {
    setExportPreserveInternalLinks(true);
    render();
    act(() => request.set({ title: "X", paths: ["a.md"] }));
    expect((byTestId("export-site-preserve-links") as HTMLInputElement).checked).toBe(true);
    expect((byTestId("export-site-include-images") as HTMLInputElement).checked).toBe(false);
  });

  it("confirm exports with the chosen options and clears the request", () => {
    render();
    act(() => request.set({ title: "50 Project", paths: ["a.md", "b.md"] }));
    click(byTestId("export-site-include-images"));
    expect((byTestId("export-site-include-images") as HTMLInputElement).checked).toBe(true);
    click(byTestId("export-site-preserve-links"));
    expect(exportPreserveInternalLinks.get()).toBe(true);
    expect(localStorage.getItem("geode.exportPreserveInternalLinks")).toBe("true");

    click(byTestId("export-site-confirm"));
    expect(exportNotesSite).toHaveBeenCalledWith(app, "50 Project", ["a.md", "b.md"], {
      includeImages: true,
      preserveInternalLinks: true,
    });
    expect(request.get()).toBeNull();
    expect(byTestId("export-site-dialog")).toBeNull();
  });

  it("cancel closes without exporting", () => {
    render();
    act(() => request.set({ title: "X", paths: ["a.md"] }));
    click(byTestId("export-site-cancel"));
    expect(exportNotesSite).not.toHaveBeenCalled();
    expect(request.get()).toBeNull();
    expect(byTestId("export-site-dialog")).toBeNull();
  });
});
