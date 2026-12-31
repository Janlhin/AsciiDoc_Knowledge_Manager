// @vitest-environment jsdom
/**
 * #378: in narrow panes (400px / 200px, e.g. 800px window with split panes)
 * the GPU HUD and the graph mode-toggle labels must not wrap one character per
 * line into a tall vertical block.
 *
 * jsdom has no layout engine, so the 400px / 200px geometry below is derived
 * exclusively from the compiled stylesheets: computed white-space, flex-shrink,
 * flex-wrap, overflow, font-size and padding, plus @container (max-width: ...)
 * display:none rules. Client rects are synthesised from the resulting line
 * count (one rect per visual line). This is deterministic and fails on the
 * original CSS exactly where the real UI broke.
 */
import { compile } from "sass";
import { afterEach, describe, expect, it } from "vitest";

const GPU_CSS = compile("src/features/graph/gpu/gpu-graph.scss").css;
const GRAPH_CSS = compile("src/features/graph/graph.scss").css;
const HUD_HEIGHT_THRESHOLD = 24;
const BUTTON_HEIGHT_THRESHOLD = 24;

interface ContainerRule {
  maxWidth: number;
  selectors: string[];
  declarations: string;
}

function parseContainerRules(css: string): ContainerRule[] {
  const rules: ContainerRule[] = [];
  const blockRe = /@container\s*\(max-width:\s*(\d+)px\)\s*\{([^}]*(?:\{[^}]*\}[^}]*)*)\}/g;
  for (const block of css.matchAll(blockRe)) {
    const maxWidth = Number(block[1]);
    const body = block[2] ?? "";
    for (const inner of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      rules.push({
        maxWidth,
        selectors: (inner[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        declarations: inner[2] ?? "",
      });
    }
  }
  return rules;
}

function isHiddenByContainer(el: Element, css: string, paneWidth: number): boolean {
  for (const rule of parseContainerRules(css)) {
    if (paneWidth > rule.maxWidth) continue;
    if (!/display\s*:\s*none/.test(rule.declarations)) continue;
    if (rule.selectors.some((selector) => el.matches(selector))) return true;
  }
  return false;
}

/** Conservative single-line text width: CJK/full-width = 1em, ASCII ≈ 0.58em. */
function textWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text.trim()) {
    width += /[⺀-鿿＀-￯]/.test(ch) ? fontSize : fontSize * 0.58;
  }
  return width;
}

function visualLines(el: HTMLElement, availableWidth: number, style: CSSStyleDeclaration): number {
  const fontSize = Number.parseFloat(style.fontSize) || 12;
  const padX =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  const contentWidth = Math.max(fontSize, availableWidth - padX);
  if (style.whiteSpace === "nowrap" || style.whiteSpace === "pre") return 1;
  return Math.max(1, Math.ceil(textWidth(el.textContent ?? "", fontSize) / contentWidth));
}

/** Install a line-count-based getClientRects shim driven by computed CSS. */
function withLineRects(el: HTMLElement, availableWidth: number, lines?: number): DOMRect[] {
  const style = getComputedStyle(el);
  const fontSize = Number.parseFloat(style.fontSize) || 12;
  const lineHeight = fontSize * 1.2;
  const count = lines ?? visualLines(el, availableWidth, style);
  const rects = Array.from({ length: count }, (_, i) =>
    new DOMRect(0, i * lineHeight, Math.max(0, availableWidth), lineHeight),
  );
  el.getClientRects = () => rects;
  return rects;
}

