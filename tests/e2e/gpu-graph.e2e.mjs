/**
 * T-063 GPU graph view — E2E against the release build over WebView2 CDP.
 *
 * This script is standalone: it does not modify run.mjs and adds no dependency.
 * By default it launches the release exe itself with the debug port injected;
 * set ADKM_E2E_ATTACH=1 to attach to an already running instance instead.
 *
 *   node tests/e2e/gpu-graph.e2e.mjs
 *   ADKM_E2E_ATTACH=1 node tests/e2e/gpu-graph.e2e.mjs
 *
 * Env: ADKM_EXE, ADKM_E2E_VAULT (required), ADKM_E2E_PORT, ADKM_TOOLS_DIR.
 * Evidence (screenshots + JSON) lands in the tools directory.
 */
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sleep, waitForCdp, connectCdp } from "./cdp.mjs";
import { decodePng, dominantColor, patchContrast, segmentInk } from "./pixel-probe.mjs";
import {
  DEV_PORT,
  CDP_PORT,
  ensureDevServer,
  waitForCdp as waitDevCdp,
  connectCdp as connectDevCdp,
  killEdgeTree,
  removeProfile,
  benchUrl,
  spawnEdge,
  openGpuView as openBenchView,
} from "../../scripts/bench-cdp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(path.dirname(HERE));

const TOOLS_DIR =
  process.env.ADKM_TOOLS_DIR || path.join(REPO_ROOT, "t063-tools");
const EVIDENCE_DIR = path.join(TOOLS_DIR, "gpu-e2e-evidence");
const EXE =
  process.env.ADKM_EXE ||
  path.join(REPO_ROOT, "src-tauri", "target", "release", "adkm.exe");
/**
 * Fixture vault for the graph benchmark. Deliberately has no built-in default:
 * the numbers only mean something against a vault with the expected node and
 * edge counts, so the path has to be supplied explicitly.
 */
const VAULT = process.env.ADKM_E2E_VAULT || "";
if (!VAULT) {
  console.error(
    "ADKM_E2E_VAULT is not set — point it at the graph fixture vault before running this suite.",
  );
  process.exit(2);
}
const PORT = Number(process.env.ADKM_E2E_PORT || 9444);
const ATTACH = process.env.ADKM_E2E_ATTACH === "1";

const OUT_JSON =
  process.env.ADKM_E2E_OUT_JSON || path.join(TOOLS_DIR, "gpu-e2e.json");
const COMPARE_JSON =
  process.env.ADKM_E2E_COMPARE_JSON || path.join(TOOLS_DIR, "e2e-419.json");
/** Filename prefix for compare-case screenshots, so reruns do not clobber evidence. */
const EVIDENCE_PREFIX = process.env.ADKM_E2E_EVIDENCE_PREFIX || "e2e-419";
/** When set, only this case runs; the rest are recorded as 未测. */
const ONLY_CASE = process.env.ADKM_E2E_ONLY || "";

const APP_SHELL = `!!document.querySelector('[data-testid="app-root"]')`;

const results = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/* ------------------------------------------------------------------ */
/* shared in-page probes                                                */
/* ------------------------------------------------------------------ */

const PIXEL_PROBE_EXPR = `(() => {
  const canvas = document.querySelector('[data-testid="gpu-canvas"]');
  if (!canvas || canvas.width < 2 || canvas.height < 2) return null;
  const probe = document.createElement('canvas');
  probe.width = canvas.width;
  probe.height = canvas.height;
  const ctx = probe.getContext('2d');
  try { ctx.drawImage(canvas, 0, 0); } catch (e) { return { error: String(e) }; }
  const img = ctx.getImageData(0, 0, probe.width, probe.height).data;
  let nonBg = 0;
  let total = 0;
  for (let i = 0; i < img.length; i += 16) {
    total += 1;
    const r = img[i], g = img[i + 1], b = img[i + 2];
    const bg = Math.abs(r - 38) < 14 && Math.abs(g - 38) < 14 && Math.abs(b - 38) < 14;
    if (!bg) nonBg += 1;
  }
  return { width: canvas.width, height: canvas.height, nonBg, total, nonBgRatio: total ? nonBg / total : 0 };
})()`;

const RENDERER_PROBE_EXPR = `(() => {
  const canvas = document.querySelector('[data-testid="gpu-canvas"]');
  if (!canvas) return null;
  const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
  if (!gl) return { renderer: 'no-webgl-context' };
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const raw = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
  return { renderer: raw || gl.getParameter(gl.RENDERER) || 'unknown' };
})()`;

const GPU_COUNTS_EXPR = `(() => {
  const root = document.querySelector('[data-gpu-graph-view]');
  if (!root) return null;
  const nodes = Number(root.getAttribute('data-gpu-graph-nodes') || 0);
  const hud = document.querySelector('[data-testid="gpu-hud"]');
  let edges = null;
  if (hud) {
    const nums = [...hud.textContent.matchAll(/(\\d+)/g)].map((m) => Number(m[1]));
    edges = nums.length >= 2 ? nums[1] : (nums[0] ?? null);
  }
  return { nodes, edges };
})()`;

const PLAIN_COUNTS_EXPR = `(() => {
  const stats = typeof window.__geodeGraphLayoutStats === 'function'
    ? window.__geodeGraphLayoutStats() : null;
  const legend = document.querySelector('[data-testid="graph-legend"]');
  let edges = null;
  let legendText = null;
  if (legend) {
    legendText = legend.textContent.trim();
    const spans = [...legend.querySelectorAll('span')].map((s) => s.textContent.trim());
    const nums = [];
    spans.forEach((s) => {
      const m = s.match(/(\\d[\\d,]*)/);
      if (m) nums.push(Number(m[1].replace(/,/g, '')));
    });
    edges = nums.length >= 2 ? nums[1] : (nums[0] ?? null);
  }
  return { nodeCount: stats ? stats.nodeCount : null, edges, legendText };
})()`;

