import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const script = readFileSync(
  new URL("../scripts/verify-sandbox-webview2.mjs", import.meta.url),
  "utf8",
);

interface BridgeEntry {
  tag: string;
  method: string;
  status: "fulfilled" | "rejected";
}

/** Evaluate the real gate's `checks` object against a controlled guest report. */
function evaluateChecks(bridge: BridgeEntry[]): Record<string, boolean> {
  const start = script.indexOf("  const bridge = (tag) =>");
  const end = script.indexOf("  result.checks = checks;", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const segment = script.slice(start, end);
  const result = {
    cspProbeHits: 0,
    host: {
      observed: { isConnected: true, origin: "null", sourceMatches: true },
      denied: [{ name: "SandboxProtocolError", message: "denied" }],
      rejected: ["source", "origin", "channel"],
    },
    bridge: {
      roundTrip: {
        status: "fulfilled",
        value: { echo: { text: "hello", isDate: true, isUint8Array: true }, via: "guest" },
      },
      cloneFunction: { status: "rejected" },
      cloneDom: { status: "rejected" },
    },
    inbound: {
      rejectedReasons: ["source", "origin", "channel"],
      cloneRejectsDom: true,
      originGuard: { nullExact: true, wildcard: false, exactHttp: true },
      parseRejectsNonPlain: true,
      wildcardRejected: true,
    },
    dispose: { disconnected: true, pending: { status: "rejected", message: "sandbox disposed" } },
  };
  const g = {
    origin: "null",
    isolation: {
      parentDocument: "ERR:SecurityError",
      topDocument: "ERR:SecurityError",
      localStorage: "ERR:SecurityError",
      sessionStorage: "ERR:SecurityError",
      cookie: "",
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
        { effectiveDirective: "connect-src" },
        { effectiveDirective: "script-src" },
        { effectiveDirective: "frame-src" },
      ],
    },
    bridge,
  };
  const run = new Function("result", "g", `${segment}\nreturn checks;`) as (
    r: unknown,
    guest: unknown,
  ) => Record<string, boolean>;
  return run(result, g);
}

function bridgeWith(plainStatus: "fulfilled" | "rejected", fnStatus: "fulfilled" | "rejected"): BridgeEntry[] {
  return [
    { tag: "ready", method: "ready", status: "fulfilled" },
    { tag: "vault.read.plain", method: "vault.read", status: plainStatus },
    { tag: "vault.write", method: "vault.write", status: "rejected" },
    { tag: "requestUrl", method: "requestUrl", status: "rejected" },
    { tag: "unknown.method", method: "unknown.method", status: "rejected" },
    { tag: "vault.read.non-cloneable", method: "vault.read", status: fnStatus },
  ];
}

describe("verify-sandbox-webview2 non-cloneable gate", () => {
  it("tags the two vault.read guest calls distinctly", () => {
    const match = /var calls = (\[[\s\S]*?\]);/.exec(script);
    expect(match).not.toBeNull();
    const calls = new Function(`return ${match![1]};`)() as Array<
      [string, Record<string, unknown> | undefined, string]
    >;
    const tags = calls.map((c) => c[2]);
    expect(new Set(tags).size).toBe(calls.length);
    const reads = calls.filter((c) => c[0] === "vault.read");
    expect(reads).toHaveLength(2);
    expect(reads[0][2]).toBe("vault.read.plain");
    expect(reads[1][2]).toBe("vault.read.non-cloneable");
    expect(typeof reads[1][1]?.path).toBe("function");
  });

  it("passes only when the function-argument call is rejected and the plain call is fulfilled", () => {
    const checks = evaluateChecks(bridgeWith("fulfilled", "rejected"));
    expect(checks["declared-capability-roundtrip"]).toBe(true);
    expect(checks["non-cloneable-guest-params-rejected"]).toBe(true);
  });

  it("fails when the plain call is rejected and the function-argument call is allowed", () => {
    const checks = evaluateChecks(bridgeWith("rejected", "fulfilled"));
    expect(checks["declared-capability-roundtrip"]).toBe(false);
    expect(checks["non-cloneable-guest-params-rejected"]).toBe(false);
  });

  it("fails when both calls are rejected", () => {
    const checks = evaluateChecks(bridgeWith("rejected", "rejected"));
    expect(checks["non-cloneable-guest-params-rejected"]).toBe(false);
  });

  it("fails when the function-argument call is allowed", () => {
    const checks = evaluateChecks(bridgeWith("fulfilled", "fulfilled"));
    expect(checks["non-cloneable-guest-params-rejected"]).toBe(false);
  });
});
