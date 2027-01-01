/**
 * Issue #646 — measured executable SHA256 + build profile identity.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeBinary } from "../scripts/perf-e2e.mjs";
import { buildReport } from "../scripts/perf-e2e-core.ts";

describe("perf-e2e binary identity (#646)", () => {
  let root: string;
  let exe: string;
  let markerDir: string;
  let markerPath: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "adkm-perf-binary-"));
    markerDir = path.join(root, "src-tauri", "target", "release");
    mkdirSync(markerDir, { recursive: true });
    exe = path.join(markerDir, "adkm.exe");
    writeFileSync(exe, "fake-release-binary");
    markerPath = path.join(markerDir, "adkm.build-profile.json");
    delete process.env.ADKM_E2E_BUILD_PROFILE;
  });

  afterEach(() => {
    delete process.env.ADKM_E2E_BUILD_PROFILE;
    rmSync(root, { recursive: true, force: true });
  });

  it("records SHA256 and treats an unmarked exe as release/comparable", () => {
    const info = describeBinary(exe, root);
    expect(info.sha256).toBe(createHash("sha256").update("fake-release-binary").digest("hex"));
    expect(info.sizeBytes).toBe("fake-release-binary".length);
    expect(info.profile).toBe("release");
    expect(info.comparableToBaseline).toBe(true);
  });

  it("flags a fast-build exe whose marker hash matches as not comparable", () => {
    const sha = describeBinary(exe, root).sha256;
    writeFileSync(markerPath, JSON.stringify({
      profile: "fast", optLevel: "1", lto: "thin", codegenUnits: 16, exeSha256: sha,
    }));
    const info = describeBinary(exe, root);
    expect(info.profile).toBe("fast");
    expect(info.comparableToBaseline).toBe(false);
    expect(info.buildNotes.join(" ")).toContain("opt-level=1");
  });

  it("ignores a stale marker whose hash no longer matches the exe", () => {
    writeFileSync(markerPath, JSON.stringify({
      profile: "fast", exeSha256: "0".repeat(64),
    }));
    const info = describeBinary(exe, root);
    expect(info.profile).toBe("release");
    expect(info.comparableToBaseline).toBe(true);
    expect(info.buildNotes.join(" ")).toContain("stale");
  });

  it("reports missing exe as unknown and includes binary in buildReport", () => {
    const missing = describeBinary(null, root);
    expect(missing.profile).toBe("unknown");
    expect(missing.comparableToBaseline).toBe(false);
    const report = buildReport({
      exe: null,
      binary: missing,
      vault: null,
      port: 9446,
      attach: false,
      machine: { os: "test", arch: "x64", cpu: "test", cpuCores: 1, totalMemoryMb: 1, node: "v22", webview2: null, gpuRenderer: null },
      corpus: null,
      measurements: {},
    });
    expect(report.binary).toEqual(missing);
  });
});