/** Injection that blocks WebGL(2) context acquisition, for the degradation case. */
const BLOCK_WEBGL_SOURCE = `(() => {
  const proto = HTMLCanvasElement.prototype;
  const orig = proto.getContext;
  proto.getContext = function (type, attrs) {
    if (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl') return null;
    return orig.call(this, type, attrs);
  };
})()`;

/* ------------------------------------------------------------------ */
/* helpers                                                              */
/* ------------------------------------------------------------------ */

async function runCase(name, fn) {
  if (ONLY_CASE && name !== ONLY_CASE) {
    results.push({ name, ok: null, detail: `未测（本次仅运行 ${ONLY_CASE}）` });
    return;
  }
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || "" });
    console.log(`  PASS  ${name}${detail ? "  — " + detail : ""}`);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    results.push({ name, ok: false, detail });
    console.log(`  FAIL  ${name}  — ${detail}`);
  }
}

async function screenshot(c, name) {
  const r = await c.call("Page.captureScreenshot", { format: "png" });
  const buf = Buffer.from(r.data, "base64");
  const p = path.join(EVIDENCE_DIR, name);
  writeFileSync(p, buf);
  return p;
}

async function tabTitles(c) {
  return c.evaluate(`[...document.querySelectorAll('.tab-bar .tab')].map((t) => t.title || t.textContent.trim())`);
}

/** Open the GPU graph view via the command palette; fall back to the app handle. */
async function openGpuView(c) {
  await c.key("p", "KeyP", 80, 2); // Ctrl+P command palette
  await c.waitFor(`!!document.querySelector('[data-testid="palette-input"]')`, 6000, "command palette");
  await c.setInput('[data-testid="palette-input"]', "GPU");
  await sleep(300);
  const itemCount = await c.evaluate(
    `document.querySelectorAll('[data-testid="palette-item"]').length`,
  );
  if (itemCount > 0) {
    await c.click('[data-testid="palette-item"]');
  } else {
    await c.evaluate(`(() => {
      const a = window.geode && window.geode.app;
      if (a && a.commands) a.commands.execute('app:open-gpu-graph');
      else if (a && a.workspace) a.workspace.openGpuGraph();
    })()`);
  }
  await c.waitFor(`!!document.querySelector('[data-gpu-graph-view]')`, 10000, "gpu graph view mounted");
}

async function reloadApp(c) {
  await c.call("Page.reload", { ignoreCache: false });
  try {
    c.close();
  } catch {
    /* socket may already be gone */
  }
  await sleep(1500);
  const next = await connectCdp(PORT);
  await next.waitFor(APP_SHELL, 25000, "app shell after reload");
  return next;
}

function killTree(child) {
  if (!child || child.pid == null) return;
  spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
}

/* ------------------------------------------------------------------ */
/* main                                                                 */
/* ------------------------------------------------------------------ */

