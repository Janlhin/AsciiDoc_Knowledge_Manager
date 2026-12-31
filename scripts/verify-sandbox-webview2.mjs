/**
 * Reproducible WebView2 end-to-end contract check for the isolated iframe
 * plugin host. No new dependencies, no installer build: transpiles the real
 * `src/core/pluginSandbox.ts` module tree, serves a host page with the exact
 * CSP/COOP/COEP headers from `src-tauri/tauri.conf.json`, launches the small
 * WebView2 desktop harness in `scripts/webview2-harness`, and drives the
 * contract assertions over CDP.
 *
 * Usage (from the repository root):
 *   node scripts/verify-sandbox-webview2.mjs
 *   node scripts/verify-sandbox-webview2.mjs --extra-browser-args="--no-sandbox --disable-gpu"
 *   node scripts/verify-sandbox-webview2.mjs --cdp-port=9233 --http-port=1433
 *
 * Output: JSON result on stdout; exit code 0 when every check passes.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { transformWithOxc } from "vite";
import { connectCdp, waitForCdp, sleep } from "../tests/e2e/cdp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const httpPort = Number(flag("http-port", "1432"));
const cdpPort = Number(flag("cdp-port", "9232"));
const extraBrowserArgs = flag("extra-browser-args", "");
const timeoutMs = Number(flag("timeout-ms", "45000"));

const config = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8"));
const security = config.app.security;
const frameSrcOverride = flag("frame-src", "");
if (frameSrcOverride) security.csp["frame-src"] = frameSrcOverride;
const csp = Object.entries(security.csp).map(([k, v]) => `${k} ${v}`).join("; ");
const headers = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": csp,
  ...security.headers,
};

/** Transpile the actual TS sources served to the WebView2 host page. */
async function loadModules() {
  const files = ["pluginPermissions", "pluginCapabilities", "pluginSandbox"];
  const out = new Map();
  for (const name of files) {
    const source = fs.readFileSync(path.join(ROOT, "src/core", `${name}.ts`), "utf8");
    const { code } = await transformWithOxc(source, `${name}.ts`, { lang: "ts" });
    out.set(
      `/${name}.js`,
      code.replace(/from\s+"\.\/([A-Za-z0-9_]+)"/g, 'from "/$1.js"'),
    );
  }
  return out;
}
const modules = await loadModules();

