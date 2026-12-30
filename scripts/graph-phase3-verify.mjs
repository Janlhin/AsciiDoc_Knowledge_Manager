/**
 * #324 P3 real-browser verification: insights panel / community coloring /
 * time dimension against the synthetic `?bench=200` vault.
 *
 * Reuses the existing zero-dep CDP + dev-server lifecycle helpers from
 * `bench-cdp.mjs`. Lane: dev 1441 / CDP 9241 (avoids 1420/9222/9224). Fresh
 * empty profile in the OS temp dir; only this script's own Edge tree is killed.
 * Evidence (counts + probe state, no screenshots of any private topology) goes
 * to the OS temp dir, never into the repo.
 *
 * Run from repo root:
 *   node scripts/graph-phase3-verify.mjs
 * Env: ADKM_DEV_PORT / ADKM_CDP_PORT / ADKM_BENCH / ADKM_EDGE_PATH / ADKM_HEADLESS
 */
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ensureDevServer,
  killDevServer,
  killEdgeTree,
  removeProfile,
  sleep,
  waitForCdp,
  connectCdp,
  EDGE_PATH,
} from "./bench-cdp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(HERE);
const DEV_PORT = Number(process.env.ADKM_DEV_PORT || 1441);
const CDP_PORT = Number(process.env.ADKM_CDP_PORT || 9241);
const BENCH = process.env.ADKM_BENCH || "200";
const HEADLESS = process.env.ADKM_HEADLESS !== "0";
const BROWSER = process.env.ADKM_EDGE_PATH || EDGE_PATH;
const profileDir = path.join(os.tmpdir(), `adkm-phase3-profile-${CDP_PORT}`);
const evidencePath = path.join(os.tmpdir(), "adkm-phase3-insights-e2e.json");

const notes = [];
const log = (...a) => console.log("[phase3-verify]", ...a);

const checks = [];
function ok(name, cond, extra = "") {
  checks.push({ name, pass: !!cond, extra: String(extra) });
  log(`${cond ? "✓" : "✗"} ${name}${extra ? ` (${extra})` : ""}`);
}

async function main() {
  const server = await ensureDevServer(notes, DEV_PORT, REPO_ROOT);
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });

  const url = `http://localhost:${DEV_PORT}/?bench=${BENCH}`;
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--window-size=1600,1000",
    "--window-position=0,0",
  ];
  if (HEADLESS) args.push("--headless=new");
  args.push(url);

  const child = spawn(BROWSER, args, { stdio: "ignore" });
  let cdp = null;
  try {
    await waitForCdp(CDP_PORT, 30000);
    cdp = await connectCdp(CDP_PORT, { marker: `bench=${BENCH}` });

    await cdp.waitFor(`(() => !!(window.geode && window.geode.app))()`, 15000, "geode app");
    // Open the CPU graph view (same entry as the ribbon button).
    await cdp.evaluate(`(() => { window.geode.app.workspace.openGraph(); })()`);
    await cdp.waitFor(
      `(() => typeof window.__geodeGraphCpuState === "function" && window.__geodeGraphCpuState().nodes.length > 0)()`,
      20000,
      "cpu graph mounted",
    );
    await sleep(600);

    const state = () => cdp.evaluate(`(() => window.__geodeGraphCpuState())()`);
    const baseline = await state();
    ok("baseline graph mounted with nodes/edges", baseline.nodes.length > 0,
      `${baseline.nodes.length} nodes / ${baseline.links.length} edges`);

    const ins = baseline.insights;
    ok("insights panel probe exposes a summary", !!ins && ins.totalNotes > 0,
      `notes=${ins?.totalNotes} broken=${ins?.broken} orphans=${ins?.orphans}`);
    ok("top-degree list is non-empty", Array.isArray(ins?.topDegree) && ins.topDegree.length > 0,
      `top=${ins?.topDegree?.length}`);
    ok("folder distribution present", Array.isArray(ins?.folders) && ins.folders.length > 0,
      `folders=${ins?.folders?.length}`);
    ok("insights panel DOM mounted",
      await cdp.evaluate(`(() => !!document.querySelector('[data-testid="graph-insights"]'))()`));

    // ── communities ──────────────────────────────────────────────────────
    await cdp.evaluate(`(() => window.__geodeGraphCluster(true))()`);
    await sleep(600);
    const withClusters = await state();
    ok("cluster detection reports ≥1 community", withClusters.clusters >= 1,
      `communities=${withClusters.clusters}`);
    ok("community legend chip rendered",
      await cdp.evaluate(`(() => !!document.querySelector('[data-testid="graph-legend-clusters"]'))()`));

    // ── time: color mode ───────────────────────────────────────────────────
    await cdp.evaluate(`(() => window.__geodeGraphTime("color", 30))()`);
    await sleep(600);
    const colored = await state();
    const tally = colored.timeTally;
    const tallySum = (tally.recent || 0) + (tally.older || 0) + (tally.unknown || 0);
    ok("time color mode active", colored.time === "color", `time=${colored.time}`);
    ok("time tally covers every node", tallySum === colored.nodes.length,
      `recent=${tally.recent} older=${tally.older} unknown=${tally.unknown}`);
    ok("time legend chip rendered",
      await cdp.evaluate(`(() => !!document.querySelector('[data-testid="graph-legend-time"]'))()`));

    // ── time: filter mode drops older nodes ────────────────────────────────
    await cdp.evaluate(`(() => window.__geodeGraphTime("filter", 30))()`);
    await sleep(600);
    const filtered = await state();
    ok("filter mode keeps recent + unknown, drops older",
      filtered.nodes.length < colored.nodes.length,
      `${filtered.nodes.length} < ${colored.nodes.length}`);
    ok("filter mode reports filter time", filtered.time === "filter");

    // ── settings controls present (accessibility / testids) ────────────────
    await cdp.evaluate(`(() => {
      const b = document.querySelector('[data-testid="graph-settings-toggle"]');
      if (b) b.click();
    })()`);
    await sleep(300);
    ok("cluster toggle control present",
      await cdp.evaluate(`(() => !!document.querySelector('[data-testid="graph-clusters"]'))()`));
    ok("time mode select present",
      await cdp.evaluate(`(() => !!document.querySelector('[data-testid="graph-time-mode"]'))()`));
    ok("recent-days select present",
      await cdp.evaluate(`(() => !!document.querySelector('[data-testid="graph-time-days"]'))()`));

    const evidence = {
      at: new Date().toISOString(),
      browser: BROWSER,
      devPort: DEV_PORT,
      cdpPort: CDP_PORT,
      bench: BENCH,
      headless: HEADLESS,
      baseline: {
        nodes: baseline.nodes.length,
        edges: baseline.links.length,
        insights: baseline.insights,
      },
      clusters: withClusters.clusters,
      time: { mode: filtered.time, tally, filteredNodes: filtered.nodes.length },
      checks,
    };
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
    log(`evidence → ${evidencePath}`);
  } finally {
    if (cdp) cdp.close();
    child.kill();
    killEdgeTree(profileDir);
    await sleep(300);
    removeProfile(profileDir);
    if (!server.reused) killDevServer(DEV_PORT);
  }

  const failed = checks.filter((c) => !c.pass);
  log(`\nphase3 verify: ${checks.length - failed.length}/${checks.length} passed`);
  if (failed.length) {
    log("FAILED:", failed.map((f) => f.name).join(", "));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("[phase3-verify] fatal:", e);
  try { killEdgeTree(profileDir); } catch { /* best effort */ }
  process.exit(1);
});
