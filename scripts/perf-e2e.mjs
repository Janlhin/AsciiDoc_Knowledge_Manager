/**
 * Desktop end-to-end performance benchmark runner.
 *
 * Carries real measurements only: a release executable, WebView2 over CDP,
 * and a real disk vault. When a prerequisite is missing, the corresponding
 * metric is recorded as `not_run` with a reason — never a synthetic number.
 *
 * Usage:
 *   pwsh -NoProfile -File scripts/perf-e2e.ps1 -Vault "<real vault>" -ColdVault "<empty dir>"
 *   node scripts/perf-e2e.mjs --vault="<real vault>" --cold-vault="<empty dir>"
 *
 * Exit codes: 0 all measured and pass | 1 at least one budget failure |
 *             2 no metric measured (prerequisites missing) | 3 partial run.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import {
  METRIC_IDS,
  REPORT_SCHEMA,
  buildReport,
  corpusBlockers,
  exitCodeOf,
  formatSummary,
} from "./perf-e2e-core.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
// Resolve `ws` relative to this script, not to the caller's working directory.
const WebSocket = createRequire(import.meta.url)("ws");

const INDEXABLE = new Set(["md", "adoc", "txt", "rst", "djot"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".obsidian", "dist", "target", "out"]);
const APP_SHELL = `!!document.querySelector('[data-testid="app-root"]') && !!document.querySelector('[data-testid^="tab-bar-"]')`;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const GRAPH_MIN_NODES = 450;
const GRAPH_MAX_NODES = 550;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const http = createRequire(import.meta.url)("node:http");

/** Poll /json/version until WebView2 opens the debug port. */
async function waitForCdp(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await probeVersion(port);
      return;
    } catch {
      await sleep(300);
    }
  }
  throw new Error(`CDP port ${port} did not open within ${timeoutMs} ms`);
}

