// @vitest-environment jsdom
/**
 * Security regression: the XLSX grid must render cell text as text, never as
 * HTML. x-data-spreadsheet used `innerHTML` for every value, so a crafted
 * workbook could inject markup. jspreadsheet-ce keeps `parseHTML` off by
 * default; these tests pin that contract.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

describe("xlsx grid renders cell values as text", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("does not create elements from an HTML-looking cell value", async () => {
    const jspreadsheet = (await import("jspreadsheet-ce")).default;
    const host = document.createElement("div");
    document.body.appendChild(host);

    const payload = '<img src=x onerror="window.__xlsxPwned=1">';
    const sheets = jspreadsheet(host as Parameters<typeof jspreadsheet.destroy>[0], {
      worksheets: [
        {
          name: "Sheet1",
          data: [[payload]],
          minDimensions: [1, 1] as [number, number],
        },
      ],
    });

    // The malicious string must appear as text only — no live <img>.
    expect(host.querySelectorAll("img")).toHaveLength(0);
    expect((window as unknown as { __xlsxPwned?: number }).__xlsxPwned).toBeUndefined();
    expect(host.textContent).toContain(payload);

    // Display is escaped, but the worksheet's data model keeps the raw value —
    // that is what we read back when saving, so no markup is written to disk.
    const worksheet = sheets[0] as unknown as { options: { data: string[][] } };
    expect(worksheet.options.data[0][0]).toBe(payload);
    jspreadsheet.destroy(host as Parameters<typeof jspreadsheet.destroy>[0]);
  });

  it("does not evaluate formula-like cells (no eval from untrusted workbooks)", async () => {
    const jspreadsheet = (await import("jspreadsheet-ce")).default;
    const host = document.createElement("div");
    document.body.appendChild(host);

    const evalSpy = vi.spyOn(globalThis, "eval");
    jspreadsheet(host as Parameters<typeof jspreadsheet.destroy>[0], {
      worksheets: [
        {
          name: "Sheet1",
          data: [["=window.__formulaPwned=1"]],
          minDimensions: [1, 1] as [number, number],
        },
      ],
      parseFormulas: false,
    });

    expect(evalSpy).not.toHaveBeenCalled();
    expect((window as unknown as { __formulaPwned?: number }).__formulaPwned).toBeUndefined();
    jspreadsheet.destroy(host as Parameters<typeof jspreadsheet.destroy>[0]);
  });
});