async function main() {
  mkdirSync(EVIDENCE_DIR, { recursive: true });

  let child = null;
  if (!ATTACH) {
    assert(existsSync(EXE), `release exe not found: ${EXE}`);
    const env = {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    };
    child = spawn(EXE, [VAULT], { env, stdio: "ignore" });
  }

  let c = null;
  try {
    await waitForCdp(PORT, 30000);
    c = await connectCdp(PORT);
    await c.waitFor(APP_SHELL, 20000, "app shell");

    let browserVersion = "unknown";
    try {
      const bv = await c.call("Browser.getVersion");
      browserVersion = bv.product || bv.userAgent || "unknown";
    } catch {
      /* version probe unavailable */
    }

    const bootEnv = await c.evaluate(`(() => ({
      ua: navigator.userAgent,
      dpr: window.devicePixelRatio || 1,
      width: window.innerWidth,
      height: window.innerHeight,
    }))()`);

    let gpuRenderer = "未测（GPU 视图尚未打开）";

    // ---- 1. entry: command palette opens the GPU graph view ----------------
    await runCase("entry-open-gpu-graph", async () => {
      await openGpuView(c);
      const attr = await c.evaluate(
        `document.querySelector('[data-gpu-graph-view]')?.getAttribute('data-gpu-graph-view')`,
      );
      const nodes = Number(
        await c.evaluate(
          `document.querySelector('[data-gpu-graph-view]')?.getAttribute('data-gpu-graph-nodes') || '0'`,
        ),
      );
      assert(attr === "ready", `view status=${attr}, expected ready`);
      assert(nodes > 0, `data-gpu-graph-nodes=${nodes}, expected > 0`);
      const rprobe = await c.evaluate(RENDERER_PROBE_EXPR);
      if (rprobe && rprobe.renderer) gpuRenderer = rprobe.renderer;
      return `status=${attr}, nodes=${nodes}, gpu=${gpuRenderer}`;
    });

    // ---- 2. render: canvas paints non-background pixels --------------------
    await runCase("render-canvas-pixels", async () => {
      const shot = await screenshot(c, "e2e-gpu-render.png");
      const probe = await c.evaluate(PIXEL_PROBE_EXPR);
      assert(probe && !probe.error, `pixel probe failed: ${JSON.stringify(probe)}`);
      assert(
        probe.nonBgRatio > 0.05,
        `non-background pixel ratio ${(probe.nonBgRatio * 100).toFixed(2)}% <= 5%`,
      );
      return `non-bg ${(probe.nonBgRatio * 100).toFixed(2)}% (${probe.nonBg}/${probe.total} samples), canvas ${probe.width}x${probe.height}; screenshot ${shot}`;
    });

    // ---- 3. click opens a note tab (weak assertion; no exposed mapping) -----
    await runCase("click-opens-note-tab", async () => {
      const before = await tabTitles(c);
      const box = await c.evaluate(`(() => {
        const el = document.querySelector('[data-testid="gpu-canvas"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      })()`);
      assert(box, "gpu canvas not found");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await c.call("Input.dispatchMouseEvent", {
          type,
          x: box.x,
          y: box.y,
          button: "left",
          clickCount: 1,
        });
      }
      await sleep(1500);
      const after = await tabTitles(c);
      const opened =
        after.length > before.length || after.some((t) => /\.md(\s|$)/i.test(t));
      assert(
        opened,
        `tab count ${before.length} -> ${after.length}, no .md tab appeared (weak assertion)`,
      );
      return `weak assertion: tabs ${before.length} -> ${after.length}; titles=${JSON.stringify(after)}`;
    });

    // ---- 3b. pointer drag: node follows pointer, background pans canvas ----
    await runCase("drag-node-and-pan-canvas", async () => {
      // The click case above switched to the opened note tab; bring GPU back.
      await openGpuView(c);
      await c.waitFor(
        `!!window.__geodeGpuGraph && window.__geodeGpuGraph()?.status === "ready"`,
        15000,
        "gpu view ready for drag",
      );
      await c
        .waitFor(`window.__geodeGpuGraph()?.settled === true`, 20000, "gpu settle")
        .catch(() => {});

      const g0 = await c.evaluate(`(() => {
        const g = window.__geodeGpuGraph && window.__geodeGpuGraph();
        const el = document.querySelector('[data-testid="gpu-canvas"]');
        if (!g || !el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left, top: r.top, width: r.width, height: r.height,
          camera: g.camera, size: g.size,
          nodes: g.nodes.map((n) => ({ id: n.id, degree: n.degree, x: n.x, y: n.y })),
          edges: g.edges.map((e) => ({ source: e.source, target: e.target, broken: e.broken })),
        };
      })()`);
      assert(g0, "gpu probe or canvas unavailable");

      const project = (n, camera, size) => ({
        x: g0.left + (n.x - camera.x) * camera.k + size.width / 2,
        y: g0.top + (n.y - camera.y) * camera.k + size.height / 2,
      });
      const inside = (p, margin) =>
        p.x > g0.left + margin &&
        p.x < g0.left + g0.width - margin &&
        p.y > g0.top + margin &&
        p.y < g0.top + g0.height - margin;

      const mouse = async (type, x, y, extra = {}) => {
        await c.call("Input.dispatchMouseEvent", {
          type,
          x,
          y,
          button: "left",
          clickCount: 1,
          ...extra,
        });
      };

      // Pick a connected node comfortably inside the canvas with a visible long incident edge
      // (probe edges reference node indices), then drag it +60/+42 CSS px.
      const targetIdx = g0.nodes.findIndex((n, i) => {
        if (n.degree < 2 || !inside(project(n, g0.camera, g0.size), 80)) return false;
        const from = project(n, g0.camera, g0.size);
        return g0.edges.some((e) => {
          if (e.source !== i && e.target !== i) return false;
          const other = g0.nodes[e.source === i ? e.target : e.source];
          if (!other) return false;
          const to = project(other, g0.camera, g0.size);
          return inside(to, 30) && Math.hypot(to.x - from.x, to.y - from.y) >= 60;
        });
      });
      assert(targetIdx >= 0, "no draggable node with a visible long edge in the gpu viewport");
      const target = g0.nodes[targetIdx];
      const start = project(target, g0.camera, g0.size);
      const moved = { x: start.x + 60, y: start.y + 42 };
      await mouse("mousePressed", start.x, start.y, { buttons: 1 });
      for (let k = 1; k <= 6; k++) {
        await mouse("mouseMoved", start.x + (60 * k) / 6, start.y + (42 * k) / 6, { buttons: 1 });
        await sleep(20);
      }
      await mouse("mouseReleased", moved.x, moved.y, { buttons: 0 });
      await sleep(1500);

      const afterDrag = await c.evaluate(`(() => {
        const g = window.__geodeGpuGraph && window.__geodeGpuGraph();
        if (!g) return null;
        return {
          camera: g.camera, size: g.size,
          nodes: g.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
          edges: g.edges.map((e) => ({ source: e.source, target: e.target })),
          viewport: { w: window.innerWidth, h: window.innerHeight },
        };
      })()`);
      assert(afterDrag, "gpu probe unavailable after drag");
      const movedIdx = afterDrag.nodes.findIndex((n) => n.id === target.id);
      assert(movedIdx >= 0, `dragged node ${target.id} missing after drag`);
      const afterNode = afterDrag.nodes[movedIdx];
      const expectedWorldX =
        g0.camera.x + (start.x - g0.left + 60 - g0.size.width / 2) / g0.camera.k;
      const expectedWorldY =
        g0.camera.y + (start.y - g0.top + 42 - g0.size.height / 2) / g0.camera.k;
      const dragErrPx =
        Math.hypot(afterNode.x - expectedWorldX, afterNode.y - expectedWorldY) * g0.camera.k;
      assert(
        dragErrPx < 30,
        `dragged node did not follow pointer: ${dragErrPx.toFixed(1)}px error`,
      );
      assert(
        Math.abs(afterDrag.camera.x - g0.camera.x) < 1e-3 &&
          Math.abs(afterDrag.camera.y - g0.camera.y) < 1e-3,
        "dragging a node panned the camera",
      );

      // Pixel-level check: the dragged node's dot and an incident edge must be painted on the
      // expected screen projection (a flipped edge shader would draw the line at the mirrored Y).
      const shotRes = await c.call("Page.captureScreenshot", { format: "png" });
      const pngBuf = Buffer.from(shotRes.data, "base64");
      writeFileSync(path.join(EVIDENCE_DIR, "e2e-gpu-after-drag.png"), pngBuf);
      const img = decodePng(pngBuf);
      const sx = img.width / afterDrag.viewport.w;
      const sy = img.height / afterDrag.viewport.h;
      const bg = dominantColor(img, {
        x: g0.left * sx,
        y: g0.top * sy,
        width: g0.width * sx,
        height: g0.height * sy,
      });
      const screenOf = (n) => project(n, afterDrag.camera, afterDrag.size);
      const draggedScreen = screenOf(afterNode);
      const dotContrast = patchContrast(
        img,
        draggedScreen.x * sx,
        draggedScreen.y * sy,
        bg,
        Math.max(1, Math.round(2 * sx)),
      );
      assert(dotContrast > 30, `dragged node dot not painted at its projected position (contrast ${dotContrast.toFixed(0)})`);

      let pixelEdge = null;
      for (const e of afterDrag.edges) {
        if (e.source !== movedIdx && e.target !== movedIdx) continue;
        const nb = afterDrag.nodes[e.source === movedIdx ? e.target : e.source];
        if (!nb) continue;
        const nbScreen = screenOf(nb);
        const len = Math.hypot(nbScreen.x - draggedScreen.x, nbScreen.y - draggedScreen.y);
        if (!inside(nbScreen, 30) || len < 45) continue;
        const a = { x: draggedScreen.x * sx, y: draggedScreen.y * sy };
        const b = { x: nbScreen.x * sx, y: nbScreen.y * sy };
        const radius = Math.max(1, Math.round(2 * sx));
        const expected = segmentInk(img, a, b, bg, { radius, points: 7 });
        const mirrored = segmentInk(
          img,
          { x: a.x, y: (2 * g0.top + g0.height) * sy - a.y },
          { x: b.x, y: (2 * g0.top + g0.height) * sy - b.y },
          bg,
          { radius, points: 7 },
        );
        pixelEdge = { neighbor: nb.id, len, expected, mirrored };
        break;
      }
      assert(pixelEdge, "no incident edge of the dragged node is inside the viewport");
      assert(
        pixelEdge.expected.hits >= pixelEdge.expected.total - 1,
        `edge pixels detached from dragged node: ${pixelEdge.expected.hits}/${pixelEdge.expected.total} samples hit along expected segment (contrasts ${JSON.stringify(pixelEdge.expected.contrasts)}, bg=${bg.join(",")})`,
      );

      // Pick an empty spot far from every node, then drag the background to pan the camera.
      let empty = null;
      for (let gy = 0; gy < 5 && !empty; gy++) {
        for (let gx = 0; gx < 5 && !empty; gx++) {
          const p = {
            x: g0.left + 24 + ((g0.width - 48) * gx) / 4,
            y: g0.top + 24 + ((g0.height - 48) * gy) / 4,
          };
          const clear = afterDrag.nodes.every((n) => {
            const sp = project(n, afterDrag.camera, afterDrag.size);
            return Math.hypot(sp.x - p.x, sp.y - p.y) > 42;
          });
          if (clear) empty = p;
        }
      }
      assert(empty, "no empty canvas spot to pan from");
      const panDx = 40;
      const panDy = -24;
      await mouse("mousePressed", empty.x, empty.y, { buttons: 1 });
      for (let k = 1; k <= 5; k++) {
        await mouse("mouseMoved", empty.x + (panDx * k) / 5, empty.y + (panDy * k) / 5, {
          buttons: 1,
        });
        await sleep(20);
      }
      await mouse("mouseReleased", empty.x + panDx, empty.y + panDy, { buttons: 0 });
      await sleep(500);

      const afterPan = await c.evaluate(`(() => {
        const g = window.__geodeGpuGraph && window.__geodeGpuGraph();
        return g ? { camera: g.camera } : null;
      })()`);
      assert(afterPan, "gpu probe unavailable after pan");
      const movedX = (afterPan.camera.x - afterDrag.camera.x) * afterDrag.camera.k;
      const movedY = (afterPan.camera.y - afterDrag.camera.y) * afterDrag.camera.k;
      assert(
        Math.abs(movedX + panDx) < 1.5 && Math.abs(movedY + panDy) < 1.5,
        `background drag pan mismatch dx=${movedX.toFixed(2)} dy=${movedY.toFixed(2)}`,
      );
      return `drag ${target.id} err=${dragErrPx.toFixed(1)}px; pan dx=${movedX.toFixed(1)} dy=${movedY.toFixed(1)}; edgePixels ${pixelEdge.expected.hits}/${pixelEdge.expected.total} (contrasts ${pixelEdge.expected.contrasts.join(",")}), dotContrast=${dotContrast.toFixed(0)}, bg=${bg.join(",")}`;
    });

    // ---- 4. degrade: real WebGL block -> banner + plain GraphView -----------
    let blockerId = null;
    await runCase("degrade-block-webgl", async () => {
      const added = await c.call("Page.addScriptToEvaluateOnNewDocument", {
        source: BLOCK_WEBGL_SOURCE,
      });
      blockerId = added.identifier || null;
      c = await reloadApp(c);
      // Belt and suspenders: re-apply the override directly on the fresh
      // document, in case the new-document hook did not run after reload.
      await c.evaluate(BLOCK_WEBGL_SOURCE);
      await openGpuView(c);
      const banner = await c.evaluate(
        `!!document.querySelector('[data-testid="gpu-fallback-banner"]')`,
      );
      const fbAttr = await c.evaluate(
        `document.querySelector('[data-gpu-graph-view]')?.getAttribute('data-gpu-graph-view')`,
      );
      const plain = await c.evaluate(`!!document.querySelector('[data-testid="graph-view"]')`);
      assert(banner, "fallback banner not visible");
      assert(fbAttr === "fallback", `data-gpu-graph-view=${fbAttr}`);
      assert(plain, "plain GraphView did not render after fallback");
      const shot = await screenshot(c, "e2e-fallback.png");
      return `banner=${banner}, fallback attr=${fbAttr}, plain GraphView=${plain}; ${shot}`;
    });

    // ---- 5. context lost: lost -> automatic recovery -> same picture --------
    await runCase("context-lost-recovery", async () => {
      if (blockerId) {
        try {
          await c.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: blockerId });
        } catch {
          /* remove best-effort */
        }
        blockerId = null;
      }
      c = await reloadApp(c);
      await openGpuView(c);
      await sleep(1500);

      /** Everything the view can report about what it is showing. */
      const VIEW_STATE = `(() => {
        const root = document.querySelector('[data-gpu-graph-view]');
        const hud = document.querySelector('[data-testid="gpu-hud-visible-edges"]');
        const frametime = document.querySelector('[data-testid="gpu-hud-frametime"]');
        const visible = frametime
          ? (String(frametime.textContent).match(/visible\\s+[0-9]+\\/[0-9]+/) || [''])[0]
          : null;
        return {
          status: root ? root.getAttribute('data-gpu-graph-view') : null,
          nodes: root ? root.getAttribute('data-gpu-graph-nodes') : null,
          edges: hud ? String(hud.textContent).trim() : null,
          visible,
        };
      })()`;

      const before = await c.evaluate(VIEW_STATE);
      const beforeShot = await screenshot(c, "e2e-context-before.png");

      const lost = await c.evaluate(`(() => {
        const canvas = document.querySelector('[data-testid="gpu-canvas"]');
        if (!canvas) return { ok: false, reason: "no gpu canvas" };
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        if (!gl) return { ok: false, reason: "no gl context" };
        const ext = gl.getExtension('WEBGL_lose_context');
        if (!ext) return { ok: false, reason: "WEBGL_lose_context unavailable" };
        ext.loseContext();
        return { ok: true };
      })()`);
      assert(lost.ok, lost.reason || "loseContext failed");

      // The view must stay on the GPU path while it waits for the browser.
      await sleep(300);
      const during = await c.evaluate(VIEW_STATE);
      const bannerDuring = await c.evaluate(
        `!!document.querySelector('[data-testid="gpu-fallback-banner"]')`,
      );
      assert(
        during.status === "recovering" || during.status === "ready",
        `status while lost = ${during.status}`,
      );
      assert(!bannerDuring, "fallback banner appeared before any recovery attempt");

      // Hand the context back: the renderer rebuilds and repaints by itself.
      const restored = await c.evaluate(`(() => {
        const canvas = document.querySelector('[data-testid="gpu-canvas"]');
        if (!canvas) return { ok: false, reason: "no gpu canvas" };
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        if (!gl) return { ok: false, reason: "no gl context" };
        const ext = gl.getExtension('WEBGL_lose_context');
        if (!ext) return { ok: false, reason: "WEBGL_lose_context unavailable" };
        ext.restoreContext();
        return { ok: true };
      })()`);
      assert(restored.ok, restored.reason || "restoreContext failed");

      await c.waitFor(
        `document.querySelector('[data-gpu-graph-view]')?.getAttribute('data-gpu-graph-view') === 'ready'`,
        5000,
        "gpu view back to ready after recovery",
      );
      await sleep(600);

      const after = await c.evaluate(VIEW_STATE);
      const bannerAfter = await c.evaluate(
        `!!document.querySelector('[data-testid="gpu-fallback-banner"]')`,
      );
      const plainAfter = await c.evaluate(`!!document.querySelector('[data-testid="graph-view"]')`);
      const afterShot = await screenshot(c, "e2e-context-after.png");

      assert(!bannerAfter, "fallback banner shown although the context came back");
      assert(!plainAfter, "plain GraphView took over although the context came back");
      assert(after.status === "ready", `status after recovery = ${after.status}`);
      assert(after.nodes === before.nodes, `nodes ${before.nodes} -> ${after.nodes}`);
      assert(after.edges === before.edges, `visible edges ${before.edges} -> ${after.edges}`);
      assert(after.visible === before.visible, `visible nodes ${before.visible} -> ${after.visible}`);
      return `before={${before.nodes} nodes, ${before.edges}} -> after={${after.nodes} nodes, ${after.edges}}; ${beforeShot} -> ${afterShot}`;
    });

    // ---- 6. 419 comparison: GPU vs plain GraphView counts -----------------
    let comparison = null;
    await runCase("compare-419-counts", async () => {
      c = await reloadApp(c);
      await openGpuView(c);
      await sleep(1200);
      const gpu = await c.evaluate(GPU_COUNTS_EXPR);
      const gpuShot = await screenshot(c, `${EVIDENCE_PREFIX}-gpu.png`);

      await c.evaluate(`(() => {
        const a = window.geode && window.geode.app;
        if (a && a.commands) a.commands.execute('app:open-graph');
        else if (a && a.workspace) a.workspace.openGraph();
      })()`);
      await c.waitFor(`!!document.querySelector('[data-testid="graph-view"]')`, 10000, "plain GraphView mounted");
      await sleep(1200);
      const plain = await c.evaluate(PLAIN_COUNTS_EXPR);
      const plainShot = await screenshot(c, `${EVIDENCE_PREFIX}-plain.png`);

      const nodesMatch = gpu.nodes === plain.nodeCount;
      const edgesMatch = gpu.edges === plain.edges;
      const edgesPositive = Number(gpu.edges) > 0 && Number(plain.edges) > 0;
      comparison = {
        gpu,
        plain,
        nodesMatch,
        edgesMatch,
        edgesPositive,
        evidence: { gpuShot, plainShot },
      };
      writeFileSync(
        COMPARE_JSON,
        JSON.stringify(
          {
            schema: "t063-gpu-compare/v1",
            timestamp: new Date().toISOString(),
            vault: VAULT,
            comparison,
          },
          null,
          2,
        ),
        "utf8",
      );
      assert(nodesMatch, `node count mismatch: gpu=${gpu.nodes} plain=${plain.nodeCount}`);
      assert(edgesMatch, `edge count mismatch: gpu=${gpu.edges} plain=${plain.edges}`);
      if (process.env.ADKM_E2E_REQUIRE_EDGES === "1") {
        assert(edgesPositive, `edges not positive: gpu=${gpu.edges} plain=${plain.edges}`);
      }
      return `gpu nodes=${gpu.nodes} edges=${gpu.edges}; plain nodes=${plain.nodeCount} edges=${plain.edges}; nodesMatch=${nodesMatch} edgesMatch=${edgesMatch} edgesPositive=${edgesPositive}`;
    });

    const failed = results.filter((r) => r.ok === false);
    const skipped = results.filter((r) => r.ok === null);
    const passed = results.filter((r) => r.ok === true);
    const report = {
      schema: "t063-gpu-e2e/v1",
      timestamp: new Date().toISOString(),
      env: {
        exe: EXE,
        vault: VAULT,
        cdpPort: PORT,
        headless: false,
        browserVersion,
        userAgent: bootEnv.ua,
        dpr: bootEnv.dpr,
        viewport: { width: bootEnv.width, height: bootEnv.height },
        gpuRenderer,
      },
      comparison,
      cases: results.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })),
      summary: {
        total: results.length,
        passed: passed.length,
        failed: failed.length,
        skipped: skipped.length,
      },
    };
    writeFileSync(OUT_JSON, JSON.stringify(report, null, 2), "utf8");
    console.log(`\n${report.summary.passed}/${report.summary.total} passed; report ${OUT_JSON}`);
    return failed.length === 0 ? 0 : 1;
  } finally {
    killTree(child);
  }
}

