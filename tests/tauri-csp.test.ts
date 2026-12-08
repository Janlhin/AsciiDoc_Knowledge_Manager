import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type CspMap = Record<string, string | string[]>;

const tauriConfig = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
) as {
  app?: { security?: { csp?: CspMap | string | null } };
};

const csp = tauriConfig.app?.security?.csp;

function sources(directive: string): string[] {
  if (csp === null || typeof csp !== "object") return [];
  const value = csp[directive];
  const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return entries
    .filter((entry): entry is string => typeof entry === "string")
    .flatMap((entry) => entry.trim().split(/\s+/))
    .filter((entry) => entry.length > 0);
}

function expectSources(directive: string, expected: string[]): void {
  expect(sources(directive).sort(), `${directive} sources`).toEqual([...expected].sort());
}

describe("Tauri renderer CSP", () => {
  it("is enabled with an explicit directive map", () => {
    expect(csp).not.toBeNull();
    expect(typeof csp).toBe("object");
  });

  it("denies navigation pivots and remote objects", () => {
    expectSources("default-src", ["'self'"]);
    expectSources("base-uri", ["'none'"]);
    expectSources("form-action", ["'none'"]);
    // PDF preview uses a local <embed src="blob:...">; everything else is blocked.
    expectSources("object-src", ["blob:"]);
  });

  it("allows only app origins and Tauri IPC for connect-src", () => {
    expectSources("connect-src", [
      "'self'",
      "ipc:",
      "http://ipc.localhost",
      "ws://localhost:1420",
    ]);
  });

  it("keeps the concrete resource allowlist needed by existing previews", () => {
    expectSources("script-src", ["'self'", "'unsafe-inline'", "'unsafe-eval'"]);
    expectSources("style-src", ["'self'", "'unsafe-inline'"]);
    expectSources("img-src", ["'self'", "data:", "blob:"]);
    expectSources("font-src", ["'self'", "data:"]);
    expectSources("media-src", ["'self'", "blob:", "data:"]);
    expectSources("worker-src", ["'self'", "blob:"]);
    expectSources("frame-src", ["'self'", "blob:"]);
  });

  it("documents the deliberate relaxations", () => {
    const doc = readFileSync(new URL("../docs/SECURITY.md", import.meta.url), "utf8");
    for (const term of [
      "unsafe-inline",
      "unsafe-eval",
      "object-src 'blob:'",
      "ws://localhost:1420",
      "WebView2",
    ]) {
      expect(doc, `SECURITY.md must explain ${term}`).toContain(term);
    }
  });
});
