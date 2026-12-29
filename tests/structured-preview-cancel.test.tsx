// @vitest-environment jsdom
/**
 * #267 / #268 — cancellation, resource disposal and text-only rendering for
 * SubtitlePreview, CsvPreview and OdtPreview.
 */
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  submit: vi.fn(),
  grid: vi.fn(),
  destroy: vi.fn(),
  createObjectURL: vi.fn(),
  revokeObjectURL: vi.fn(),
}));

vi.mock("@app/AppContext", () => ({
  useApp: () => ({ vault: { readBinary: mocks.read } }),
}));
vi.mock("@core/i18n", () => ({
  useI18n: () => (s: string, params?: Record<string, string | number>) =>
    params ? `${s}:${Object.values(params).join(",")}` : s,
}));
vi.mock("@core/workers/workerPool", async (importOriginal) => ({
  ...await importOriginal<typeof import("@core/workers/workerPool")>(),
  workerPool: { submit: mocks.submit, hasActiveKind: () => false },
}));
vi.mock("jspreadsheet-ce", () => ({
  default: Object.assign(mocks.grid, { destroy: mocks.destroy }),
}));

import { SubtitlePreview } from "../src/features/attachment/SubtitlePreview";
import { CsvPreview } from "../src/features/attachment/CsvPreview";
import { OdtPreview } from "../src/features/attachment/OdtPreview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
type PreviewComponent = typeof SubtitlePreview | typeof CsvPreview | typeof OdtPreview;

async function mount(Component: PreviewComponent, path: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Component, { path }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    host,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

beforeEach(() => {
  mocks.read.mockReset();
  mocks.submit.mockReset();
  mocks.grid.mockReset();
  mocks.destroy.mockReset();
  mocks.grid.mockReturnValue([]);
  mocks.createObjectURL.mockReset();
  mocks.revokeObjectURL.mockReset();
  Object.defineProperty(URL, "createObjectURL", {
    value: mocks.createObjectURL,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: mocks.revokeObjectURL,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  document.body.innerHTML = "";
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

describe("cancellation before async read settles", () => {
  it.each([
    ["subtitle", SubtitlePreview, "film.ass"],
    ["csv", CsvPreview, "table.csv"],
    ["odt", OdtPreview, "doc.odt"],
  ])("%s preview does not start work after unmount", async (_name, Component, path) => {
    let finish!: (bytes: Uint8Array) => void;
    mocks.read.mockReturnValue(new Promise<Uint8Array>((resolve) => { finish = resolve; }));
    const view = await mount(Component, path);
    await view.unmount();
    await act(async () => {
      finish(enc("data"));
      await Promise.resolve();
    });
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.grid).not.toHaveBeenCalled();
  });
});

describe("CSV worker cancel and grid disposal", () => {
  it("aborts an in-flight worker task on unmount", async () => {
    mocks.read.mockResolvedValue(enc("a,b\n1,2\n"));
    let signal: AbortSignal | undefined;
    mocks.submit.mockImplementation((options: { signal: AbortSignal }) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("canceled")));
      });
    });
    const view = await mount(CsvPreview, "table.csv");
    expect(signal?.aborted).toBe(false);
    await view.unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("renders plain text cells and releases the jspreadsheet grid on unmount", async () => {
    mocks.read.mockResolvedValue(enc('name,value\n"<img src=x onerror=alert(1)>",=1+1\n'));
    mocks.submit.mockImplementation(async (options: { payload: { text: string } }) => {
      const { parseCsv } = await import("../src/features/attachment/csvParser");
      return parseCsv(options.payload.text);
    });
    const view = await mount(CsvPreview, "table.csv");
    expect(view.host.querySelector('[data-testid="csv-preview"]')).not.toBeNull();
    expect(mocks.grid).toHaveBeenCalledTimes(1);
    const options = mocks.grid.mock.calls[0][1] as {
      parseFormulas: boolean;
      worksheets: { data: string[][]; editable: boolean }[];
    };
    expect(options.worksheets[0].editable).toBe(false);
    expect(options.parseFormulas).toBe(false);
    expect(options.worksheets[0].data[1][0]).toBe('<img src=x onerror=alert(1)>');
    await view.unmount();
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
  });
});

describe("subtitle text-only rendering", () => {
  it("renders dialogue as a React text node and updates the stage on selection", async () => {
    mocks.read.mockResolvedValue(enc(
      "1\n00:00:01,000 --> 00:00:02,000\nsafe <img src=x onerror=alert(1)> text\n\n" +
      "2\n00:00:03,000 --> 00:00:04,000\nSecond line",
    ));
    const view = await mount(SubtitlePreview, "film.srt");
    expect(view.host.querySelector("img")).toBeNull();
    expect(view.host.querySelector('[data-testid="subtitle-stage"]')?.textContent)
      .toContain("safe <img src=x onerror=alert(1)> text");
    const cues = view.host.querySelectorAll('[data-testid="subtitle-cue"]');
    expect(cues.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      (cues[1] as HTMLButtonElement).click();
    });
    expect(view.host.querySelector('[data-testid="subtitle-stage"]')?.textContent).toContain("Second line");
    await view.unmount();
  });
});

describe("ODT read-only rendering and URL hygiene", () => {
  it("unpacks content.xml and renders React text nodes without any blob URL", async () => {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    zip.file(
      "content.xml",
      '<?xml version="1.0"?><office:document ' +
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
      "<office:body><office:text>" +
      "<text:h text:outline-level=\"1\">Heading</text:h>" +
      "<text:p>Body &lt;script&gt;alert(1)&lt;/script&gt;</text:p>" +
      "</office:text></office:body></office:document>",
    );
    mocks.read.mockResolvedValue(await zip.generateAsync({ type: "uint8array" }));
    const view = await mount(OdtPreview, "doc.odt");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(view.host.querySelector("h1")?.textContent).toBe("Heading");
    expect(view.host.querySelector("p")?.textContent).toContain("<script>alert(1)</script>");
    expect(view.host.querySelector("script")).toBeNull();
    expect(mocks.createObjectURL).not.toHaveBeenCalled();
    await view.unmount();
    expect(mocks.revokeObjectURL).not.toHaveBeenCalled();
  });
});
