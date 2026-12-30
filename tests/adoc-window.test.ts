/**
 * Issue #273: stable window labels, startup `?adoc-open=&anchor=` parsing,
 * and window-host dedup / fallback semantics.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ADOC_REVEAL_EVENT,
  adocWindowLabel,
  adocWindowTitle,
  buildAdocOpenUrl,
  normalizeAdocPath,
  openAdocWindow,
  parseAdocOpenParams,
  type AdocWindowHost,
} from "@core/adocWindow";

function hostDouble(existing: string | null = null): AdocWindowHost & {
  getWindow: ReturnType<typeof vi.fn>;
  createWindow: ReturnType<typeof vi.fn>;
  emitReveal: ReturnType<typeof vi.fn>;
  setFocus: ReturnType<typeof vi.fn>;
} {
  const setFocus = vi.fn(async () => {});
  return {
    setFocus,
    getWindow: vi.fn(async (label: string) =>
      label === existing ? { setFocus } : null,
    ),
    createWindow: vi.fn(async () => {}),
    emitReveal: vi.fn(async () => {}),
  };
}

describe("adoc window — path / label / URL helpers", () => {
  it("derives a stable, Tauri-safe label from the target path", () => {
    const a = adocWindowLabel("notes/guide.adoc");
    const b = adocWindowLabel("notes/guide.adoc");
    const c = adocWindowLabel("notes/other.adoc");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^adoc-[a-z0-9]+$/);
    expect(adocWindowLabel("../escape.adoc")).toBeNull();
    expect(adocWindowLabel("/abs/path.adoc")).toBeNull();
  });

  it("round-trips the startup URL including spaces, CJK and anchor", () => {
    const path = "中文 目录/Getting Started.adoc";
    const anchor = "安装 步骤";
    const url = buildAdocOpenUrl(path, anchor);
    expect(url).toBe("?adoc-open=%E4%B8%AD%E6%96%87%20%E7%9B%AE%E5%BD%95%2FGetting%20Started.adoc&anchor=%E5%AE%89%E8%A3%85%20%E6%AD%A5%E9%AA%A4");
    expect(parseAdocOpenParams(url)).toEqual({ path, anchor });
    expect(parseAdocOpenParams(url.slice(1))).toEqual({ path, anchor });
    expect(parseAdocOpenParams(buildAdocOpenUrl(path))).toEqual({ path, anchor: "" });
  });

  it("rejects missing or unsafe startup parameters", () => {
    expect(parseAdocOpenParams("")).toBeNull();
    expect(parseAdocOpenParams("?other=1")).toBeNull();
    expect(parseAdocOpenParams("?adoc-open=")).toBeNull();
    expect(parseAdocOpenParams("?adoc-open=..%2Fsecret.adoc")).toBeNull();
    expect(parseAdocOpenParams("?adoc-open=C%3A%5Csecret.adoc")).toBeNull();
  });

  it("normalizes backslashes and leading ./ while rejecting traversal", () => {
    expect(normalizeAdocPath(".\\notes\\./guide.adoc")).toBe("notes/guide.adoc");
    expect(normalizeAdocPath("notes//guide.adoc")).toBe("notes/guide.adoc");
    expect(normalizeAdocPath("notes/../guide.adoc")).toBeNull();
    expect(normalizeAdocPath("notes\0.adoc")).toBeNull();
    expect(adocWindowTitle("dir/target.adoc")).toBe("target.adoc — ADKM");
  });
});

describe("adoc window — host dispatch", () => {
  it("creates a window with the startup URL for a new target", async () => {
    const host = hostDouble();
    expect(await openAdocWindow("notes/target.adoc", "intro", host)).toBe("created");
    expect(host.createWindow).toHaveBeenCalledTimes(1);
    const [label, options] = host.createWindow.mock.calls[0];
    expect(label).toBe(adocWindowLabel("notes/target.adoc"));
    expect(options.url).toBe(buildAdocOpenUrl("notes/target.adoc", "intro"));
    expect(options.title).toBe("target.adoc — ADKM");
    expect(options.visible).toBe(true);
    expect(host.emitReveal).not.toHaveBeenCalled();
  });

  it("deduplicates an already-open target: focus + anchor reveal event", async () => {
    const label = adocWindowLabel("notes/target.adoc")!;
    const host = hostDouble(label);
    expect(await openAdocWindow("notes/target.adoc", "intro", host)).toBe("focused");
    expect(host.createWindow).not.toHaveBeenCalled();
    expect(host.setFocus).toHaveBeenCalledTimes(1);
    expect(host.emitReveal).toHaveBeenCalledWith(label, "notes/target.adoc", "intro");
    expect(ADOC_REVEAL_EVENT).toBe("adoc:reveal-anchor");
  });

  it("degrades to unavailable when the host throws", async () => {
    const host = hostDouble();
    host.createWindow.mockRejectedValue(new Error("boom"));
    expect(await openAdocWindow("notes/target.adoc", "", host)).toBe("unavailable");
  });
});
