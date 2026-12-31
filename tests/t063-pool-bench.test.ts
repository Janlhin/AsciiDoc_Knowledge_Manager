/**
 * #461 regression guard: `t063-pool-bench.mjs` must never kill processes it
 * did not spawn. Port ownership is a read-only preflight check; process-tree
 * termination is scoped to child handles owned by this script.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertPortFree, getPortOwners, killTree } from "../scripts/t063-pool-bench.mjs";

type Call = { cmd: string; args: string[] };

function recorder(stdout = "") {
  const calls: Call[] = [];
  const run = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    return { stdout };
  };
  return { calls, run };
}

describe("t063-pool-bench process ownership", () => {
  it("reports a port conflict and never kills the owning process", () => {
    const { calls, run } = recorder("  4242 \n 4343\n");
    expect(getPortOwners(9402, run)).toEqual(["4242", "4343"]);
    expect(() => assertPortFree(9402, run)).toThrow(/9402.*4242, 4343/);
    expect(calls.every((c) => c.cmd === "powershell")).toBe(true);
    expect(calls.some((c) => c.cmd === "taskkill")).toBe(false);
  });

  it("continues when no process listens on the CDP port", () => {
    const { calls, run } = recorder("");
    expect(() => assertPortFree(9402, run)).not.toThrow();
    expect(calls).toHaveLength(1);
    expect(String(calls[0].args[2])).toContain("Get-NetTCPConnection -LocalPort 9402");
  });

  it("kills only the spawned child's own PID tree", () => {
    const { calls, run } = recorder();
    killTree({ pid: 5678 }, run);
    expect(calls).toEqual([
      { cmd: "taskkill", args: ["/pid", "5678", "/T", "/F"] },
    ]);
    killTree(null, run);
    killTree({}, run);
    expect(calls).toHaveLength(1);
  });

  it("wires preflight check and owned-handle cleanup into main()", () => {
    const src = readFileSync(
      join(process.cwd(), "scripts/t063-pool-bench.mjs"),
      "utf8",
    );
    expect(src).not.toContain("killPort(");
    const mainBody = src.slice(src.indexOf("async function main()"));
    expect(mainBody.indexOf("assertPortFree(CDP_PORT)")).toBeGreaterThan(-1);
    expect(mainBody.indexOf("assertPortFree(CDP_PORT)")).toBeLessThan(
      mainBody.indexOf("ensureDevServer(notes)"),
    );
    expect(src).toContain("edgeHandle = spawn(EDGE_PATH,");
    expect(src).toContain("killTree(edgeHandle)");
  });
});
