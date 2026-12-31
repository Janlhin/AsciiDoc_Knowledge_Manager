/**
 * Regression tests for #459: windows-gpu must register the real GPU E2E script
 * and must never report an all-SKIP suite as a green CI run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUNNER = path.join(REPO_ROOT, "tests/e2e/run-selected.mjs");
const MANIFEST = path.join(REPO_ROOT, "tests/e2e/smoke-suite.json");

interface SelectedReport {
  mode: string;
  suites: string[];
  preconditions: Record<string, Record<string, { ok: boolean; detail: string }>>;
  results: Array<{ id: string; status: string; reason?: string; file?: string | null }>;
  summary: { total: number; passed: number; failed: number; skipped: number };
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ADKM_E2E_VAULT;
  delete env.ADKM_EXE;
  delete env.GEODE_EXE;
  delete env.ADKM_E2E_EVIDENCE_DIR;
  return { ...env, ...extra };
}

function runRunner(args: string[], extraEnv: Record<string, string> = {}) {
  const evidence = mkdtempSync(path.join(tmpdir(), "adkm-smoke-gate-"));
  try {
    const r = spawnSync(
      process.execPath,
      [RUNNER, ...args, `--evidence=${evidence}`],
      { cwd: REPO_ROOT, encoding: "utf8", env: cleanEnv(extraEnv) },
    );
    const report = existsSync(path.join(evidence, "last-run.json"))
      ? (JSON.parse(readFileSync(path.join(evidence, "last-run.json"), "utf8")) as SelectedReport)
      : null;
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, report };
  } finally {
    rmSync(evidence, { recursive: true, force: true });
  }
}

describe("windows-gpu smoke suite (#459)", () => {
  it("registers the existing gpu-graph E2E script with explicit fixtures", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
    const suite = manifest.suites["windows-gpu"];
    expect(suite.requires).toEqual(["release-exe", "e2e-vault"]);
    expect(suite.entries).toHaveLength(1);
    const entry = suite.entries[0];
    expect(entry.id).toBe("gpu-graph");
    expect(entry.file).toBe("tests/e2e/gpu-graph.e2e.mjs");
    expect(entry.skip).toBeUndefined();
    expect(entry.timeoutMs).toBeGreaterThan(0);
    expect(existsSync(path.resolve(REPO_ROOT, entry.file))).toBe(true);
  });

  it("reports missing ADKM_E2E_VAULT / ADKM_EXE instead of a stale script-missing TODO", () => {
    const r = runRunner(["--suite=windows-gpu", "--check"]);
    expect(r.status).toBe(0);
    expect(r.report?.preconditions["windows-gpu"]["release-exe"].ok).toBe(false);
    expect(r.report?.preconditions["windows-gpu"]["e2e-vault"].ok).toBe(false);
    expect(r.report?.preconditions["windows-gpu"]["e2e-vault"].detail).toContain("ADKM_E2E_VAULT");
    expect(r.stdout).toContain("ADKM_E2E_VAULT");
    expect(r.report?.results[0]).toMatchObject({ id: "gpu-graph", status: "SKIP" });
    expect(r.report?.results[0].reason).not.toContain("没有该脚本");
  });

  it("fails instead of staying green when every case in the suite is skipped", () => {
    const r = runRunner(["--suite=windows-gpu"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("拒绝全绿退出");
    expect(r.report?.summary).toEqual({ total: 1, passed: 0, failed: 0, skipped: 1 });
    expect(r.report?.results[0].reason).toContain("ADKM_E2E_VAULT");
  });

  it("accepts the fixture env vars when both release exe and vault exist", () => {
    const fixtures = mkdtempSync(path.join(tmpdir(), "adkm-gpu-fixtures-"));
    try {
      const vault = path.join(fixtures, "vault");
      const exe = path.join(fixtures, "adkm.exe");
      mkdirSync(vault);
      writeFileSync(exe, "");
      const r = runRunner(["--suite=windows-gpu", "--check"], {
        ADKM_E2E_VAULT: vault,
        ADKM_EXE: exe,
      });
      expect(r.status).toBe(0);
      expect(r.report?.preconditions["windows-gpu"]["release-exe"].ok).toBe(true);
      expect(r.report?.preconditions["windows-gpu"]["e2e-vault"].ok).toBe(true);
    } finally {
      rmSync(fixtures, { recursive: true, force: true });
    }
  });
});
