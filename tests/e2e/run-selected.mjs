/**
 * 显式 smoke suite runner — 从 tests/e2e/smoke-suite.json 读清单并逐个执行。
 *
 *   node tests/e2e/run-selected.mjs --suite=browser-smoke
 *   node tests/e2e/run-selected.mjs --suite=windows-gpu
 *   node tests/e2e/run-selected.mjs --suite=release-e2e,windows-gpu
 *   node tests/e2e/run-selected.mjs --list                 # 只打印清单
 *   node tests/e2e/run-selected.mjs --manifest=other.json  # 使用自定义清单
 *   node tests/e2e/run-selected.mjs --check --suite=...    # 只校验清单/前置条件，不执行脚本
 *
 * 前置条件探测可用 ADKM_E2E_SIMULATE_NO_GPU=1 模拟无真 GPU（验证 SKIPPED 证据）。
 *
 * 每个用例记录 PASS / FAIL / SKIP，写入 tests/e2e/evidence/，有 FAIL 时非零退出。
 * SKIP 必须带原因（缺文件、缺前置条件），不允许静默跳过。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(path.dirname(HERE));
const DEFAULT_MANIFEST = path.join(HERE, "smoke-suite.json");
const DEFAULT_EVIDENCE_DIR = path.join(HERE, "evidence");

const argv = process.argv.slice(2);
const arg = (name) => {
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : null;
};
const has = (name) => argv.includes(name);
const suitesArg = arg("--suite") || "browser-smoke";
const SUITES = suitesArg.split(",").map((s) => s.trim()).filter(Boolean);
const LIST_ONLY = has("--list");
const CHECK_ONLY = has("--check");
const EVIDENCE_DIR = path.resolve(REPO_ROOT, arg("--evidence") || process.env.ADKM_E2E_EVIDENCE_DIR || DEFAULT_EVIDENCE_DIR);
const MANIFEST = path.resolve(REPO_ROOT, arg("--manifest") || DEFAULT_MANIFEST);

const DEV_SERVER_URL = process.env.ADKM_E2E_BASE_URL || "http://localhost:1420";
const CDP_PORT = Number(process.env.ADKM_E2E_CDP_PORT || 9222);
const EXE_ENV = process.env.ADKM_EXE || process.env.GEODE_EXE || "";
const VAULT_ENV = process.env.ADKM_E2E_VAULT || "";

const LIMIT = Math.max(1, Number(process.env.ADKM_E2E_LOG_LIMIT || 4000));

/* ------------------------------------------------------------------ */
/* 前置条件探测                                                        */
/* ------------------------------------------------------------------ */

async function httpUp(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode < 500);
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

async function tcpUp(port, host = "127.0.0.1", timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function findReleaseExe() {
  if (EXE_ENV) {
    return { ok: existsSync(EXE_ENV), detail: `ADKM_EXE/GEODE_EXE=${EXE_ENV}` };
  }
  const name = process.platform === "win32" ? "adkm.exe" : "adkm";
  const candidate = path.join(REPO_ROOT, "src-tauri", "target", "release", name);
  return {
    ok: existsSync(candidate),
    detail: `默认路径=${candidate}（可用 ADKM_EXE 覆盖）`,
  };
}

function findVault() {
  if (!VAULT_ENV) {
    return { ok: false, detail: "未设置 ADKM_E2E_VAULT（GPU 用例需要真实 vault 夹具）" };
  }
  return { ok: existsSync(VAULT_ENV), detail: `ADKM_E2E_VAULT=${VAULT_ENV}` };
}

function execAsync(cmd, args, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve(String(stdout || ""));
    });
  });
}

