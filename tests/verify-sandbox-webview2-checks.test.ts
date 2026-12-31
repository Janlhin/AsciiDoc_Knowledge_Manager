import { describe, expect, it } from "vitest";
import {
  evaluateSandboxChecks,
  type SandboxWebView2Result,
} from "../scripts/sandbox-webview2-checks.ts";

/** Result shape of a passing WebView2 contract run (phase 3 facade). */
function passingResult(): SandboxWebView2Result {
  return {
    host: {
      crossOriginIsolated: true,
      origin: "http://localhost:1432",
      servedCsp: "default-src 'self'",
      coop: "same-origin",
      coep: "require-corp",
      iframeSandbox: "allow-scripts",
      hasSrcdoc: true,
      expectedOrigin: "null",
      observed: { origin: "null", sourceMatches: true, isConnected: true },
      denied: [{ name: "PermissionDeniedError", message: "denied" }],
    },
    guest: {
      origin: "null",
      crossOriginIsolated: false,
      isolation: {
        parentDocument: "ERR:SecurityError",
        topDocument: "ERR:SecurityError",
        localStorage: "ERR:SecurityError",
        sessionStorage: "ERR:SecurityError",
        cookie: "ERR:SecurityError",
        geodeFrozen: true,
        geodeKeys: ["call", "registerCommand", "unregisterCommand", "onEvent", "offEvent"],
        hiddenBridgeKeys: ["vault", "network", "clipboard", "ui"],
        hiddenBridgeFrozen: true,
        hiddenBridgeCallable: true,
        fetchGlobal: "undefined",
        xhrGlobal: "undefined",
        workerGlobal: "undefined",
      },
      csp: {
        eval: "ERR:EvalError",
        violations: [
          { effectiveDirective: "connect-src", blockedURI: "http://localhost:1432" },
          { effectiveDirective: "script-src-elem", blockedURI: "http://localhost:1432" },
          { effectiveDirective: "frame-src", blockedURI: "http://localhost:1432" },
        ],
      },
      bridge: [
        { tag: "ready", method: "ready", status: "fulfilled" },
        { tag: "vault.read.plain", method: "vault.read", status: "fulfilled" },
        { tag: "vault.write", status: "rejected" },
        { tag: "requestUrl", status: "rejected" },
        { tag: "unknown.method", status: "rejected" },
        { tag: "vault.read.non-cloneable", method: "vault.read", status: "rejected" },
      ],
    },
    bridge: {
      roundTrip: {
        status: "fulfilled",
        value: {
          via: "guest",
          echo: { text: "hello", isDate: true, isUint8Array: true },
        },
      },
      cloneFunction: { status: "rejected" },
      cloneDom: { status: "rejected" },
    },
    inbound: {
      rejectedReasons: ["source", "origin", "channel"],
      originGuard: { nullExact: true, wildcard: false, exactHttp: true },
      parseRejectsNonPlain: true,
      cloneRejectsDom: true,
      wildcardRejected: true,
    },
    dispose: { disconnected: true, pending: { status: "rejected", message: "sandbox disposed" } },
    cspProbeHits: 0,
  };
}

describe("WebView2 sandbox contract checks — cross-origin isolation", () => {
  it("passes all checks with COOP/COEP and an isolated host", () => {
    const { checks, summary, facade } = evaluateSandboxChecks(passingResult());
    expect(facade.phase).toBe("phase3");
    expect(summary.failed).toEqual([]);
    expect(checks["cross-origin-isolated"]).toBe(true);
    expect(checks["coop-coep-isolation-headers"]).toBe(true);
    expect(checks["iframe-loads-under-current-csp-and-coep"]).toBe(true);
  });

  it("fails when COOP/COEP headers are removed from tauri.conf.json", () => {
    const result = passingResult();
    // Removing `app.security.headers` leaves the iframe loadable and CSP intact,
    // but the host loses cross-origin isolation (and thus SAB capability).
    result.host.crossOriginIsolated = false;
    result.host.coop = undefined;
    result.host.coep = undefined;
    const { checks, summary } = evaluateSandboxChecks(result);
    expect(checks["iframe-loads-under-current-csp-and-coep"]).toBe(false);
    expect(checks["cross-origin-isolated"]).toBe(false);
    expect(checks["coop-coep-isolation-headers"]).toBe(false);
    expect(summary.failed).toContain("cross-origin-isolated");
    expect(summary.failed).toContain("coop-coep-isolation-headers");
  });

  it("fails on weakened COOP/COEP header values", () => {
    const result = passingResult();
    result.host.coop = "unsafe-none";
    result.host.coep = "credentialless";
    const { checks } = evaluateSandboxChecks(result);
    expect(checks["coop-coep-isolation-headers"]).toBe(false);
    expect(checks["iframe-loads-under-current-csp-and-coep"]).toBe(false);
  });

  it("fails when the opaque guest iframe becomes cross-origin isolated", () => {
    const result = passingResult();
    result.guest!.crossOriginIsolated = true;
    const { checks } = evaluateSandboxChecks(result);
    expect(checks["cross-origin-isolated"]).toBe(false);
  });
});
