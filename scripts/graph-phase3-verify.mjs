/**
 * #324 P2 — real-browser (Chrome/Edge) verification for view management & export.
 *
 * Boots the dev server on the reserved lane (dev 1442 / CDP 9242; avoids the
 * occupied 1420/9224/9222), loads the synthetic `?bench=200` vault, opens the
 * CPU graph view, then drives the P2 probes end to end:
 *
 *  - colour-group preset rules: add / toggle / reorder / remove / reset;
 *  - view snapshots: save / restore / delete, persisted to localStorage;
 *  - visible-subgraph export: adjacency JSON + SVG content and PNG canvas contract.
 *
 * Evidence (exported JSON/SVG, one screenshot) goes only to the system temp dir;
 * no private topology leaves the machine. Zero new dependencies: reuses the CDP
 * helpers in `bench-cdp.mjs`.
 *
 * Usage:
 *   node scripts/graph-phase3-verify.mjs
 *   ADKM_BROWSER_PATH="C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" \
 *     node scripts/graph-phase3-verify.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  connectCdp,
  ensureDevServer,
  killDevServer,
  removeProfile,
  sleep,
  spawnEdge,
  waitForCdp,
} from "./bench-cdp.mjs";

const DEV_PORT = Number(process.env.ADKM_VERIFY_DEV_PORT || 1442);
const CDP_PORT = Number(process.env.ADKM_VERIFY_CDP_PORT || 9242);
const BENCH_COUNT = process.env.ADKM_VERIFY_BENCH || "200";
const BROWSER_PATH = process.env.ADKM_BROWSER_PATH || undefined;

const APP_SHELL = `!!document.querySelector('[data-testid="app-root"]')`;
const GRAPH_VIEW = `!!document.querySelector('[data-testid="graph-view"]')`;

const failures = [];
const report = { checks: [], browser: null, evidence: [] };

function check(name, ok, detail = "") {
  report.checks.push({ name, ok: !!ok, detail });
  if (!ok) failures.push(`${name}: ${detail}`);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

/** True when something is already listening on the given port (either stack). */
function portInUse(port) {
  try {
    const out = spawnSync("netstat", ["-ano"], { encoding: "utf8" }).stdout || "";
    return out.split(/\r?\n/).some((line) => {
      const m = line.match(/^\s*TCP\s+(?:127\.0\.0\.1|\[::1\]):(\d+)\s+\S+\s+LISTENING\s+\d+/);
      return m && Number(m[1]) === port;
    });
  } catch {
    return false;
  }
}

async function openGraphView(c) {
  await c.evaluate(`(() => {
    const app = window.geode && window.geode.app;
    if (app && app.commands && typeof app.commands.execute === "function") {
      app.commands.execute("app:open-graph");
    } else if (app && app.workspace && typeof app.workspace.openGraph === "function") {
      app.workspace.openGraph();
    }
  })()`);
  await c.waitFor(GRAPH_VIEW, 15000, "CPU graph view mounted");
  await c.waitFor(`(window.__geodeGraphCpuState && window.__geodeGraphCpuState().nodes.length > 0)`, 20000, "graph populated");
}