const GUEST_SOURCE = `
(function () {
  var report = { origin: location.origin, crossOriginIsolated: crossOriginIsolated };
  function safe(fn) { try { return String(fn()); } catch (e) { return "ERR:" + e.name; } }
  report.isolation = {
    parentDocument: safe(function () { return parent.document.body; }),
    topDocument: safe(function () { return top.document.body; }),
    localStorage: safe(function () { return localStorage.length; }),
    sessionStorage: safe(function () { return sessionStorage.length; }),
    cookie: safe(function () { return document.cookie; }),
    geodeFrozen: Object.isFrozen(globalThis.geode),
    geodeKeys: Object.keys(globalThis.geode),
    hiddenBridgeKeys: Object.getOwnPropertyNames(globalThis.geode).filter(function (k) {
      return Object.keys(globalThis.geode).indexOf(k) < 0;
    }),
    hiddenBridgeFrozen: ["vault", "network", "clipboard", "ui"].every(function (k) {
      return Object.getOwnPropertyDescriptor(globalThis.geode, k)?.enumerable === false &&
        Object.isFrozen(globalThis.geode[k]);
    }),
    hiddenBridgeCallable: typeof globalThis.geode?.vault?.read === "function" &&
      typeof globalThis.geode?.network?.requestUrl === "function" &&
      typeof globalThis.geode?.ui?.handleMessage === "function",
    fetchGlobal: typeof fetch,
    xhrGlobal: typeof XMLHttpRequest,
    workerGlobal: typeof Worker
  };
  var violations = [];
  document.addEventListener("securitypolicyviolation", function (e) {
    violations.push({
      effectiveDirective: e.effectiveDirective,
      blockedURI: String(e.blockedURI).slice(0, 80)
    });
  });
  report.csp = {
    meta: document.querySelector('meta[http-equiv="Content-Security-Policy"]').content,
    eval: (function () { try { eval("1+1"); return "ALLOWED"; } catch (e) { return "ERR:" + e.name; } })(),
    beacon: (function () {
      try { return navigator.sendBeacon("http://localhost:${httpPort}/csp-probe", "x") ? "ALLOWED" : "BLOCKED"; }
      catch (e) { return "ERR:" + e.name; }
    })(),
    dynamicScript: (function () {
      var s = document.createElement("script");
      s.src = "http://localhost:${httpPort}/csp-probe.js";
      document.head.appendChild(s);
      return "ATTACHED";
    })(),
    nestedFrame: (function () {
      var f = document.createElement("iframe");
      f.src = "http://localhost:${httpPort}/csp-probe.html";
      document.body.appendChild(f);
      return "ATTACHED";
    })()
  };
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.direction !== "request") return;
    if (typeof data.id !== "string" || typeof data.channel !== "string") return;
    try {
      window.parent.postMessage({
        type: data.type, channel: data.channel, id: data.id,
        direction: "response", ok: true,
        result: { echo: data.params, via: "guest" }
      }, "*");
    } catch (err) {
      window.parent.postMessage({
        type: data.type, channel: data.channel, id: data.id,
        direction: "response", ok: false,
        error: { name: err.name, message: err.message }
      }, "*");
    }
  });
  var calls = [
    ["ready", undefined, "ready"],
    ["vault.read", { path: "nested.md" }, "vault.read.plain"],
    ["vault.write", { path: "nested.md", content: "x" }, "vault.write"],
    ["requestUrl", { url: "https://example.com" }, "requestUrl"],
    ["unknown.method", {}, "unknown.method"],
    ["vault.read", { path: function () {} }, "vault.read.non-cloneable"]
  ];
  Promise.allSettled(calls.map(function (c) { return globalThis.geode.call(c[0], c[1]); }))
    .then(function (results) {
      report.bridge = results.map(function (r, i) {
        return {
          tag: calls[i][2],
          method: calls[i][0],
          status: r.status,
          value: r.status === "fulfilled" ? r.value : { name: r.reason && r.reason.name, message: r.reason && r.reason.message }
        };
      });
      setTimeout(function () {
        report.csp.violations = violations;
        window.parent.postMessage({ type: "wv2-contract-report", report: report }, "*");
      }, 250);
    });
})();
`;

/** Hidden non-enumerable phase 3 bridge APIs installed before the facade is frozen. */
const PHASE3_GUEST_BOOTSTRAP = `
  var phase3Disposed = false;
  var phase3WriteApi = Object.freeze({ read: function (path) { return core.call("vault.write.read", { path: path }); }, dispose: function () { phase3Disposed = true; } });
  var phase3NetworkApi = Object.freeze({ requestUrl: function (params) { return core.call("requestUrl", params); }, dispose: function () { phase3Disposed = true; } });
  var phase3ClipboardApi = Object.freeze({ writeText: function (text) { return core.call("clipboard.writeText", { text: text }); } });
  var phase3UiApi = Object.freeze({ handleMessage: function (envelope) { return Promise.resolve(envelope && envelope.method === "ui.timer.fire"); }, disposeAll: function () { phase3Disposed = true; } });
  var phase3ResetGuest = resetGuest;
  resetGuest = function () { phase3Disposed = true; phase3ResetGuest(); };
  ["vault", "network", "clipboard", "ui"].forEach(function (key) {
    Object.defineProperty(geodeFacade, key, {
      value: key === "vault" ? phase3WriteApi
        : key === "network" ? phase3NetworkApi
        : key === "clipboard" ? phase3ClipboardApi : phase3UiApi,
      enumerable: false, writable: false, configurable: false
    });
  });
`;

const hostPage = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="host">WebView2 sandbox contract host</div>
<script type="module">
import {
  SandboxHost, SANDBOX_MESSAGE_TYPE, isAllowedSandboxOrigin,
  parseSandboxEnvelope, assertStructuredCloneable, SandboxProtocolError
} from "/pluginSandbox.js";