function probeVersion(port) {
  return new Promise((resolve, reject) => {
    let last;
    let done = false;
    const hosts = ["::1", "127.0.0.1"];
    const next = (i) => {
      if (i >= hosts.length) {
        reject(last ?? new Error("CDP probe failed"));
        return;
      }
      const req = http.get({ host: hosts[i], port, path: "/json/version" }, (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          if (done) return;
          done = true;
          try {
            resolve(JSON.parse(buf));
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on("error", (e) => {
        last = e;
        next(i + 1);
      });
      req.setTimeout(2500, () => {
        req.destroy(new Error("CDP timeout"));
        next(i + 1);
      });
    };
    next(0);
  });
}

function listTargets(port) {
  return new Promise((resolve, reject) => {
    let last;
    let done = false;
    const hosts = ["::1", "127.0.0.1"];
    const next = (i) => {
      if (i >= hosts.length) {
        reject(last ?? new Error("CDP target list unavailable"));
        return;
      }
      const req = http.get({ host: hosts[i], port, path: "/json/list" }, (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          if (done) return;
          done = true;
          try {
            resolve(JSON.parse(buf));
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on("error", (e) => {
        last = e;
        next(i + 1);
      });
      req.setTimeout(2500, () => {
        req.destroy(new Error("CDP timeout"));
        next(i + 1);
      });
    };
    next(0);
  });
}

async function connectCdp(port = 9446) {
  const targets = await listTargets(port);
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("no CDP page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  let seq = 0;
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const on = (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.id !== id) return;
        ws.off("message", on);
        if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      };
      ws.on("message", on);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await call("Runtime.evaluate", {
      expression: `(async () => { return (${expression}); })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw new Error(`evaluate failed: ${JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails)}`);
    }
    return r.result?.value;
  };
  const key = async (keyName, code, vk, modifiers = 0) => {
    const base = { key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    await call("Input.dispatchKeyEvent", { type: "keyDown", ...base });
    await call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  };
  const click = (selector) =>
    evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);
  const setInput = (selector, value) =>
    evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
  async function waitFor(expression, timeoutMs = 8000, label = expression) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      last = await evaluate(expression);
      if (last) return last;
      await sleep(150);
    }
    throw new Error(`waitFor timed out: ${label} (last=${JSON.stringify(last)})`);
  }
  return { call, evaluate, key, click, setInput, waitFor, close: () => ws.close() };
}

const USAGE = `Desktop end-to-end performance benchmark

Options:
  --exe=<path>              release executable (default: src-tauri/target/release/adkm.exe)
  --vault=<path>            real disk vault for index / audit / graph / memory
  --cold-vault=<path>       empty directory for the cold-start measurement
  --out=<path>              structured JSON report path
                            (default: <temp>/adkm-perf-e2e/report.json)
  --port=<number>           WebView2 CDP debug port (default: 9446)
  --attach                  attach to an already-running executable with CDP open
  --rounds=<number>         hot rounds for repeated probes (default: 3)
  --allow-vault-write       permit modifying one real file for incremental indexing
  --incremental-target=<p>  vault-relative file to modify (default: first .md/.adoc)
  --timeout=<ms>            CDP readiness timeout (default: 30000)
  --help

Environment equivalents: ADKM_EXE, ADKM_E2E_VAULT, ADKM_E2E_COLD_VAULT,
ADKM_E2E_OUT, ADKM_E2E_PORT, ADKM_E2E_TIMEOUT.

Exit codes: 0 all pass | 1 budget failure | 2 nothing measured | 3 partial run.
`;

function parseArgs(argv) {
  const args = {
    exe: process.env.ADKM_EXE || path.join(REPO, "src-tauri", "target", "release", "adkm.exe"),
    vault: process.env.ADKM_E2E_VAULT || "",
    coldVault: process.env.ADKM_E2E_COLD_VAULT || "",
    out: process.env.ADKM_E2E_OUT || path.join(os.tmpdir(), "adkm-perf-e2e", "report.json"),
    port: Number(process.env.ADKM_E2E_PORT || 9446),
    attach: false,
    rounds: 3,
    allowVaultWrite: false,
    incrementalTarget: "",
    timeout: Number(process.env.ADKM_E2E_TIMEOUT || 30000),
    help: false,
  };
  const get = (name) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit === undefined ? undefined : hit.slice(name.length + 3);
  };
  args.exe = get("exe") ?? args.exe;
  args.vault = get("vault") ?? args.vault;
  args.coldVault = get("cold-vault") ?? args.coldVault;
  args.out = get("out") ?? args.out;
  args.port = Number(get("port") ?? args.port);
  args.rounds = Number(get("rounds") ?? args.rounds);
  args.incrementalTarget = get("incremental-target") ?? args.incrementalTarget;
  args.timeout = Number(get("timeout") ?? args.timeout);
  args.attach = argv.includes("--attach");
  args.allowVaultWrite = argv.includes("--allow-vault-write");
  args.help = argv.includes("--help") || argv.includes("-h");
  return args;
}

function shellBin() {
  for (const candidate of ["pwsh", "powershell"]) {
    const r = spawnSync(candidate, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
      encoding: "utf8",
      timeout: 10000,
    });
    if (!r.error && r.status === 0 && (r.stdout || "").trim()) {
      return { bin: candidate, version: r.stdout.trim() };
    }
  }
  return null;
}

function collectMachine() {
  const cpus = os.cpus();
  const shell = shellBin();
  return {
    os: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpu: cpus.length > 0 ? cpus[0].model : "unknown",
    cpuCores: cpus.length,
    totalMemoryMb: Math.round(os.totalmem() / 1024 / 1024),
    node: process.version,
    webview2: null,
    gpuRenderer: null,
    screen: null,
    powershell: shell === null ? null : `${shell.bin} ${shell.version}`,
  };
}

function listFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) listFiles(full, out);
    else if (st.isFile()) out.push(full);
  }
  return out;
}

/** Summarise the real vault on disk: real corpus, no synthetic fixtures. */
export function scanCorpus(vault) {
  const files = listFiles(vault);
  const docs = files.filter((f) => INDEXABLE.has(path.extname(f).slice(1).toLowerCase()));
  const byName = new Map();
  let adocDocs = 0;
  let mdDocs = 0;
  let totalBytes = 0;
  let maxBytes = 0;
  let chineseChars = 0;
  let includeDocs = 0;
  let skippedLargeFiles = 0;

  for (const file of docs) {
    const ext = path.extname(file).slice(1).toLowerCase();
    if (ext === "adoc") adocDocs += 1;
    if (ext === "md") mdDocs += 1;
    let bytes;
    let text;
    try {
      bytes = statSync(file).size;
      if (bytes > MAX_FILE_BYTES) {
        skippedLargeFiles += 1;
        continue;
      }
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    totalBytes += bytes;
    maxBytes = Math.max(maxBytes, bytes);
    chineseChars += (text.match(/\p{Script=Han}/gu) || []).length;
    const rel = path.relative(vault, file).replace(/\\/g, "/");
    byName.set(rel, text);
    byName.set(path.basename(rel), text);
    if (/^include::/m.test(text)) includeDocs += 1;
  }

  const includeRe = /^\s*include::([^\[\s]+)/gm;
  const targetCache = new Map();
  function includeTargets(text) {
    const cached = targetCache.get(text);
    if (cached !== undefined) return cached;
    const out = [];
    for (const m of text.matchAll(includeRe)) out.push(m[1]);
    targetCache.set(text, out);
    return out;
  }
  function depthOf(text, seen) {
    let best = 0;
    for (const raw of includeTargets(text)) {
      const target = byName.get(raw) ?? byName.get(raw.replace(/^\.\/|^\.\.\//g, ""));
      if (target === undefined || seen.has(target) || seen.size >= 64) continue;
      seen.add(target);
      best = Math.max(best, 1 + depthOf(target, seen));
      seen.delete(target);
    }
    return best;
  }
  let maxIncludeDepth = 0;
  for (const text of byName.values()) {
    const d = depthOf(text, new Set());
    if (d > maxIncludeDepth) maxIncludeDepth = d;
  }

  const indexableDocs = docs.length - skippedLargeFiles;
  return {
    vaultPath: vault,
    indexableDocs,
    adocDocs,
    mdDocs,
    totalBytes,
    meanBytes: indexableDocs > 0 ? Math.round(totalBytes / indexableDocs) : 0,
    maxBytes,
    chineseChars,
    includeDocs,
    maxIncludeDepth,
    skippedLargeFiles,
  };
}

/** Sum OS WorkingSetSize across the process tree rooted at rootPid (including rootPid itself). */
export function osProcessTreeRss(rootPid, shell) {
  if (process.platform !== "win32" || shell === null) {
    return {
      available: false,
      reason: "OS 进程树内存探针仅在 Windows 且存在 Pwsh 时可用",
      rssMb: null,
      processCount: 0,
    };
  }
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize | ConvertTo-Json -Compress -Depth 3";
  const r = spawnSync(shell.bin, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout: 25000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error || r.status !== 0 || !(r.stdout || "").trim()) {
    return {
      available: false,
      reason: `OS 进程树内存探针失败：${r.error?.message ?? ((r.stderr || "").trim().slice(0, 160) || "空输出")}`,
      rssMb: null,
      processCount: 0,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { available: false, reason: "OS 进程表 JSON 解析失败", rssMb: null, processCount: 0 };
  }
  const rows = (Array.isArray(parsed) ? parsed : [parsed]).filter(
    (p) => p && typeof p.ProcessId === "number" && typeof p.ParentProcessId === "number",
  );
  const children = new Map();
  for (const row of rows) {
    const key = row.ParentProcessId;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(row);
  }
  const byPid = new Map(rows.map((row) => [row.ProcessId, row]));
  const tree = [];
  const queue = [rootPid];
  const seen = new Set();
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const self = byPid.get(pid);
    if (self) tree.push(self);
    for (const child of children.get(pid) ?? []) queue.push(child.ProcessId);
  }
  const rssBytes = tree.reduce((sum, p) => sum + Number(p.WorkingSetSize || 0), 0);
  return {
    available: tree.length > 0,
    reason: tree.length > 0 ? null : "未找到启动进程的 OS 进程树",
    rssMb: tree.length > 0 ? Math.round((rssBytes / 1024 / 1024) * 100) / 100 : null,
    processCount: tree.length,
    childNames: [...new Set(tree.map((p) => p.Name))],
  };
}

function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {
      /* already exited */
    }
  }
}

async function launchExe(exe, vault, port, timeout) {
  const env = {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  };
  const t0 = performance.now();
  const child = spawn(exe, [vault], { env, stdio: "ignore" });
  await waitForCdp(port, timeout);
  const cdp = await connectCdp(port);
  try {
    await cdp.waitFor(APP_SHELL, timeout, "interactive app shell");
  } catch (err) {
    cdp.close();
    killTree(child);
    throw err;
  }
  return { child, cdp, elapsedMs: performance.now() - t0 };
}

async function readBrowserInfo(cdp) {
  const info = { webview2: null, gpuRenderer: null, screen: null };
  try {
    const v = await cdp.call("Browser.getVersion");
    info.webview2 = v.product || v.userAgent || null;
  } catch {
    /* optional */
  }
  try {
    const s = await cdp.evaluate(`({ w: screen.width, h: screen.height, dpr: devicePixelRatio || 1 })`);
    info.screen = `${s.w}x${s.h} @${s.dpr}x`;
  } catch {
    /* optional */
  }
  return info;
}

/** Open a view by registered command id, with a command-palette fallback. */
async function executeCommand(cdp, id, fallbackQuery) {
  const done = await cdp.evaluate(`(() => {
    const app = window.geode && window.geode.app;
    if (!app || !app.commands) return false;
    void app.commands.execute(${JSON.stringify(id)});
    return true;
  })()`);
  if (done) return true;
  await cdp.key("p", "KeyP", 80, 2);
  await cdp.waitFor(`!!document.querySelector('[data-testid="palette-input"]')`, 6000, "command palette");
  await cdp.setInput('[data-testid="palette-input"]', fallbackQuery);
  await sleep(300);
  return cdp.click('[data-testid="palette-item"]');
}

async function measureAudit(cdp, expectedDocs) {
  const startEpoch = await cdp.evaluate(`(() => {
    const app = window.geode && window.geode.app;
    const store = app && app.workspace && app.workspace.docAuditReport;
    if (!store) return null;
    window.__adkmPerfE2E = window.__adkmPerfE2E || {};
    window.__adkmPerfE2E.auditStart = performance.timeOrigin + performance.now();
    return window.__adkmPerfE2E.auditStart;
  })()`);
  if (startEpoch === null) {
    return { ok: false, reason: "未执行：应用未暴露校验报告存储" };
  }
  await executeCommand(cdp, "tools:doc-audit", "audit");
  await cdp.waitFor(`!!document.querySelector('[data-testid="doc-audit-view"]')`, 10000, "audit view");
  return cdp.evaluate(`(async () => {
    const store = window.geode.app.workspace.docAuditReport;
    const t0 = window.__adkmPerfE2E.auditStart;
    const deadline = performance.now() + 60000;
    for (;;) {
      const r = store.get();
      if (r && r.filesScanned >= ${expectedDocs}) {
        return { ok: true, ms: performance.timeOrigin + performance.now() - t0,
          filesScanned: r.filesScanned, issues: r.issues ? r.issues.length : null,
          workerFallback: !!document.querySelector('[data-testid="doc-audit-worker-fallback"]') };
      }
      if (performance.now() > deadline) return { ok: false, reason: '校验超时（60 s 内未覆盖目标文档数）' };
      await new Promise((r) => setTimeout(r, 100));
    }
  })()`);
}

/** Strict containment: `candidate` must be a descendant of `root`, never root itself or a sibling. */
function isWithinVault(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolve a vault-relative write target, rejecting traversal and symlinks whose
 * real path leaves the vault (including a symlinked vault root or parent dir).
 */
function resolveIncrementalTarget(vault, targetRel, realpath = realpathSync, fileExists = existsSync) {
  const root = path.resolve(vault);
  const candidate = path.resolve(root, targetRel);
  if (!isWithinVault(root, candidate) || !fileExists(candidate)) return null;
  try {
    const realRoot = realpath(root);
    const realTarget = realpath(candidate);
    return isWithinVault(realRoot, realTarget) ? realTarget : null;
  } catch {
    return null;
  }
}

async function measureIncremental(cdp, vault, targetRel) {
  const target = resolveIncrementalTarget(vault, targetRel);
  if (target === null) {
    return { ok: false, reason: `未执行：增量目标不可用或越界（${targetRel}）` };
  }
  const before = readFileSync(target, "utf8");
  const hook = await cdp.evaluate(`(() => {
    const app = window.geode && window.geode.app;
    const meta = app && app.metadata;
    if (!meta || typeof meta.reindexFile !== 'function') return false;
    window.__adkmPerfE2E = { events: [] };
    const orig = meta.reindexFile.bind(meta);
    meta.reindexFile = function (...args) {
      const start = performance.timeOrigin + performance.now();
      const p = orig(...args);
      return Promise.resolve(p).then((res) => {
        window.__adkmPerfE2E.events.push({ path: args[0], start, end: performance.timeOrigin + performance.now() });
        return res;
      });
    };
    return true;
  })()`);
  if (!hook) return { ok: false, reason: "未执行：无法安装单文件重索引探针" };

  const writeAt = Date.now();
  const marker = `\n<!-- perf-e2e probe ${writeAt} -->\n`;
  try {
    writeFileSync(target, before + marker, "utf8");
  } catch (err) {
    return { ok: false, reason: `未执行：写入目标文件失败（${err.message}）` };
  }
  try {
    const result = await cdp.evaluate(`(async () => {
      const deadline = Date.now() + 15000;
      for (;;) {
        const ev = (window.__adkmPerfE2E.events || []).find((e) => e.end >= ${writeAt} - 2000);
        if (ev) return { ok: true, endToEndMs: ev.end - ${writeAt}, reindexMs: ev.end - ev.start };
        if (Date.now() > deadline) return { ok: false, reason: '文件监听未在 15 s 内触发单文件重索引' };
        await new Promise((r) => setTimeout(r, 50));
      }
    })()`);
    return result;
  } finally {
    try {
      writeFileSync(target, before, "utf8");
    } catch {
      /* best-effort restore */
    }
  }
}

async function measureGraph(cdp) {
  await executeCommand(cdp, "app:open-gpu-graph", "GPU");
  const mounted = await cdp.waitFor(`!!document.querySelector('[data-gpu-graph-view]')`, 12000, "graph view");
  if (!mounted) return { ok: false, reason: "未执行：图谱视图未挂载" };
  const state = await cdp.evaluate(`(() => {
    const root = document.querySelector('[data-gpu-graph-view]');
    const canvas = document.querySelector('[data-testid="gpu-canvas"]');
    const gl = canvas && (canvas.getContext('webgl2') || canvas.getContext('webgl'));
    return { status: root.getAttribute('data-gpu-graph-view'),
      nodes: Number(root.getAttribute('data-gpu-graph-nodes') || 0),
      hasCanvas: !!canvas, hasWebgl: !!gl,
      hint: document.querySelector('[data-testid="gpu-hud-frametime"]')?.textContent || null };
  })()`);
  if (state.status !== "ready" || !state.hasCanvas || !state.hasWebgl) {
    return { ok: false, reason: `未执行：图谱未进入 WebGL 就绪状态（status=${state.status}, webgl=${state.hasWebgl}）` };
  }
  if (state.nodes < GRAPH_MIN_NODES || state.nodes > GRAPH_MAX_NODES) {
    return {
      ok: false,
      reason: `未执行：图谱实际节点数 ${state.nodes} 不在 ${GRAPH_MIN_NODES}–${GRAPH_MAX_NODES} 区间`,
      nodeCount: state.nodes,
    };
  }

  await cdp.evaluate(`(() => {
    window.__adkmPerfE2E = window.__adkmPerfE2E || {};
    window.__adkmPerfE2E.frames = [];
    let prev = 0;
    const tick = (t) => {
      if (prev > 0) window.__adkmPerfE2E.frames.push(t - prev);
      prev = t;
      if (window.__adkmPerfE2E.sampling) requestAnimationFrame(tick);
    };
    window.__adkmPerfE2E.sampling = true;
    requestAnimationFrame(tick);
  })()`);

  const box = await cdp.evaluate(`(() => {
    const r = document.querySelector('[data-testid="gpu-canvas"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`);
  const x0 = box.x;
  const y0 = box.y;
  for (const [type, x, y] of [
    ["mousePressed", x0, y0],
    ["mouseMoved", x0 + 60, y0 + 30],
    ["mouseMoved", x0 + 120, y0 + 60],
    ["mouseMoved", x0 + 180, y0 + 90],
    ["mouseReleased", x0 + 180, y0 + 90],
  ]) {
    await cdp.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    await sleep(60);
  }
  await sleep(400);
  const pickStart = Date.now();
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.call("Input.dispatchMouseEvent", { type, x: x0, y: y0, button: "left", clickCount: 1 });
  }
  const beforeTabs = await cdp.evaluate(`document.querySelectorAll('[data-testid^="tab-bar-"] .tab').length`);
  await cdp.waitFor(`document.querySelectorAll('[data-testid^="tab-bar-"] .tab').length > ${beforeTabs}`, 3000, "pick opens tab");
  const pickMs = Date.now() - pickStart;

  const frames = await cdp.evaluate(`(() => {
    window.__adkmPerfE2E.sampling = false;
    return window.__adkmPerfE2E.frames;
  })()`);
  const sorted = frames.filter((f) => f > 0 && f < 1000).sort((a, b) => a - b);
  const p95 = sorted.length > 0 ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null;
  return {
    ok: p95 !== null,
    reason: p95 === null ? "未执行：交互期间未采集到有效渲染帧" : null,
    frameP95Ms: p95,
    pickLatencyMs: pickMs,
    sampleCount: sorted.length,
    nodeCount: state.nodes,
    hudFrameTime: state.hint,
  };
}

function defaultIncrementalTarget(corpus, vault) {
  const candidates = listFiles(vault)
    .filter((f) => /\.(md|adoc)$/i.test(f) && resolveIncrementalTarget(vault, path.relative(vault, f)) !== null)
    .sort();
  return candidates.length > 0 ? path.relative(vault, candidates[0]).replace(/\\/g, "/") : "";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  const machine = collectMachine();
  const shell = shellBin();
  const notes = [
    "仅记录真实 release 可执行文件 + WebView2 + 真实磁盘 vault 的实测值；未采集一律标为未执行。",
    "冷启动口径：进程新启动至应用外壳与标签栏可交互；热口径：同进程内页面重载或缓存命中。",
    `报告结构版本：${REPORT_SCHEMA}。`,
  ];
  const measurements = {};
  let corpus = null;
  let exe = path.resolve(args.exe);
  let vault = args.vault ? path.resolve(args.vault) : null;
  let coldVault = args.coldVault ? path.resolve(args.coldVault) : null;
  let child = null;
  let cdp = null;

  try {
    if (!existsSync(exe)) {
      notes.push(`未找到可执行文件：${exe}`);
    }
    if (vault !== null && existsSync(vault) && statSync(vault).isDirectory()) {
      corpus = scanCorpus(vault);
    } else {
      notes.push(vault === null ? "未提供 --vault：索引 / 校验 / 图谱 / 内存指标未执行。" : `vault 不可用：${vault}`);
    }
    if (coldVault !== null && (!existsSync(coldVault) || !statSync(coldVault).isDirectory() || listFiles(coldVault).length > 0)) {
      notes.push(`--cold-vault 不是空目录：${coldVault}，冷启动指标未执行。`);
      coldVault = null;
    }

    // ---- cold start: requires an empty workspace and a process we spawn ----
    if (coldVault !== null && existsSync(exe) && !args.attach) {
      try {
        const run = await launchExe(exe, coldVault, args.port, args.timeout);
        child = run.child;
        cdp = run.cdp;
        measurements.coldStart = {
          id: "coldStart",
          profile: "cold",
          value: run.elapsedMs,
          details: { probe: "CDP /json/version + app-root & tab-bar", vault: coldVault },
        };
        const info = await readBrowserInfo(cdp);
        if (info.webview2) machine.webview2 = info.webview2;
        if (info.screen) machine.screen = info.screen;
      } catch (err) {
        measurements.coldStart = {
          id: "coldStart",
          profile: "cold",
          value: null,
          reason: `未执行：冷启动探针失败（${err.message}）`,
        };
      } finally {
        cdp?.close();
        killTree(child);
        child = null;
        cdp = null;
      }
    } else {
      measurements.coldStart = {
        id: "coldStart",
        profile: "cold",
        value: null,
        reason: args.attach
          ? "未执行：附加模式未观测到进程启动；需自行启动空工作区并关闭 --attach"
          : coldVault === null
            ? "未执行：未提供空工作区（--cold-vault）"
            : "未执行：release 可执行文件不存在",
      };
    }

    if (corpus === null || !existsSync(exe)) {
      return finish(args, machine, corpus, exe, vault, coldVault, measurements, notes);
    }

    // ---- main corpus launch ----
    if (args.attach) {
      await waitForCdp(args.port, args.timeout);
      cdp = await connectCdp(args.port);
      await cdp.waitFor(APP_SHELL, args.timeout, "app shell");
    } else {
      const run = await launchExe(exe, vault, args.port, args.timeout);
      child = run.child;
      cdp = run.cdp;
    }
    const info = await readBrowserInfo(cdp);
    if (info.webview2) machine.webview2 = info.webview2;
    if (info.screen) machine.screen = info.screen;

    // ---- first index 1,000 docs (cold, no persisted metadata hydration) ----
    const perf = await cdp.evaluate(`window.__geodePerf || null`);
    const expectedDocs = corpus.indexableDocs;
    if (perf && typeof perf.metadataIndexMs === "number" && perf.metadataHydrated === 0 && perf.metadataFiles >= 1000) {
      measurements.firstIndex1000 = {
        id: "firstIndex1000",
        profile: "cold",
        value: perf.metadataIndexMs,
        details: { metadataFiles: perf.metadataFiles, metadataHydrated: perf.metadataHydrated, coldRounds: 1 },
      };
    } else {
      measurements.firstIndex1000 = {
        id: "firstIndex1000",
        profile: "cold",
        value: null,
        reason: perf && perf.metadataHydrated > 0
          ? `未执行：持久化元数据命中 ${perf.metadataHydrated} 条，非首次索引；需清空应用缓存后重测`
          : `未执行：未获得无缓存命中的索引耗时（metadataFiles=${perf?.metadataFiles ?? "n/a"}）`,
      };
    }

    // ---- hot reload rounds (recorded as context, not as a cold result) ----
    const hotSamples = [];
    for (let i = 0; i < Math.max(1, args.rounds); i += 1) {
      await cdp.call("Page.reload", { ignoreCache: false });
      try {
        cdp.close();
      } catch {
        /* socket reset on reload */
      }
      await sleep(1000);
      cdp = await connectCdp(args.port);
      await cdp.waitFor(APP_SHELL, args.timeout, "app shell after reload");
      const hot = await cdp.evaluate(`window.__geodePerf || null`);
      if (hot && typeof hot.metadataIndexMs === "number") hotSamples.push(hot.metadataIndexMs);
    }
    notes.push(`热重载索引耗时样本（仅供参考，不代替首次索引）：${JSON.stringify(hotSamples)} ms`);

    // ---- full audit 1,000 docs ----
    if (expectedDocs >= 1000) {
      try {
        const audit = await measureAudit(cdp, expectedDocs);
        measurements.fullAudit1000 = audit.ok
          ? {
              id: "fullAudit1000",
              profile: "hot",
              value: audit.ms,
              details: {
                filesScanned: audit.filesScanned,
                issues: audit.issues,
                workerFallback: audit.workerFallback,
              },
            }
          : { id: "fullAudit1000", profile: "hot", value: null, reason: audit.reason };
      } catch (err) {
        measurements.fullAudit1000 = {
          id: "fullAudit1000",
          profile: "hot",
          value: null,
          reason: `未执行：校验探针失败（${err.message}）`,
        };
      }
    } else {
      measurements.fullAudit1000 = {
        id: "fullAudit1000",
        profile: "hot",
        value: null,
        reason: `未执行：真实 vault 仅 ${expectedDocs} 篇文档，不足 1,000 篇`,
      };
    }

    // ---- incremental index single file ----
    const targetRel = args.incrementalTarget || defaultIncrementalTarget(corpus, vault);
    if (!args.allowVaultWrite) {
      measurements.incrementalIndex = {
        id: "incrementalIndex",
        profile: "hot",
        value: null,
        reason: "未执行：未授权修改真实 vault 文件（需 --allow-vault-write）",
      };
    } else {
      try {
        const inc = await measureIncremental(cdp, vault, targetRel);
        measurements.incrementalIndex = inc.ok
          ? {
              id: "incrementalIndex",
              profile: "hot",
              value: inc.endToEndMs,
              details: { reindexMs: inc.reindexMs, target: targetRel },
            }
          : { id: "incrementalIndex", profile: "hot", value: null, reason: inc.reason };
      } catch (err) {
        measurements.incrementalIndex = {
          id: "incrementalIndex",
          profile: "hot",
          value: null,
          reason: `未执行：增量探针失败（${err.message}）`,
        };
      }
    }

    // ---- 500-node graph interaction ----
    if (expectedDocs >= GRAPH_MIN_NODES) {
      try {
        const graph = await measureGraph(cdp);
        measurements.graph500Interaction = graph.ok
          ? {
              id: "graph500Interaction",
              profile: "hot",
              value: graph.frameP95Ms,
              secondaryValue: graph.pickLatencyMs,
              sampleCount: graph.sampleCount,
              details: {
                nodeCount: graph.nodeCount,
                pickLatencyMs: graph.pickLatencyMs,
                hudFrameTime: graph.hudFrameTime,
              },
            }
          : { id: "graph500Interaction", profile: "hot", value: null, reason: graph.reason };
      } catch (err) {
        measurements.graph500Interaction = {
          id: "graph500Interaction",
          profile: "hot",
          value: null,
          reason: `未执行：图谱交互探针失败（${err.message}）`,
        };
      }
    } else {
      measurements.graph500Interaction = {
        id: "graph500Interaction",
        profile: "hot",
        value: null,
        reason: `未执行：真实 vault 仅 ${expectedDocs} 篇文档，不足以构成 500 节点图谱`,
      };
    }

    // ---- resident memory of the whole application process tree ----
    if (expectedDocs >= 1000 && child !== null) {
      await sleep(500);
      const mem = osProcessTreeRss(child.pid, shell);
      try {
        const metrics = await cdp.call("Performance.getMetrics");
        const jsHeap = (metrics.metrics || []).find((m) => m.name === "JSHeapUsedSize");
        machine.gpuRenderer = await cdp.evaluate(`(() => {
          const c = document.querySelector('[data-testid="gpu-canvas"]');
          if (!c) return null;
          const gl = c.getContext('webgl2') || c.getContext('webgl');
          if (!gl) return null;
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        })()`);
        measurements.residentMemory = mem.available
          ? {
              id: "residentMemory",
              profile: "hot",
              value: mem.rssMb,
              details: {
                source: "OS WorkingSetSize process tree",
                processCount: mem.processCount,
                childNames: mem.childNames,
                jsHeapUsedMb: jsHeap ? Math.round((jsHeap.value / 1024 / 1024) * 100) / 100 : null,
              },
            }
          : { id: "residentMemory", profile: "hot", value: null, reason: `未执行：${mem.reason}` };
      } catch (err) {
        measurements.residentMemory = {
          id: "residentMemory",
          profile: "hot",
          value: null,
          reason: `未执行：内存探针失败（${err.message}）`,
        };
      }
    } else {
      measurements.residentMemory = {
        id: "residentMemory",
        profile: "hot",
        value: null,
        reason: expectedDocs < 1000
          ? `未执行：真实 vault 仅 ${expectedDocs} 篇文档，不足 1,000 篇`
          : "未执行：附加模式无法界定应用进程树（需自行启动可执行文件）",
      };
    }

    return finish(args, machine, corpus, exe, vault, coldVault, measurements, notes);
  } catch (err) {
    notes.push(`运行异常：${err instanceof Error ? err.message : String(err)}`);
    return finish(args, machine, corpus, exe, vault, coldVault, measurements, notes);
  } finally {
    cdp?.close();
    killTree(child);
  }
}

function finish(args, machine, corpus, exe, vault, coldVault, measurements, notes) {
  const blockers = corpusBlockers(corpus);
  const defaults = {
    coldStart: "未执行：未提供空工作区（--cold-vault）",
    firstIndex1000: "未执行：release 可执行文件不可用或未采集索引耗时",
    incrementalIndex: args.allowVaultWrite
      ? "未执行：未采集单文件增量索引耗时"
      : "未执行：未授权修改真实 vault 文件（需 --allow-vault-write）",
    fullAudit1000: "未执行：release 可执行文件不可用或未采集校验耗时",
    graph500Interaction: "未执行：release 可执行文件不可用或未采集图谱交互耗时",
    residentMemory: "未执行：release 可执行文件不可用或 OS 进程探针不可用",
  };
  for (const id of METRIC_IDS) {
    if (measurements[id] === undefined) {
      measurements[id] = {
        id,
        profile: id === "coldStart" || id === "firstIndex1000" ? "cold" : "hot",
        value: null,
        reason: blockers[id] ?? defaults[id],
      };
    }
  }
  const binary = describeBinary(existsSync(exe) ? exe : null, REPO);
  if (!binary.comparableToBaseline) {
    notes.push(`被测二进制为 ${binary.profile} 档（SHA256 ${binary.sha256?.slice(0, 12) ?? "n/a"}），与正式 release 基线不可比；请先命令行永久删除 src-tauri/target 与 dist 后完整重建再测`);
  }
  const report = buildReport({
    exe: existsSync(exe) ? exe : null,
    binary,
    vault,
    coldVault,
    port: args.port,
    attach: args.attach,
    machine,
    corpus,
    measurements,
    environmentNotes: notes,
  });
  mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(formatSummary(report));
  console.log(`report: ${path.resolve(args.out)}`);
  return exitCodeOf(report);
}

/**
 * Identify the measured executable by SHA256 and build profile (issue #646).
 * `tauri:fast` writes a marker next to the exe with its own SHA256; a marker
 * whose hash still matches the exe means the fast profile produced it, so the
 * run is flagged as not comparable to release baselines.
 */
export function describeBinary(exe, repoRoot = REPO) {
  if (!exe || !existsSync(exe)) {
    return {
      sha256: null,
      sizeBytes: null,
      modifiedAt: null,
      profile: "unknown",
      comparableToBaseline: false,
      buildNotes: ["release executable unavailable"],
    };
  }
  const content = readFileSync(exe);
  const sha256 = createHash("sha256").update(content).digest("hex");
  const stat = statSync(exe);
  const notes = [];
  let profile = "release";
  const markerPath = path.join(repoRoot, "src-tauri", "target", "release", "adkm.build-profile.json");
  if (existsSync(markerPath)) {
    try {
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      if (marker.exeSha256?.toLowerCase() === sha256) {
        profile = marker.profile === "fast" ? "fast" : "unknown";
        notes.push(`fast build marker: opt-level=${marker.optLevel ?? "?"}, lto=${marker.lto ?? "?"}, codegen-units=${marker.codegenUnits ?? "?"}`);
      } else {
        notes.push("build-profile marker exists but does not match exe SHA256 (stale; treated as release)");
      }
    } catch (err) {
      notes.push(`build-profile marker unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (process.env.ADKM_E2E_BUILD_PROFILE === "fast") {
    profile = "fast";
    notes.push("ADKM_E2E_BUILD_PROFILE=fast");
  }
  return {
    sha256,
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    profile,
    comparableToBaseline: profile === "release",
    buildNotes: notes,
  };
}

export { defaultIncrementalTarget, measureIncremental, resolveIncrementalTarget };

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