/** Windows 真 GPU 探测：排除 Microsoft Basic Display / SwiftShader / 虚拟适配器。 */
async function detectGpu() {
  if (process.platform !== "win32") {
    return { ok: false, detail: `platform=${process.platform}（仅 Windows 真 GPU 入口支持）` };
  }
  // 测试钩子：本地/CI 验证“无 GPU → SKIPPED 证据”路径时使用。
  if (process.env.ADKM_E2E_SIMULATE_NO_GPU === "1") {
    return { ok: false, detail: "ADKM_E2E_SIMULATE_NO_GPU=1（模拟无真 GPU）" };
  }
  try {
    const out = await execAsync("powershell.exe", [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name",
    ]);
    const adapters = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const virtual = /microsoft basic display|microsoft remote display|swiftshader|llvmpipe|virtual|vmware|vbox|hyper-v|paravirtual/i;
    const real = adapters.filter((a) => !virtual.test(a));
    return {
      ok: real.length > 0,
      detail: real.length
        ? `真 GPU 适配器: ${real.join(" | ")}`
        : `未发现真 GPU（适配器: ${adapters.join(" | ") || "无"}）`,
      adapters,
    };
  } catch (e) {
    return { ok: false, detail: `GPU 探测失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}

const PREREQUISITES = {
  "dev-server": async () => ({ ok: await httpUp(DEV_SERVER_URL), detail: `dev server ${DEV_SERVER_URL}` }),
  "release-exe": async () => findReleaseExe(),
  cdp: async () => ({ ok: await tcpUp(CDP_PORT), detail: `CDP :${CDP_PORT}` }),
  vault: async () => findVault(),
  win32: async () => ({
    ok: process.platform === "win32",
    detail: `platform=${process.platform}（要求 win32）`,
  }),
  "real-gpu": detectGpu,
};

/* ------------------------------------------------------------------ */
/* 清单读取与校验                                                      */
/* ------------------------------------------------------------------ */

function loadManifest() {
  if (!existsSync(MANIFEST)) throw new Error(`清单不存在: ${MANIFEST}`);
  let data;
  try {
    data = JSON.parse(readFileSync(MANIFEST, "utf8"));
  } catch (e) {
    throw new Error(`清单不是合法 JSON: ${MANIFEST}: ${e.message}`);
  }
  if (data.schema !== "adkm-e2e-smoke/v1") {
    throw new Error(`清单 schema 不支持: ${String(data.schema)}`);
  }
  if (!data.suites || typeof data.suites !== "object") {
    throw new Error("清单缺少 suites 对象");
  }
  return data;
}

function validateSuites(manifest, names) {
  const errors = [];
  const seen = new Set();
  for (const name of names) {
    const suite = manifest.suites[name];
    if (!suite) {
      errors.push(`未知 suite: ${name}`);
      continue;
    }
    if (!Array.isArray(suite.entries) || suite.entries.length === 0) {
      errors.push(`suite ${name} 没有 entries`);
      continue;
    }
    for (const e of suite.entries) {
      if (!e.id || !e.file) {
        errors.push(`suite ${name} 有条目缺少 id/file`);
        continue;
      }
      if (seen.has(e.id)) errors.push(`重复的用例 id: ${e.id}`);
      seen.add(e.id);
      if (path.isAbsolute(e.file)) errors.push(`用例 ${e.id} 的 file 必须是仓库相对路径`);
      const abs = path.resolve(REPO_ROOT, e.file);
      if (!existsSync(abs)) errors.push(`用例 ${e.id} 脚本不存在: ${e.file}`);
      else if (!statSync(abs).isFile()) errors.push(`用例 ${e.id} 不是文件: ${e.file}`);
      for (const req of suite.requires || []) {
        if (!PREREQUISITES[req]) errors.push(`用例 ${e.id} 引用了未知前置条件: ${req}`);
      }
    }
  }
  return errors;
}

function printList(manifest) {
  console.log(`清单: ${MANIFEST}`);
  console.log(`schema: ${manifest.schema}`);
  for (const [name, suite] of Object.entries(manifest.suites)) {
    console.log(`\n[${name}] ${suite.description || ""}`);
    console.log(`  前置条件: ${(suite.requires || []).join(", ") || "无"}`);
    for (const e of suite.entries) {
      console.log(`  - ${e.id}  ${e.file}  # ${e.covers || ""}`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 执行                                                                */
/* ------------------------------------------------------------------ */

function runScript(entry) {
  const abs = path.resolve(REPO_ROOT, entry.file);
  const args = entry.args || [];
  const timeoutMs = Number(entry.timeoutMs) || 120000;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status, detail, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, detail, ...extra });
    };
    const child = spawn(process.execPath, [abs, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...(entry.env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    const append = (chunk) => {
      out += String(chunk);
      if (out.length > LIMIT) out = out.slice(out.length - LIMIT);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* best effort */ }
      finish("FAIL", `超时 ${timeoutMs}ms`, { timedOut: true });
    }, timeoutMs);
    child.on("error", (err) => finish("FAIL", `启动失败: ${err.message}`));
    child.on("close", (code) => {
      if (settled) return;
      const tail = out.trim();
      if (code === 0) finish("PASS", `exit=0`, { exitCode: 0, output: tail });
      else finish("FAIL", `exit=${code}`, { exitCode: code, output: tail });
    });
  });
}