async function main() {
  const notes = [];
  if (portInUse(DEV_PORT) || portInUse(CDP_PORT)) {
    console.error(`port conflict: ${DEV_PORT}/${CDP_PORT} already in use (expected free lane)`);
    process.exit(2);
  }

  const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  const { child: devChild, reused } = await ensureDevServer(notes, DEV_PORT, repoRoot);
  console.log(`dev server ${reused ? "reused" : "started"} on :${DEV_PORT}`);

  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), "adkm-graph-phase3-"));
  console.log(`evidence dir: ${evidenceDir}`);

  const profileDir = path.join(os.tmpdir(), `adkm-graph-phase3-profile-${process.pid}`);
  let browserChild = null;
  let c = null;
  try {
    const url = `http://localhost:${DEV_PORT}/?bench=${BENCH_COUNT}`;
    const browserArgs = { cdpPort: CDP_PORT, profileDir, url };
    if (BROWSER_PATH) {
      // Reuse spawnEdge shape but override the executable via a one-off spawn.
      const { spawn } = await import("node:child_process");
      browserChild = spawn(BROWSER_PATH, [
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-timer-throttling",
        "--window-size=1600,1000",
        url,
      ], { stdio: "ignore" });
    } else {
      browserChild = spawnEdge(browserArgs);
    }

    await waitForCdp(CDP_PORT, 30000);
    c = await connectCdp(CDP_PORT, { marker: "bench=" });
    await c.waitFor(APP_SHELL, 30000, "app shell");
    await openGraphView(c);

    report.browser = await c.evaluate(`navigator.userAgent`);

    // Open the settings panel so the controls are live (probes also work directly).
    await c.evaluate(`(() => {
      const el = document.querySelector('[data-testid="graph-settings-toggle"]');
      if (el) el.click();
    })()`);
    await sleep(300);

    /* ---- 1. colour-group preset rules ---- */
    const probesReady = await c.evaluate(`!!(window.__geodeGraphRules && window.__geodeGraphAddRule && window.__geodeGraphExport)`);
    check("P2 probes exposed", probesReady);

    await c.evaluate(`window.__geodeGraphAddRule("text")`);
    await sleep(200);
    let rules = await c.evaluate(`window.__geodeGraphRules()`);
    check("add preset rule", rules.length === 1, `rules=${rules.length}`);

    await c.evaluate(`window.__geodeGraphToggleRule(${JSON.stringify(rules[0].id)}, false)`);
    await sleep(200);
    rules = await c.evaluate(`window.__geodeGraphRules()`);
    check("toggle rule off", rules[0].enabled === false);

    await c.evaluate(`window.__geodeGraphAddRule("path")`);
    await sleep(200);
    rules = await c.evaluate(`window.__geodeGraphRules()`);
    check("add second preset", rules.length === 2, `rules=${rules.length}`);

    const secondId = rules[1].id;
    await c.evaluate(`window.__geodeGraphMoveRule(${JSON.stringify(secondId)}, -1)`);
    await sleep(200);
    rules = await c.evaluate(`window.__geodeGraphRules()`);
    check("reorder rule up", rules[0].id === secondId);

    await c.evaluate(`window.__geodeGraphRemoveRule(${JSON.stringify(rules[1].id)})`);
    await sleep(200);
    rules = await c.evaluate(`window.__geodeGraphRules()`);
    check("remove rule", rules.length === 1);

    await c.evaluate(`window.__geodeGraphResetRules()`);
    await sleep(200);
    rules = await c.evaluate(`window.__geodeGraphRules()`);
    check("reset rules", rules.length === 0);

    /* ---- 2. view snapshots ---- */
    await c.evaluate(`window.__geodeGraphSaveSnapshot("phase3 verify")`);
    await sleep(200);
    let snaps = await c.evaluate(`window.__geodeGraphSnapshots()`);
    check("save snapshot", snaps.length === 1 && snaps[0].name === "phase3 verify");

    const persisted = await c.evaluate(`localStorage.getItem("geode.graphSnapshots")`);
    let snapParsed = null;
    try { snapParsed = JSON.parse(persisted); } catch { /* below */ }
    check("snapshot persisted", !!snapParsed && snapParsed.snapshots.length === 1);
    check("snapshot carries no topology", snapParsed ? !("nodes" in snapParsed.snapshots[0].prefs) : false);

    const snapId = snaps[0].id;
    await c.evaluate(`window.__geodeGraphRestoreSnapshot(${JSON.stringify(snapId)})`);
    await sleep(400);
    snaps = await c.evaluate(`window.__geodeGraphSnapshots()`);
    check("restore snapshot keeps entry", snaps.length === 1);

    await c.evaluate(`window.__geodeGraphDeleteSnapshot(${JSON.stringify(snapId)})`);
    await sleep(200);
    snaps = await c.evaluate(`window.__geodeGraphSnapshots()`);
    check("delete snapshot", snaps.length === 0);

    /* ---- 3. visible-subgraph export ---- */
    const jsonOut = await c.evaluate(`window.__geodeGraphExport("json")`);
    check("JSON export counts", jsonOut.nodes > 0 && jsonOut.edges >= 0, `nodes=${jsonOut.nodes} edges=${jsonOut.edges}`);
    let jsonParsed = null;
    try { jsonParsed = JSON.parse(jsonOut.json); } catch { /* below */ }
    check("JSON export valid", !!jsonParsed && jsonParsed.meta.format === "adkm-graph-export");
    check("JSON export carries three-state", Array.isArray(jsonParsed?.edges) && jsonParsed.edges.every((e) => "status" in e));
    fs.writeFileSync(path.join(evidenceDir, "graph-export.json"), jsonOut.json);
    report.evidence.push("graph-export.json");

    const svgOut = await c.evaluate(`window.__geodeGraphExport("svg")`);
    check("SVG export markup", String(svgOut.svg).startsWith("<svg") && String(svgOut.svg).includes("<circle"));
    fs.writeFileSync(path.join(evidenceDir, "graph-export.svg"), svgOut.svg);
    report.evidence.push("graph-export.svg");

    const pngOut = await c.evaluate(`window.__geodeGraphExport("png")`);
    check("PNG canvas contract", pngOut.png === true && pngOut.width === 1600 && pngOut.height === 1000,
      `canvas=${pngOut.width}x${pngOut.height}`);

    // One screenshot of the populated view (synthetic bench vault only).
    const shot = await c.call("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(evidenceDir, "graph-view.png"), Buffer.from(shot.data, "base64"));
    report.evidence.push("graph-view.png");

    const state = await c.evaluate(`window.__geodeGraphCpuState()`);
    report.graph = { nodes: state.nodes.length, links: state.links.length };
  } finally {
    if (c) c.close();
    if (browserChild) {
      // Precise tree kill: only this run's browser process + its renderers.
      if (browserChild.pid) {
        spawnSync("taskkill", ["/PID", String(browserChild.pid), "/T", "/F"]);
      }
      browserChild.kill();
    }
    await removeProfile(profileDir);
    if (devChild) killDevServer(DEV_PORT);
  }

  console.log("\n=== summary ===");
  console.log(JSON.stringify(report, null, 2));
  if (failures.length) {
    console.error(`\n${failures.length} check(s) failed:`);
    for (const f of failures) console.error(` - ${f}`);
    process.exit(1);
  }
  console.log("\nAll P2 real-browser checks passed.");
}

main().catch((e) => {
  console.error("verify failed:", e);
  process.exit(1);
});
