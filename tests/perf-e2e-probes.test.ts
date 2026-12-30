import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { osProcessTreeRss, scanCorpus } from "../scripts/perf-e2e.mjs";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn() };
});

const MB = 1024 * 1024;
const SHELL = { bin: "pwsh", version: "pwsh 7.4.0" };

function setProcessTable(rows: unknown[]) {
  vi.mocked(spawnSync).mockReturnValue({
    status: 0,
    stdout: JSON.stringify(rows),
    stderr: "",
  } as ReturnType<typeof spawnSync>);
}

describe("perf-e2e OS process tree RSS probe", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    vi.mocked(spawnSync).mockReset();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  });

  it("includes the launched root process itself in RSS, processCount and childNames", () => {
    setProcessTable([
      { ProcessId: 1000, ParentProcessId: 500, Name: "adkm.exe", WorkingSetSize: 200 * MB },
      { ProcessId: 1001, ParentProcessId: 1000, Name: "msedge.exe", WorkingSetSize: 100 * MB },
      { ProcessId: 1002, ParentProcessId: 1001, Name: "msedge.exe", WorkingSetSize: 50 * MB },
      { ProcessId: 9999, ParentProcessId: 500, Name: "notepad.exe", WorkingSetSize: 999 * MB },
    ]);

    const result = osProcessTreeRss(1000, SHELL);
    expect(result.available).toBe(true);
    expect(result.rssMb).toBe(350);
    expect(result.processCount).toBe(3);
    expect(result.childNames).toEqual(["adkm.exe", "msedge.exe"]);
  });

  it("counts a root process with no children exactly once", () => {
    setProcessTable([{ ProcessId: 1000, ParentProcessId: 500, Name: "adkm.exe", WorkingSetSize: 200 * MB }]);

    const result = osProcessTreeRss(1000, SHELL);
    expect(result.available).toBe(true);
    expect(result.rssMb).toBe(200);
    expect(result.processCount).toBe(1);
    expect(result.childNames).toEqual(["adkm.exe"]);
  });

  it("reports unavailable when the root PID is missing from the process table", () => {
    setProcessTable([{ ProcessId: 9999, ParentProcessId: 500, Name: "notepad.exe", WorkingSetSize: 10 * MB }]);

    const result = osProcessTreeRss(1000, SHELL);
    expect(result.available).toBe(false);
    expect(result.rssMb).toBeNull();
    expect(result.processCount).toBe(0);
  });
});

describe("perf-e2e corpus scan", () => {
  const dirs: string[] = [];

  function makeVault(files: Record<string, string | Buffer>): string {
    const dir = mkdtempSync(path.join(tmpdir(), "adkm-perf-e2e-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("divides meanBytes by indexableDocs, excluding skipped large files", () => {
    const vault = makeVault({
      "a.adoc": "hello",
      "b.md": "world!",
      "big.adoc": Buffer.alloc(10 * 1024 * 1024 + 1, 0x78),
    });

    const corpus = scanCorpus(vault);
    expect(corpus.skippedLargeFiles).toBe(1);
    expect(corpus.indexableDocs).toBe(2);
    expect(corpus.totalBytes).toBe(11);
    expect(corpus.meanBytes).toBe(6);
  });

  it("returns meanBytes 0 when every indexable document was skipped", () => {
    const vault = makeVault({ "big.adoc": Buffer.alloc(10 * 1024 * 1024 + 1, 0x78) });

    const corpus = scanCorpus(vault);
    expect(corpus.indexableDocs).toBe(0);
    expect(corpus.totalBytes).toBe(0);
    expect(corpus.meanBytes).toBe(0);
  });
});
