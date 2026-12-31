/**
 * Pure contract-check evaluation for `scripts/verify-sandbox-webview2.mjs`.
 * Extracted so the gate assertions can be unit-tested without a WebView2
 * runtime or a .NET harness.
 */
export interface SandboxWebView2Result {
  host: {
    crossOriginIsolated?: boolean;
    origin?: string;
    servedCsp?: string;
    coop?: string;
    coep?: string;
    iframeSandbox?: string | null;
    hasSrcdoc?: boolean;
    expectedOrigin?: string;
    observed: {
      isConnected: boolean;
      origin?: string | null;
      sourceMatches?: boolean;
    };
    denied: unknown[];
    rejected?: unknown[];
  };
  guest?: {
    origin?: string;
    crossOriginIsolated?: boolean;
    isolation: {
      parentDocument?: string;
      topDocument?: string;
      localStorage?: string;
      sessionStorage?: string;
      cookie?: string;
      geodeFrozen?: boolean;
      geodeKeys?: string[];
      hiddenBridgeKeys?: string[];
      hiddenBridgeFrozen?: boolean;
      hiddenBridgeCallable?: boolean;
      fetchGlobal?: string;
      xhrGlobal?: string;
      workerGlobal?: string;
    };
    csp: {
      eval?: string;
      violations?: Array<{ effectiveDirective: string; blockedURI?: string }>;
    };
    bridge?: Array<{ tag?: string; method?: string; status: string; value?: unknown }>;
  };
  bridge: {
    roundTrip?: {
      status: string;
      value?: {
        echo?: { text?: string; isDate?: boolean; isUint8Array?: boolean };
        via?: string;
      };
    };
    cloneFunction?: { status: string };
    cloneDom?: { status: string };
  };
  inbound: {
    rejectedReasons: string[];
    originGuard: { nullExact?: boolean; wildcard?: boolean; exactHttp?: boolean };
    parseRejectsNonPlain?: boolean;
    cloneRejectsDom?: boolean;
    wildcardRejected?: boolean;
  };
  dispose: {
    disconnected?: boolean;
    pending?: { status?: string; message?: string };
  };
  cspProbeHits: number;
}

const FACADE_WHITELISTS = {
  phase1: ["call"],
  phase2: ["call", "registerCommand", "unregisterCommand", "onEvent", "offEvent"],
  phase3: ["call", "registerCommand", "unregisterCommand", "onEvent", "offEvent"],
};
const HIDDEN_BRIDGE_WHITELIST = ["vault", "network", "clipboard", "ui"];
/** Cross-origin isolation headers required for SAB in the host (tauri.conf.json / vite.config.ts). */
const EXPECTED_COOP = "same-origin";
const EXPECTED_COEP = "require-corp";
const sameKeySet = (actual: string[] | undefined, expected: string[]): boolean =>
  Array.isArray(actual) && actual.length === expected.length && expected.every((k) => actual.includes(k));

