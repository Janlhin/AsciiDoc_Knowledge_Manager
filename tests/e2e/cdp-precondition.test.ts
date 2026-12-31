import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const RUNNER = join(HERE, "run-selected.mjs");

interface Precondition {
  ok: boolean;
  detail: string;
}

/** Listen on a single loopback stack; returns null when that stack is unavailable. */
async function withListener<T>(host: string, fn: (port: number) => Promise<T>): Promise<T | null> {
  const server = net.createServer();
  const port = await new Promise<number | null>((ready) => {
    server.once("error", () => ready(null));
    server.listen(0, host, () => {
      const addr = server.address();
      ready(addr && typeof addr === "object" ? addr.port : null);
    });
  });
  if (port === null) return null;
  try {
    return await fn(port);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

/** Reproduce the WebView2 contract: CDP port reachable only on ::1 (or only on 127.0.0.1). */
async function probeCdpPrecondition(port: number): Promise<Precondition> {
  const fixture = mkdtempSync(join(tmpdir(), "adkm cdp precond "));
  // Safety guard outside finally so a guard throw never masks an in-flight failure.
  if (dirname(resolve(fixture)) !== resolve(tmpdir())) throw new Error("Unexpected fixture cleanup path");
  try {
    const manifest = join(fixture, "manifest.json");
    const evidence = join(fixture, "evidence");
    mkdirSync(evidence);
    writeFileSync(
      manifest,
      JSON.stringify({
        schema: "adkm-e2e-smoke/v1",
        suites: {
          "cdp-only": {
            requires: ["cdp"],
            entries: [{ id: "fixture", skip: "fixture entry" }],
          },
        },
      }),
      "utf8",
    );
    const result = spawnSync(
      process.execPath,
      [RUNNER, "--check", "--suite=cdp-only", `--manifest=${manifest}`, `--evidence=${evidence}`],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15000,
        env: { ...process.env, ADKM_E2E_CDP_PORT: String(port) },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const report = JSON.parse(readFileSync(join(evidence, "last-run.json"), "utf8"));
    return report.preconditions["cdp-only"].cdp as Precondition;
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const ipv6Available = (await withListener("::1", async () => true)) === true;
const freePort = await withListener("127.0.0.1", async () => 0);

describe("run-selected CDP precondition", () => {
  it.skipIf(!ipv6Available)("recognizes a CDP port bound only on IPv6 ::1 (WebView2 contract)", async () => {
    const cdp = await withListener("::1", async (port) => {
      const result = await probeCdpPrecondition(port);
      expect(result.detail).toContain(`[::1]:${port}`);
      return result;
    });
    expect(cdp?.ok).toBe(true);
  });

  it("still recognizes a CDP port bound only on IPv4 127.0.0.1", async () => {
    const cdp = await withListener("127.0.0.1", async (port) => {
      const result = await probeCdpPrecondition(port);
      expect(result.detail).toContain(`[127.0.0.1]:${port}`);
      return result;
    });
    expect(cdp?.ok).toBe(true);
  });

  it("reports MISSING with both probed hosts when no CDP port is open", async () => {
    const cdp = await probeCdpPrecondition(freePort ?? 1);
    expect(cdp.ok).toBe(false);
    expect(cdp.detail).toContain("::1");
    expect(cdp.detail).toContain("127.0.0.1");
  });
});