const TYPE = SANDBOX_MESSAGE_TYPE;
const GUEST_SOURCE = ${JSON.stringify(GUEST_SOURCE)};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function settled(promise) {
  try {
    return { status: "fulfilled", value: await promise };
  } catch (err) {
    return { status: "rejected", name: err && err.name, message: err && err.message };
  }
}
function describe(value) {
  if (value && typeof value === "object") {
    const echo = value.echo;
    return {
      via: value.via,
      echo: echo && typeof echo === "object" ? {
        text: echo.text,
        numbers: echo.numbers,
        isDate: echo.date instanceof Date,
        isUint8Array: echo.bytes instanceof Uint8Array,
        bytes: echo.bytes ? Array.from(echo.bytes) : undefined,
      } : echo,
    };
  }
  return value;
}

window.__contract = async function () {
  const denied = [];
  const rejected = [];
  const services = {
    readVaultFile: async (p) => ({ path: p, nested: { tags: ["a", "b"], count: 2 } }),
    writeVaultFile: async () => {},
    requestUrl: async (p) => ({ url: p.url, status: 200 }),
    clipboardWriteText: async () => {},
  };
  const options = {
    pluginId: "wv2-contract-plugin",
    declaredPermissions: ["vault.read"],
    services,
    pluginSource: GUEST_SOURCE,
    guestBridgeBootstrap: ${JSON.stringify(PHASE3_GUEST_BOOTSTRAP)},
    timeoutMs: 3000,
    onDenied: (e) => denied.push({ name: e.name, message: e.message }),
    onRejected: (r) => rejected.push(r),
  };
  const host = new SandboxHost(options);
  const observed = { origin: null, sourceMatches: false, isConnected: false };
  const reportPromise = new Promise((resolve) => {
    const onMessage = (event) => {
      if (event.data?.type !== "wv2-contract-report") return;
      if (event.source !== host.iframe.contentWindow) return;
      observed.origin = event.origin;
      observed.sourceMatches = true;
      window.removeEventListener("message", onMessage);
      resolve(event.data.report);
    };
    window.addEventListener("message", onMessage);
  });
  host.start();
  const guest = await Promise.race([
    reportPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("guest report timeout")), 4000)),
  ]);
  observed.isConnected = host.iframe.isConnected;

  const roundTrip = await settled(
    host.callGuest("guest.echo", {
      text: "hello",
      numbers: [1, 2, 3],
      date: new Date(0),
      bytes: new Uint8Array([1, 2, 3]),
    }),
  );
  const callAsync = (fn) => { try { return Promise.resolve(fn()); } catch (err) { return Promise.reject(err); } };
  const cloneFunction = await settled(callAsync(() => host.callGuest("guest.echo", { fn: () => 1 })));
  const cloneDom = await settled(callAsync(() => host.callGuest("guest.echo", { node: document.body })));
  const badSource = await settled(host.handleMessage({
    source: window, origin: "null",
    data: { type: TYPE, channel: host.channel, id: "x", direction: "request", method: "ready" },
  }));
  const badOrigin = await settled(host.handleMessage({
    source: host.iframe.contentWindow, origin: "https://evil.example",
    data: { type: TYPE, channel: host.channel, id: "x", direction: "request", method: "ready" },
  }));
  const badChannel = await settled(host.handleMessage({
    source: host.iframe.contentWindow, origin: "null",
    data: { type: TYPE, channel: "wrong", id: "x", direction: "request", method: "ready" },
  }));
  let wildcardRejected = false;
  try {
    new SandboxHost({ ...options, expectedOrigin: "*" });
  } catch (err) {
    wildcardRejected = err instanceof SandboxProtocolError;
  }
  const originGuard = {
    nullExact: isAllowedSandboxOrigin("null", "null"),
    wildcard: isAllowedSandboxOrigin("null", "*"),
    exactHttp: isAllowedSandboxOrigin("https://app.example", "https://app.example"),
  };
  const parseRejectsNonPlain = parseSandboxEnvelope({
    type: TYPE, channel: host.channel, id: "x", direction: "request", fn: () => 1,
  }) === null;
  let cloneRejectsDom = false;
  try { assertStructuredCloneable({ node: document.body }); } catch { cloneRejectsDom = true; }

  const pending = host.callGuest("guest.echo", {}, 2000);
  host.dispose();
  const disposeRejects = await settled(pending);

  return {
    host: {
      crossOriginIsolated: crossOriginIsolated,
      origin: location.origin,
      servedCsp: ${JSON.stringify(csp)},
      coop: ${JSON.stringify(security.headers["Cross-Origin-Opener-Policy"])},
      coep: ${JSON.stringify(security.headers["Cross-Origin-Embedder-Policy"])},
      iframeSandbox: host.iframe.getAttribute("sandbox"),
      hasSrcdoc: host.iframe.hasAttribute("srcdoc"),
      expectedOrigin: "null",
      observed,
      denied,
      rejected,
    },
    guest,
    bridge: {
      roundTrip: roundTrip.status === "fulfilled" ? { status: "fulfilled", value: describe(roundTrip.value) } : roundTrip,
      cloneFunction,
      cloneDom,
    },
    inbound: {
      badSource, badOrigin, badChannel,
      rejectedReasons: rejected,
      originGuard, parseRejectsNonPlain, cloneRejectsDom,
      wildcardRejected,
    },
    dispose: {
      disconnected: !host.iframe.isConnected,
      pending: disposeRejects,
    },
  };
};
window.__contractReady = true;
</script>
</body></html>`;

let cspProbeHits = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/csp-probe") {
    cspProbeHits++;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("probed");
    return;
  }
  if (modules.has(req.url)) {
    res.writeHead(200, {
      "Content-Type": "text/javascript; charset=utf-8",
      "Content-Security-Policy": csp,
      ...security.headers,
    });
    res.end(modules.get(req.url));
    return;
  }
  res.writeHead(200, headers);
  res.end(hostPage);
});

await new Promise((r) => server.listen(httpPort, "127.0.0.1", r));

const harnessDir = path.join(os.tmpdir(), "adkm-wv2-harness-src");
fs.mkdirSync(harnessDir, { recursive: true });
for (const f of ["Wv2Harness.csproj", "Program.cs"]) {
  fs.copyFileSync(path.join(ROOT, "scripts/webview2-harness", f), path.join(harnessDir, f));
}
const build = spawn("dotnet", ["build", "-c", "Release"], { cwd: harnessDir, stdio: "pipe" });
let buildOut = "";
build.stdout.on("data", (d) => { buildOut += d; });
build.stderr.on("data", (d) => { buildOut += d; });
const buildCode = await new Promise((r) => build.on("close", r));
if (buildCode !== 0) {
  server.close();
  console.error(buildOut);
  process.exit(2);
}

const dll = path.join(harnessDir, "bin/Release/net6.0-windows/Wv2Harness.dll");
const child = spawn("dotnet", [dll, `http://localhost:${httpPort}/`, String(cdpPort)], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, WV2_EXTRA_ARGS: extraBrowserArgs },
});
let hostLog = "";
child.stdout.on("data", (d) => { hostLog += d; });
child.stderr.on("data", (d) => { hostLog += d; });