export function evaluateSandboxChecks(result: SandboxWebView2Result): {
  facade: { keys: string[] | undefined; phase: string; whitelists: typeof FACADE_WHITELISTS };
  checks: Record<string, boolean>;
  summary: { passed: number; failed: string[]; facadePhase: string };
} {
  const g = result.guest;
  const bridge = (tag: string) => g?.bridge?.find((b) => b.tag === tag);
  const facadeKeys = g?.isolation.geodeKeys;
  const hasPhase3Bridges = sameKeySet(g?.isolation.hiddenBridgeKeys, HIDDEN_BRIDGE_WHITELIST) &&
    g?.isolation.hiddenBridgeFrozen === true && g?.isolation.hiddenBridgeCallable === true;
  const facadePhase = hasPhase3Bridges ? "phase3"
    : Object.entries(FACADE_WHITELISTS).find(([phase, keys]) => phase !== "phase3" && sameKeySet(facadeKeys, keys))?.[0]
      ?? "unexpected";
  const facade = { keys: facadeKeys, phase: facadePhase, whitelists: FACADE_WHITELISTS };
  const checks: Record<string, boolean> = {
    "iframe-loads-under-current-csp-and-coep": result.host.observed.isConnected && !!g
      && result.host.crossOriginIsolated === true
      && result.host.coop === EXPECTED_COOP && result.host.coep === EXPECTED_COEP,
    // Host needs COI for SAB; the sandboxed opaque-origin iframe is origin-keyed
    // and must stay non-COI (ADR-0010 WebView2 evidence).
    "cross-origin-isolated": result.host.crossOriginIsolated === true && g?.crossOriginIsolated === false,
    "coop-coep-isolation-headers": result.host.coop === EXPECTED_COOP && result.host.coep === EXPECTED_COEP,
    "opaque-origin": g?.origin === "null" && result.host.observed.origin === "null",
    "inbound-source-matches": result.host.observed.sourceMatches === true,
    "no-parent-dom": g?.isolation.parentDocument === "ERR:SecurityError" && g?.isolation.topDocument === "ERR:SecurityError",
    "no-localstorage": g?.isolation.localStorage === "ERR:SecurityError" && g?.isolation.sessionStorage === "ERR:SecurityError",
    "no-cookie": g?.isolation.cookie === "ERR:SecurityError" || g?.isolation.cookie === "",
    "geode-frozen": g?.isolation.geodeFrozen === true && facadePhase === "phase3",
    "ambient-network-globals-removed": g?.isolation.fetchGlobal === "undefined" && g?.isolation.xhrGlobal === "undefined" && g?.isolation.workerGlobal === "undefined",
    "meta-csp-blocks-eval": g?.csp.eval === "ERR:EvalError" || g?.csp.eval === "ERR:SecurityError",
    "meta-csp-blocks-connect-src": result.cspProbeHits === 0 && g?.csp.violations?.some((v) => v.effectiveDirective === "connect-src") === true,
    "meta-csp-blocks-dynamic-script": g?.csp.violations?.some((v) => v.effectiveDirective === "script-src" || v.effectiveDirective === "script-src-elem") === true,
    "meta-csp-blocks-nested-frame": g?.csp.violations?.some((v) => v.effectiveDirective === "frame-src") === true,
    "ready-roundtrip": bridge("ready")?.status === "fulfilled",
    "declared-capability-roundtrip": bridge("vault.read.plain")?.status === "fulfilled",
    "undeclared-capability-denied": bridge("vault.write")?.status === "rejected" && result.host.denied.length >= 1,
    "undeclared-network-denied": bridge("requestUrl")?.status === "rejected",
    "unknown-method-rejected": bridge("unknown.method")?.status === "rejected",
    "non-cloneable-guest-params-rejected": bridge("vault.read.non-cloneable")?.status === "rejected"
      && bridge("vault.read.plain")?.status === "fulfilled",
    "host-guest-structured-clone-roundtrip": result.bridge.roundTrip?.status === "fulfilled"
      && result.bridge.roundTrip.value?.echo?.text === "hello"
      && result.bridge.roundTrip.value?.echo?.isDate === true
      && result.bridge.roundTrip.value?.echo?.isUint8Array === true
      && result.bridge.roundTrip.value?.via === "guest",
    "host-rejects-function-payload": result.bridge.cloneFunction?.status === "rejected",
    "host-rejects-dom-node-payload": result.bridge.cloneDom?.status === "rejected" && result.inbound.cloneRejectsDom === true,
    "inbound-source-guard": result.inbound.rejectedReasons.includes("source"),
    "inbound-origin-guard": result.inbound.rejectedReasons.includes("origin"),
    "inbound-channel-guard": result.inbound.rejectedReasons.includes("channel"),
    "origin-helpers-strict": result.inbound.originGuard.nullExact === true && result.inbound.originGuard.wildcard !== true && result.inbound.originGuard.exactHttp === true,
    "wildcard-expected-origin-rejected": result.inbound.wildcardRejected === true,
    "parse-rejects-non-plain": result.inbound.parseRejectsNonPlain === true,
    "dispose-cleans-up": result.dispose.disconnected === true && result.dispose.pending?.status === "rejected" && result.dispose.pending?.message === "sandbox disposed",
  };
  return {
    facade,
    checks,
    summary: {
      passed: Object.values(checks).filter(Boolean).length,
      failed: Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name),
      facadePhase,
    },
  };
}