/* ------------------------------------------------------------------ */
/* bench Edge phase: pool worker + downgrade visibility (dev server)   */
/* ------------------------------------------------------------------ */

const BENCH_PROBE_EXPR = ({ nodes, edges, seed, workers, sab }) => `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function rng(seed) {
    let s = (seed >>> 0) || 1;
    return () => { s ^= (s << 13) >>> 0; s ^= s >>> 17; s ^= (s << 5) >>> 0; s >>>= 0; return s / 4294967296; };
  }
  function makeGraph(n, e, seed) {
    const rnd = rng(seed);
    const deg = new Array(n).fill(0);
    const nodes = Array.from({ length: n }, (_, i) => ({ id: 'n' + i, label: 'n' + i, resolved: true, degree: 0 }));
    const edges = [];
    for (let k = 0; k < e; k++) {
      const a = Math.floor(rnd() * n);
      let b = Math.floor(rnd() * n);
      if (b === a) b = (b + 1) % n;
      edges.push({ source: a, target: b, broken: false });
      deg[a]++; deg[b]++;
    }
    nodes.forEach((nd, i) => { nd.degree = deg[i]; });
    return { nodes, edges };
  }
  const client = await import('/src/features/graph/gpu/layout-client.ts');
  const graph = makeGraph(${nodes}, ${edges}, ${seed});
  const handle = client.createAsyncLayout(graph, undefined, { forceWorkers: ${workers}, sab: ${sab === "on"} });
  handle.start();
  window.__benchE2E = { handle };
  await sleep(1500);
  return { ok: true, mode: handle.mode, stats: handle.stats() };
})()`;