let cdp;
try {
  await waitForCdp(cdpPort, 25000);
  const connectDeadline = Date.now() + 15000;
  while (true) {
    try {
      cdp = await connectCdp(cdpPort);
      break;
    } catch (err) {
      if (Date.now() > connectDeadline) throw err;
      await sleep(200);
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (!(await cdp.evaluate("window.__contractReady === true"))) {
    if (Date.now() > deadline) throw new Error("host page did not become ready: " + hostLog);
    await sleep(200);
  }
  const result = await cdp.evaluate("window.__contract()");
  result.cspProbeHits = cspProbeHits;
  result.harness = {
    cdpPort,
    httpPort,
    extraBrowserArgs,
    userAgent: await cdp.evaluate("navigator.userAgent"),
    hostLog: hostLog.trim().split(/\r?\n/).filter(Boolean),
  };

  const g = result.guest;
  const bridge = (tag) => g?.bridge?.find((b) => b.tag === tag);
  const FACADE_WHITELISTS = {
    phase1: ["call"],
    phase2: ["call", "registerCommand", "unregisterCommand", "onEvent", "offEvent"],
    phase3: ["call", "registerCommand", "unregisterCommand", "onEvent", "offEvent"],
  };
  const HIDDEN_BRIDGE_WHITELIST = ["vault", "network", "clipboard", "ui"];
  const sameKeySet = (actual, expected) =>
    Array.isArray(actual) && actual.length === expected.length && expected.every((k) => actual.includes(k));
  const facadeKeys = g?.isolation.geodeKeys;
  const hasPhase3Bridges = sameKeySet(g?.isolation.hiddenBridgeKeys, HIDDEN_BRIDGE_WHITELIST) &&
    g?.isolation.hiddenBridgeFrozen === true && g?.isolation.hiddenBridgeCallable === true;
  const facadePhase = hasPhase3Bridges ? "phase3"
    : Object.entries(FACADE_WHITELISTS).find(([phase, keys]) => phase !== "phase3" && sameKeySet(facadeKeys, keys))?.[0]
      ?? "unexpected";
  result.facade = { keys: facadeKeys, phase: facadePhase, whitelists: FACADE_WHITELISTS };
  const checks = {
    "iframe-loads-under-current-csp-and-coep": result.host.observed.isConnected && !!g,
    "opaque-origin": g?.origin === "null" && result.host.observed.origin === "null",
    "inbound-source-matches": result.host.observed.sourceMatches,
    "no-parent-dom": g?.isolation.parentDocument === "ERR:SecurityError" && g?.isolation.topDocument === "ERR:SecurityError",
    "no-localstorage": g?.isolation.localStorage === "ERR:SecurityError" && g?.isolation.sessionStorage === "ERR:SecurityError",
    "no-cookie": g?.isolation.cookie === "ERR:SecurityError" || g?.isolation.cookie === "",
    "geode-frozen": g?.isolation.geodeFrozen === true && facadePhase === "phase3",
    "ambient-network-globals-removed": g?.isolation.fetchGlobal === "undefined" && g?.isolation.xhrGlobal === "undefined" && g?.isolation.workerGlobal === "undefined",
    "meta-csp-blocks-eval": g?.csp.eval === "ERR:EvalError" || g?.csp.eval === "ERR:SecurityError",
    "meta-csp-blocks-connect-src": result.cspProbeHits === 0 && g?.csp.violations?.some((v) => v.effectiveDirective === "connect-src"),
    "meta-csp-blocks-dynamic-script": g?.csp.violations?.some((v) => v.effectiveDirective === "script-src" || v.effectiveDirective === "script-src-elem"),
    "meta-csp-blocks-nested-frame": g?.csp.violations?.some((v) => v.effectiveDirective === "frame-src"),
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
    "host-rejects-dom-node-payload": result.bridge.cloneDom?.status === "rejected" && result.inbound.cloneRejectsDom,
    "inbound-source-guard": result.inbound.rejectedReasons.includes("source"),
    "inbound-origin-guard": result.inbound.rejectedReasons.includes("origin"),
    "inbound-channel-guard": result.inbound.rejectedReasons.includes("channel"),
    "origin-helpers-strict": result.inbound.originGuard.nullExact && !result.inbound.originGuard.wildcard && result.inbound.originGuard.exactHttp,
    "wildcard-expected-origin-rejected": result.inbound.wildcardRejected,
    "parse-rejects-non-plain": result.inbound.parseRejectsNonPlain,
    "dispose-cleans-up": result.dispose.disconnected && result.dispose.pending?.status === "rejected" && result.dispose.pending?.message === "sandbox disposed",
  };
  result.checks = checks;
  result.summary = {
    passed: Object.values(checks).filter(Boolean).length,
    failed: Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name),
    facadePhase,
  };
  console.log(JSON.stringify(result, null, 2));
  cdp.close();
  child.kill();
  server.close();
  process.exit(result.summary.failed.length === 0 ? 0 : 1);
} catch (err) {
  console.error("VERIFY_FAILED:", err?.message || err);
  console.error("HOST_LOG:\n" + hostLog);
  if (cdp) cdp.close();
  child.kill();
  server.close();
  process.exit(3);
}