async function main() {
  let manifest;
  try {
    manifest = loadManifest();
  } catch (e) {
    console.error(`[run-selected] ${e.message}`);
    process.exit(2);
  }

  if (LIST_ONLY) {
    printList(manifest);
    process.exit(0);
  }

  const errors = validateSuites(manifest, SUITES);
  if (errors.length) {
    console.error("[run-selected] 清单校验失败:");
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(2);
  }

  const results = [];
  const startedAt = new Date().toISOString();
  const preconditions = {};

  for (const suiteName of SUITES) {
    const suite = manifest.suites[suiteName];
    console.log(`\n=== suite: ${suiteName} ===`);

    // 前置条件只探测一次，作为 SKIPPED 证据保留在报告里。
    const reqResults = {};
    for (const req of suite.requires || []) {
      const r = await PREREQUISITES[req]();
      reqResults[req] = r;
      console.log(`  [precond] ${req}: ${r.ok ? "OK" : "MISSING"} — ${r.detail}`);
    }
    preconditions[suiteName] = reqResults;

    for (const entry of suite.entries) {
      const base = {
        suite: suiteName,
        id: entry.id,
        file: entry.file,
        covers: entry.covers || "",
      };
      if (CHECK_ONLY) {
        results.push({ ...base, status: "SKIP", reason: "--check 模式（未执行脚本）", preconditions: reqResults });
        console.log(`  SKIP  ${entry.id}  — --check 模式`);
        continue;
      }
      const missing = Object.entries(reqResults).filter(([, r]) => !r.ok);
      if (missing.length) {
        const reason = missing.map(([k, r]) => `${k}: ${r.detail}`).join("; ");
        results.push({ ...base, status: "SKIP", reason, preconditions: reqResults });
        console.log(`  SKIP  ${entry.id}  — ${reason}`);
        continue;
      }
      console.log(`  RUN   ${entry.id}  — ${entry.file}`);
      const r = await runScript(entry);
      results.push({
        ...base,
        status: r.status,
        reason: r.detail,
        exitCode: r.exitCode ?? null,
        timedOut: r.timedOut || false,
        output: r.output || "",
      });
      console.log(`  ${r.status}  ${entry.id}  — ${r.detail}`);
      if (r.output) {
        for (const line of r.output.split(/\r?\n/).slice(-8)) console.log(`        | ${line}`);
      }
    }
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;
  const report = {
    schema: "adkm-e2e-selected/v1",
    startedAt,
    finishedAt: new Date().toISOString(),
    manifest: path.relative(REPO_ROOT, MANIFEST).replace(/\\/g, "/"),
    suites: SUITES,
    mode: CHECK_ONLY ? "check" : "run",
    preconditions,
    results,
    summary: { total: results.length, passed, failed, skipped },
  };

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = path.join(EVIDENCE_DIR, `selected-${stamp}.json`);
  const lastFile = path.join(EVIDENCE_DIR, "last-run.json");
  const json = JSON.stringify(report, null, 2);
  writeFileSync(outFile, json, "utf8");
  writeFileSync(lastFile, json, "utf8");

  console.log(`\n汇总: ${passed} PASS / ${failed} FAIL / ${skipped} SKIP（共 ${results.length}）`);
  console.log(`证据文件: ${outFile}`);
  console.log(`证据文件: ${lastFile}`);
  process.exit(failed ? 1 : 0);
}

main();