const BENCH_TICK_EXPR = `(() => {
  const h = window.__benchE2E?.handle;
  if (!h) return null;
  const s = h.stats();
  return { tickCount: s.tickCount, frozen: s.frozen, tier: s.tier, tierReason: s.tierReason, workers: s.workers, sab: s.sab, wasm: s.wasm };
})()`;

const BENCH_HUD_EXPR = `(() => { const el = document.querySelector('[data-testid="gpu-hud-layout"]'); return { text: el ? el.innerText.trim() : null }; })()`;

/**
 * Capture the GPU canvas region and analyse the *composited* pixels in-page.
 *
 * HUD text and "canvas is not blank" can both be green while no node is drawn
 * (edges alone fill the canvas). `interior` counts pixels whose whole 3x3
 * neighbourhood shares one non-background colour: a 1-2 px line never produces
 * one, a filled node quad does. `luma` is the mean Y of the frame, used by the
 * black-frame case.
 */
async function captureCanvasStats(c) {
  const rect = await c.evaluate(`(() => {
    const el = document.querySelector('[data-testid="gpu-canvas"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return null;
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  })()`);
  if (!rect) throw new Error("gpu canvas is not measurable");
  const shot = await c.call("Page.captureScreenshot", {
    format: "png",
    clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
  });
  if (!shot?.data) throw new Error("captureScreenshot returned no image data");
  return c.evaluate(`(async () => {
    const img = new Image();
    img.src = "data:image/png;base64,${shot.data}";
    await img.decode();
    const cv = document.createElement("canvas");
    cv.width = img.naturalWidth;
    cv.height = img.naturalHeight;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const W = cv.width, H = cv.height;
    const imgData = ctx.getImageData(0, 0, W, H).data;
    const px = new Uint32Array(imgData.buffer);
    const freq = new Map();
    let luma = 0;
    for (let i = 0; i < px.length; i++) {
      const v = px[i];
      freq.set(v, (freq.get(v) || 0) + 1);
      const o = i * 4;
      luma += 0.299 * imgData[o] + 0.587 * imgData[o + 1] + 0.114 * imgData[o + 2];
    }
    let bg = 0, best = -1;
    for (const [v, n] of freq) if (n > best) { best = n; bg = v; }
    let interior = 0, nonBg = 0;
    for (let y = 1; y < H - 1; y++) {
      const row = y * W;
      for (let x = 1; x < W - 1; x++) {
        const i = row + x;
        const v = px[i];
        if (v !== bg) nonBg++;
        if (v === bg) continue;
        if (px[i - 1] === v && px[i + 1] === v && px[i - W] === v && px[i + W] === v &&
            px[i - W - 1] === v && px[i - W + 1] === v && px[i + W - 1] === v && px[i + W + 1] === v) interior++;
      }
    }
    return { w: W, h: H, luma: luma / px.length, bgShare: best / px.length, interior, nonBg, distinct: freq.size };
  })()`);
}