function lineBoxHeight(el: HTMLElement, lineCount: number): number {
  const style = getComputedStyle(el);
  const fontSize = Number.parseFloat(style.fontSize) || 12;
  const padY =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  const borderY =
    (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
  return lineCount * fontSize * 1.2 + padY + borderY;
}

function mountGpuToolbar() {
  const style = document.createElement("style");
  style.dataset.testid = "issue-378-css";
  style.textContent = GPU_CSS;
  document.head.append(style);
  document.body.innerHTML = `
    <div class="gpu-graph-view" data-testid="gpu-view">
      <div class="gpu-stage">
        <div class="gpu-toolbar" data-testid="gpu-toolbar">
          <div class="gpu-mode-toggle">
            <button type="button" data-testid="gpu-mode-global">全局</button>
            <button type="button" data-testid="gpu-mode-local">局部</button>
            <button type="button" data-testid="gpu-mode-folder">文件夹</button>
          </div>
          <input class="gpu-search" />
          <button type="button" class="gpu-settings-btn">⚙</button>
          <button type="button" class="gpu-fit-btn">重置视图</button>
          <div class="gpu-hud" data-testid="gpu-hud">
            <span>节点: 128</span>
            <span>边: 512</span>
            <span>FPS: 60</span>
            <span data-testid="gpu-hud-layout" class="gpu-hud-detail gpu-hud-detail-layout">workers 4 · 核 8 · SAB on · WASM on · A</span>
            <span data-testid="gpu-hud-frametime" class="gpu-hud-detail gpu-hud-detail-frametime">med 12.3 / p95 18.4 / p99 22.1 / 1% 25.0 ms · visible 120/128</span>
            <span data-testid="gpu-hud-visible-edges" class="gpu-hud-detail gpu-hud-detail-frametime">edges visible 480/512</span>
          </div>
        </div>
      </div>
    </div>`;
}

function mountGraphToolbar() {
  const style = document.createElement("style");
  style.dataset.testid = "issue-378-css";
  style.textContent = GRAPH_CSS;
  document.head.append(style);
  document.body.innerHTML = `
    <div class="graph-view" data-testid="graph-view">
      <div class="graph-toolbar" data-testid="graph-toolbar">
        <div class="graph-mode-toggle">
          <button type="button" data-testid="graph-mode-global">全局</button>
          <button type="button" data-testid="graph-mode-local">局部</button>
          <button type="button" data-testid="graph-mode-folder">文件夹</button>
        </div>
        <select class="graph-depth-select"></select>
        <input class="graph-folder-search" />
        <button type="button" class="graph-fit-btn">适应视图</button>
        <button type="button" class="graph-gpu-btn">GPU 图谱</button>
      </div>
    </div>`;
}

/** Width each toolbar control consumes when it cannot be squeezed. */
function naturalControlWidth(el: HTMLElement): number {
  const style = getComputedStyle(el);
  return textWidth(el.textContent ?? "", Number.parseFloat(style.fontSize) || 12) +
    (Number.parseFloat(style.paddingLeft) || 0) +
    (Number.parseFloat(style.paddingRight) || 0) +
    (Number.parseFloat(style.borderLeftWidth) || 0) +
    (Number.parseFloat(style.borderRightWidth) || 0);
}

afterEach(() => {
  document.head.querySelectorAll("[data-testid='issue-378-css']").forEach((el) => el.remove());
  document.body.innerHTML = "";
});

describe("#378 GPU HUD and graph mode toggle in narrow panes", () => {
  it("keeps the GPU HUD on one flex line with non-shrinking nowrap spans", () => {
    mountGpuToolbar();
    const hud = document.querySelector<HTMLElement>(".gpu-hud")!;
    const hudStyle = getComputedStyle(hud);
    expect(hudStyle.flexWrap).toBe("nowrap");
    expect(hudStyle.minWidth).toBe("0px");
    expect(hudStyle.overflowX).toBe("hidden");
    expect(hudStyle.overflowY).toBe("hidden");
    expect(hudStyle.whiteSpace).toBe("nowrap");

    const spans = Array.from(hud.querySelectorAll<HTMLElement>(":scope > span"));
    expect(spans).toHaveLength(6);
    for (const span of spans) {
      const s = getComputedStyle(span);
      expect(s.flexGrow, span.textContent ?? "").toBe("0");
      expect(s.flexShrink, span.textContent ?? "").toBe("0");
      expect(s.flexBasis, span.textContent ?? "").toBe("auto");
      expect(s.whiteSpace, span.textContent ?? "").toBe("nowrap");
    }
    expect(getComputedStyle(document.querySelector<HTMLElement>(".gpu-toolbar")!).flexWrap).toBe(
      "nowrap",
    );
  });

  it("keeps the CPU graph mode-toggle buttons and adjacent toolbar controls non-wrapping", () => {
    mountGraphToolbar();
    const buttons = Array.from(
      document.querySelectorAll<HTMLElement>(".graph-toolbar .graph-mode-toggle button"),
    );
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      const s = getComputedStyle(button);
      expect(s.whiteSpace, button.textContent ?? "").toBe("nowrap");
      expect(s.flexShrink, button.textContent ?? "").toBe("0");
    }
    for (const selector of [".graph-mode-toggle", ".graph-fit-btn", ".graph-depth-select", ".graph-folder-search"]) {
      mountGraphToolbar();
      const el = document.querySelector<HTMLElement>(selector)!;
      expect(getComputedStyle(el).whiteSpace, selector).toBe("nowrap");
      expect(getComputedStyle(el).flexShrink, selector).toBe("0");
    }
  });

  for (const paneWidth of [400, 200]) {
    it(`keeps the GPU HUD single-line (<= ${HUD_HEIGHT_THRESHOLD}px) at ${paneWidth}px pane width`, () => {
      mountGpuToolbar();
      const toolbar = document.querySelector<HTMLElement>(".gpu-toolbar")!;
      const hud = document.querySelector<HTMLElement>(".gpu-hud")!;
      const toolbarStyle = getComputedStyle(toolbar);
      expect(toolbarStyle.overflowX).toBe("auto");

      const spans = Array.from(hud.querySelectorAll<HTMLElement>(":scope > span"));
      const visibleSpans = spans.filter((s) => !isHiddenByContainer(s, GPU_CSS, paneWidth));
      // Primary counters (nodes / edges / FPS) must always survive width tiers.
      expect(visibleSpans.slice(0, 3).map((s) => s.textContent)).toEqual([
        "节点: 128",
        "边: 512",
        "FPS: 60",
      ]);

      // Space left for the HUD after the non-shrinking toolbar siblings.
      const siblingWidth = Array.from(toolbar.children)
        .filter((el) => el !== hud && !isHiddenByContainer(el, GPU_CSS, paneWidth))
        .reduce((sum, el) => sum + naturalControlWidth(el as HTMLElement), 0);
      const gap = Number.parseFloat(toolbarStyle.gap) || 0;
      const hudAvailable = Math.max(0, paneWidth - 24 - siblingWidth - gap * toolbar.children.length);

      // A nowrap + flex:0 0 auto span never gets compressed to one character;
      // otherwise it shares the squeezed HUD width with its siblings.
      const spanShrinks = getComputedStyle(visibleSpans[0] ?? spans[0]).flexShrink !== "0";
      const perSpanWidth = spanShrinks
        ? hudAvailable / Math.max(1, visibleSpans.length)
        : Number.POSITIVE_INFINITY;
      const linesPerSpan = visibleSpans.map((span) =>
        visualLines(span, perSpanWidth, getComputedStyle(span)),
      );
      const hudHeight = lineBoxHeight(hud, Math.max(...linesPerSpan, 1));
      expect(hudHeight, `GPU HUD height at ${paneWidth}px`).toBeLessThanOrEqual(
        HUD_HEIGHT_THRESHOLD,
      );
      expect(Math.max(...linesPerSpan)).toBe(1);
    });

    it(`renders each mode button as one <= ${BUTTON_HEIGHT_THRESHOLD}px client rect at ${paneWidth}px pane width`, () => {
      mountGraphToolbar();
      const toolbar = document.querySelector<HTMLElement>(".graph-toolbar")!;
      const toggle = toolbar.querySelector<HTMLElement>(".graph-mode-toggle")!;
      const buttons = Array.from(toggle.querySelectorAll<HTMLElement>("button"));
      const toggleStyle = getComputedStyle(toggle);
      expect(toggleStyle.flexShrink).toBe("0");
      expect(toolbar.style.maxWidth || getComputedStyle(toolbar).maxWidth).not.toBe("none");

      const perButtonWidth = paneWidth / buttons.length;
      for (const button of buttons) {
        const style = getComputedStyle(button);
        const nonShrinking = style.whiteSpace === "nowrap" && style.flexShrink === "0";
        const rects = withLineRects(
          button,
          nonShrinking ? Number.POSITIVE_INFINITY : perButtonWidth,
        );
        expect(rects.length, `CPU button "${button.textContent}" rects at ${paneWidth}px`).toBe(1);
        expect(lineBoxHeight(button, rects.length)).toBeLessThanOrEqual(BUTTON_HEIGHT_THRESHOLD);
      }

      mountGpuToolbar();
      const gpuButtons = Array.from(
        document.querySelectorAll<HTMLElement>(".gpu-mode-toggle button"),
      );
      for (const button of gpuButtons) {
        const style = getComputedStyle(button);
        expect(style.whiteSpace, `GPU button "${button.textContent}"`).toBe("nowrap");
        expect(style.flexShrink, `GPU button "${button.textContent}"`).toBe("0");
        const rects = withLineRects(button, Number.POSITIVE_INFINITY);
        expect(rects.length, `GPU button "${button.textContent}" rects at ${paneWidth}px`).toBe(1);
        expect(lineBoxHeight(button, rects.length)).toBeLessThanOrEqual(BUTTON_HEIGHT_THRESHOLD);
      }
    });
  }
});
