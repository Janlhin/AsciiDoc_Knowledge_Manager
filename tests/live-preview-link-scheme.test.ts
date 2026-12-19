// @vitest-environment jsdom
/**
 * F-01 regression: the editor live-preview markdown-link click path must
 * re-check the URL scheme before opening a target. Blocked schemes
 * (`javascript:`, `data:`, `vbscript:`, `file:`, …) — including mixed-case,
 * whitespace/control-character and entity-encoded variants — must never reach
 * `window.open`; allowlisted schemes plus same-document anchors,
 * protocol-relative URLs and app-relative paths stay usable.
 */
import { describe, expect, it } from "vitest";
import { normalizeSafeUrl, isSafeUrl } from "@core/urlSafety";
import { previewExternalUrl } from "@features/editor/livePreview";

const BLOCKED = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "  javascript:alert(1)",
  "\tjava\nscript:alert(1)",
  "&#x6a;avascript:alert(1)",
  "&#106;avascript:alert(1)",
  "javascript&colon;alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "data:image/png;base64,AAA",
  "vbscript:msgbox(1)",
  "file:///etc/passwd",
  "blob:uuid",
  "about:blank",
];

const ALLOWED: Array<[string, string]> = [
  ["https://example.com/a?b=1", "https://example.com/a?b=1"],
  ["http://example.com", "http://example.com"],
  ["mailto:a@example.com", "mailto:a@example.com"],
  ["tel:+15551234567", "tel:+15551234567"],
  ["#intro", "#intro"],
  ["//example.com/x", "//example.com/x"],
  ["notes/My Note.md", "notes/My Note.md"],
  ["./relative.md", "./relative.md"],
  ["../other/x.md", "../other/x.md"],
];

describe("F-01 — live-preview link scheme allowlist", () => {
  it.each(BLOCKED)("rejects blocked scheme: %s", (url) => {
    expect(normalizeSafeUrl(url)).toBeNull();
    expect(isSafeUrl(url)).toBe(false);
    expect(previewExternalUrl(url)).toBeNull();
  });

  it.each(ALLOWED)("keeps allowed target: %s", (url, expected) => {
    expect(normalizeSafeUrl(url)).toBe(expected);
    expect(isSafeUrl(url)).toBe(true);
    expect(previewExternalUrl(url)).toBe(expected);
  });

  it("treats an empty / fragment-only target as inert", () => {
    expect(normalizeSafeUrl("")).toBe("#");
    expect(normalizeSafeUrl("#")).toBe("#");
    expect(previewExternalUrl(null)).toBeNull();
    expect(previewExternalUrl("#")).toBeNull();
    expect(previewExternalUrl("")).toBeNull();
  });
});