const GL_INVALID_OPERATION = 0x0502;

async function runBenchEdgeCases() {
  mkdirSync(path.join(TOOLS_DIR, "p063-bench"), { recursive: true });
  const benchResults = [];
  const notes = [];
  let edge = null;
  let profileDir = "";
  let code = 0;

  const push = async (name, fn) => {
    try {
      const detail = await fn();
      benchResults.push({ name, ok: true, detail: detail || "" });
      console.log(`  PASS  ${name}${detail ? "  — " + detail : ""}`);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      benchResults.push({ name, ok: false, detail });
      console.log(`  FAIL  ${name}  — ${detail}`);
      code = 1;
    }
  };

  try {
    await ensureDevServer(notes, DEV_PORT, REPO_ROOT);
    profileDir = path.join(TOOLS_DIR, `edge-profile-e2e-${Date.now()}`);
    edge = spawnEdge({
      cdpPort: CDP_PORT,
      profileDir,
      url: benchUrl({ workerCount: 8, tier: "auto", sab: "on" }, DEV_PORT),
    });
    await waitDevCdp(CDP_PORT, 30000);
    const c = await connectDevCdp(CDP_PORT, { marker: "gpu-bench=1" });
    await c.waitFor(APP_SHELL, 75000, "app shell");

    const openBench = async (params) => {
      await c.call("Page.navigate", { url: benchUrl(params, DEV_PORT) });
      await c.waitFor(APP_SHELL, 75000, "app shell");
      await openBenchView(c);
      await c.waitFor(`!!window.__adkmGpuBench`, 30000, "bench hook attached");
      await c.call("Page.bringToFront");
    };

    // ① 8 workers: observed pool >= 4, HUD shows "workers 8".
    await push("bench-pool-workers-8", async () => {
      await openBench({ workerCount: 8, tier: "auto", sab: "on" });
      await c.evaluate(`window.__adkmGpuBench.load(100000, 200000, 1)`);
      await sleep(1500);
      await c.evaluate(`window.__adkmGpuBench.run(120)`);
      const probe = await c.evaluate(
        BENCH_PROBE_EXPR({ nodes: 100000, edges: 200000, seed: 1, workers: 8, sab: "on" }),
      );
      assert(probe?.ok, "bench probe did not initialize");
      assert(probe.stats.workers >= 4, `observed workers=${probe.stats.workers}, expected >= 4`);
      const hud = await c.evaluate(BENCH_HUD_EXPR);
      const hudText = hud?.text ?? null;
      assert(hudText && /workers\s+8/.test(hudText), `HUD workers text: ${hudText}`);
      return `observed workers=${probe.stats.workers} tier=${probe.stats.tier} sab=${probe.stats.sab} hud="${hudText}"`;
    });

    // ② Downgrade visible: SAB off surfaces a tier reason, no blank/frozen.
    await push("bench-downgrade-visible", async () => {
      await openBench({ workerCount: 1, tier: "auto", sab: "off" });
      await c.evaluate(`window.__adkmGpuBench.load(100000, 200000, 1)`);
      await sleep(1500);
      await c.evaluate(`window.__adkmGpuBench.run(120)`);
      const probe = await c.evaluate(
        BENCH_PROBE_EXPR({ nodes: 100000, edges: 200000, seed: 1, workers: 1, sab: "off" }),
      );
      assert(probe?.ok, "bench probe did not initialize");
      assert(probe.stats.tierReason, "tier reason missing after SAB off");
      const hud = await c.evaluate(BENCH_HUD_EXPR);
      const hudText = hud?.text ?? null;
      assert(hudText && hudText.includes("("), `downgrade reason not visible in HUD: ${hudText}`);
      const canvas = await c.evaluate(`!!document.querySelector('[data-testid="gpu-canvas"]')`);
      assert(canvas, "gpu canvas missing (blank screen)");
      const first = await c.evaluate(BENCH_TICK_EXPR);
      await sleep(1200);
      const second = await c.evaluate(BENCH_TICK_EXPR);
      assert(first && second, "tick snapshot unavailable");
      assert(second.tickCount > first.tickCount, `tickCount stalled: ${first.tickCount} -> ${second.tickCount}`);
      assert(second.frozen !== true, "layout reported frozen");
      return `tier=${second.tier} reason="${second.tierReason}" tick ${first.tickCount} -> ${second.tickCount}; hud="${hudText}"`;
    });

    // ③ Node pixels: discs must actually be drawn, with no GL_INVALID_OPERATION.
    await push("bench-node-pixels", async () => {
      await openBench({ workerCount: 4, tier: "auto", sab: "on" });
      await c.evaluate(`window.__adkmGpuBench.load(467, 932, 1)`);
      await sleep(1500);
      const pixels = await captureCanvasStats(c);
      const glErrors = await c.evaluate(`(() => {
        const gl = document.querySelector('[data-testid="gpu-canvas"]').getContext('webgl2');
        const out = [];
        for (let i = 0; i < 16; i++) { const e = gl.getError(); if (e === gl.NO_ERROR) break; out.push(e); }
        return out;
      })()`);
      const invalid = (glErrors || []).filter((e) => e === GL_INVALID_OPERATION);
      assert(invalid.length === 0, `GL_INVALID_OPERATION x${invalid.length} while drawing (nodes likely rejected)`);
      assert(
        pixels.interior >= 60,
        `no node discs on screen: interior=${pixels.interior} (${pixels.w}x${pixels.h}, nonBg ${pixels.nonBg}, colours ${pixels.distinct})`,
      );
      return `interior=${pixels.interior} ${pixels.w}x${pixels.h} nonBg=${pixels.nonBg} colours=${pixels.distinct} glErrors=0`;
    });

    // ④ No black frame: same-size re-measure must not reset the drawing buffer.
    await push("bench-no-black-frame", async () => {
      await openBench({ workerCount: 4, tier: "auto", sab: "on" });
      await c.evaluate(`window.__adkmGpuBench.load(467, 932, 1)`);
      await sleep(1200);
      // The old bug assigned canvas.width/height on every measure(), clearing
      // the buffer even when the size did not change. Count those no-op writes.
      await c.evaluate(`(() => {
        const cv = document.querySelector('[data-testid="gpu-canvas"]');
        const d = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
        window.__sameSizeWrites = 0;
        Object.defineProperty(cv, 'width', {
          configurable: true,
          get() { return d.get.call(this); },
          set(v) { if (Number(v) === d.get.call(this)) window.__sameSizeWrites++; d.set.call(this, v); },
        });
        return true;
      })()`);
      const baseline = await captureCanvasStats(c);
      const samples = [];
      for (let i = 0; i < 6; i++) {
        await c.evaluate(`window.dispatchEvent(new Event('resize'))`);
        await sleep(80);
        samples.push((await captureCanvasStats(c)).luma);
      }
      const writes = await c.evaluate(`window.__sameSizeWrites || 0`);
      assert(writes === 0, `${writes} same-size canvas.width writes (each resets the drawing buffer)`);
      const min = Math.min(baseline.luma, ...samples);
      assert(
        min > 60,
        `black frame detected: min luma ${min.toFixed(1)} (baseline ${baseline.luma.toFixed(1)}, samples ${samples.map((v) => v.toFixed(0)).join(",")})`,
      );
      return `sameSizeWrites=0 luma baseline=${baseline.luma.toFixed(1)} samples=[${samples.map((v) => Math.round(v)).join(",")}]`;
    });

    await c
      .evaluate(`(() => { const h = window.__benchE2E?.handle; if (h) { try { h.stop(); } catch {}; try { h.destroy(); } catch {}; } window.__benchE2E = null; return true; })()`)
      .catch(() => {});

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const report = {
      schema: "t063-gpu-e2e-bench/v1",
      timestamp: new Date().toISOString(),
      env: { devPort: DEV_PORT, cdpPort: CDP_PORT, headless: false, notes },
      cases: benchResults.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })),
      summary: {
        total: benchResults.length,
        passed: benchResults.filter((r) => r.ok).length,
        failed: benchResults.filter((r) => r.ok === false).length,
      },
    };
    const outJson = path.join(TOOLS_DIR, "p063-bench", `gpu-e2e-bench-${stamp}.json`);
    writeFileSync(outJson, JSON.stringify(report, null, 2), "utf8");
    console.log(`\n${report.summary.passed}/${report.summary.total} passed; report ${outJson}`);
    return code;
  } finally {
    if (edge) killEdgeTree(profileDir);
    if (profileDir) await removeProfile(profileDir);
  }
}

if (process.env.ADKM_E2E_MODE === "bench") {
  runBenchEdgeCases()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("[gpu-e2e bench] fatal:", err);
      process.exit(1);
    });
} else {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("[gpu-e2e] fatal:", err);
      try {
        writeFileSync(
          OUT_JSON,
          JSON.stringify(
            { timestamp: new Date().toISOString(), fatal: String(err) },
            null,
            2,
          ),
          "utf8",
        );
      } catch {
        /* reporting itself failed */
      }
      process.exit(1);
    });
}
