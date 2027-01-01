/**
 * T-063 — WebGL2 renderer for the standalone GPU graph view.
 *
 * Scope (per module contract): renderer only. No React, no entry wiring.
 *
 * Rendering strategy
 * - Nodes: instanced quads (`drawElementsInstanced` / base-instance block
 *   draws), one call per visible culling block.
 * - Edges: `drawElements(LINES)` per visible culling block, normal and broken
 *   edges in separate passes so the broken colour stays visible. The index
 *   buffers are uploaded in block order, so a visible block is one contiguous
 *   range; with no culling data the whole buffer goes in a single call.
 * - Positions: two dynamic buffers (`from` / `to`); the vertex shader mixes
 *   them with the `u_t` uniform. The per-frame CPU upload is one scalar; the
 *   two position buffers are rewritten only on a layout tick (rewind) or drag.
 * - Picking: an offscreen RGBA8 FBO renders the pick program; one `readPixels`
 *   decodes the 24-bit node id. A miss (or any readback failure) returns -1
 *   and the caller falls back to the CPU `PickIndex`.
 *
 * Per-tick upload: only the two position buffers (`bufferSubData`, ~1.6MB at
 * 100k nodes combined). Meta (radius / colour / pick id) is static after
 * `setGraph` and is rewritten only when palette or selection changes.
 */

import type {
  CameraState,
  GpuCapability,
  GpuEdge,
  GpuGraph,
  GpuNode,
  GraphPalette,
  LayoutState,
  RendererStats,
  RenderSelection,
} from "./types";
import type { BlockLayout, CullBlock, EdgeBlock } from "./culling";
import {
  EDGE_FRAGMENT_SRC,
  EDGE_VERTEX_SRC,
  NODE_FRAGMENT_SRC,
  NODE_STATE,
  NODE_VERTEX_SRC,
  PICK_FRAGMENT_SRC,
  THICK_EDGE_FRAGMENT_SRC,
  THICK_EDGE_VERTEX_SRC,
  UNIFORM,
  packNodeAlpha,
  type NodeHighlight,
} from "./shaders";
import {
  META_STRIDE,
  POS_STRIDE,
  decodePickColor,
  estimateBytes,
  hexToRgba,
  nodeRadius,
  packNodeInstances,
  resolveNodeColor,
  type NodePack,
} from "./geometry";
import { edgeVisualWidth } from "./edgeStyle";
import { FALLBACK_PALETTE } from "./palette";

export interface RendererHooks {
  onContextLost?: () => void;
  /** Fired after a `webglcontextrestored` that rebuilt every GL object. */
  onContextRestored?: () => void;
  /** Fired when the rebuild after `webglcontextrestored` could not be done. */
  onContextRestoreFailed?: () => void;
}

/** Default GPU memory guard before VBOs are allocated. */
const DEFAULT_BUDGET_BYTES = 256 * 1024 * 1024;

/** Visual detail level, aligned with the layout capability grades plus an off switch. */
export type VisualTier = "S" | "A" | "B" | "C" | "off";

/** Strength of every tunable visual effect (0 = disabled). */
export interface VisualProfile {
  /** soft node halo / bloom strength */
  halo: number;
  /** animated hover / selected / anchored ripple strength */
  ripple: number;
  /** directional flowing light along resolved edges */
  flow: number;
  /** colour gradient along resolved edges */
  gradient: number;
  /** pulse amplitude on dashed broken edges */
  pulse: number;
  /** upper bound on the backing-store pixel ratio */
  dprCap: number;
  /** true while any time-varying shader effect is enabled */
  animated: boolean;
}

const TIER_PROFILES: Record<VisualTier, Omit<VisualProfile, "animated">> = {
  S: { halo: 0.9, ripple: 1, flow: 1, gradient: 1, pulse: 1, dprCap: 2 },
  A: { halo: 0.65, ripple: 0.75, flow: 0.65, gradient: 0.85, pulse: 0.8, dprCap: 2 },
  B: { halo: 0.4, ripple: 0.4, flow: 0.3, gradient: 0.6, pulse: 0.5, dprCap: 1.5 },
  C: { halo: 0, ripple: 0, flow: 0, gradient: 0.3, pulse: 0, dprCap: 1 },
  off: { halo: 0, ripple: 0, flow: 0, gradient: 0, pulse: 0, dprCap: 1 },
};

/**
 * Resolve the concrete shader strengths. Lower tiers shed bloom and flowing
 * light first; reduced motion keeps static gradients but removes every pulse,
 * ripple and flow. The lowest grade and the explicit off switch remove all
 * decorative lighting while keeping the three edge-state patterns readable.
 */
export function resolveVisualProfile(
  tier: VisualTier,
  reducedMotion: boolean,
  enabled = true,
): VisualProfile {
  const base = TIER_PROFILES[tier] ?? TIER_PROFILES.C;
  const halo = enabled ? base.halo : 0;
  const gradient = enabled ? base.gradient : 0;
  const ripple = enabled && !reducedMotion ? base.ripple : 0;
  const flow = enabled && !reducedMotion ? base.flow : 0;
  const pulse = enabled && !reducedMotion ? base.pulse : 0;
  return {
    halo,
    ripple,
    flow,
    gradient,
    pulse,
    dprCap: enabled ? base.dprCap : 1,
    animated: ripple > 0 || flow > 0 || pulse > 0,
  };
}

/** Shared unit quad: 4 corners + 6 indices, reused by every node instance. */
const QUAD_CORNERS = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

/**
 * Thick-edge geometry: one strip quad (2 triangles) followed by one arrowhead
 * triangle. 9 vertices × [corner.x, corner.y, role] = 27 floats. `role` 0 is
 * the strip, 1 the arrowhead (the shader collapses it when arrows are off).
 */
const THICK_EDGE_VERTICES = new Float32Array([
  0, -1, 0, 1, -1, 0, 1, 1, 0,
  0, -1, 0, 1, 1, 0, 0, 1, 0,
  0, 0, 1, -1, 1, 1, -1, -1, 1,
]);
const THICK_EDGE_VERTEX_COUNT = 9;
/** Per-instance floats: from(4) + to(4) + style(4). */
const THICK_EDGE_STRIDE = 12;
const THICK_EDGE_STRIDE_BYTES = THICK_EDGE_STRIDE * 4;

interface EdgeStyle {
  /** Multiplier relative to the base thickness (aggregated count / hot). */
  widthScale: number;
  arrowDir: 1 | -1 | 0;
  targetDegree: number;
  sourceDegree: number;
  hot: boolean;
}

/** Per-vertex 0/1 marker: tells the edge shader which end of the segment a vert is. */
function edgeEnds(count: number): Float32Array {
  const out = new Float32Array(count);
  for (let i = 1; i < count; i += 2) out[i] = 1;
  return out;
}

/**
 * WebGL2 core base-instance draw (absent from the bundled TS DOM lib). The
 * method is part of the WebGL2 spec; the cast only bridges the type gap.
 */
type WebGL2BaseInstance = WebGL2RenderingContext & {
  drawElementsInstancedBaseInstance(
    mode: number,
    count: number,
    type: number,
    offset: number,
    instanceCount: number,
    baseInstance: number,
  ): void;
};

interface CompiledProgram {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

interface RendererBuffers {
  quad: WebGLBuffer | null;
  quadIndex: WebGLBuffer | null;
  from: WebGLBuffer | null;
  to: WebGLBuffer | null;
  meta: WebGLBuffer | null;
  normalEdge: WebGLBuffer | null;
  brokenEdge: WebGLBuffer | null;
  includeEdge: WebGLBuffer | null;
  normalEdgeEnd: WebGLBuffer | null;
  brokenEdgeEnd: WebGLBuffer | null;
  includeEdgeEnd: WebGLBuffer | null;
  thickGeometry: WebGLBuffer | null;
  normalThickEdge: WebGLBuffer | null;
  brokenThickEdge: WebGLBuffer | null;
  includeThickEdge: WebGLBuffer | null;
}

interface RendererVaos {
  node: WebGLVertexArrayObject | null;
  edge: WebGLVertexArrayObject | null;
  pick: WebGLVertexArrayObject | null;
  thickEdge: WebGLVertexArrayObject | null;
}

const EMPTY_SELECTION: RenderSelection = {
  hovered: null,
  selected: null,
  anchor: null,
  boxed: [],
};

export class GpuGraphRenderer {
  /** False when WebGL2 is unavailable, linking failed, or the memory guard tripped. */
  available: boolean;
  /** Capability probe result consumed by the degradation banner. */
  capability: GpuCapability;

  private readonly canvas: HTMLCanvasElement;
  private readonly hooks: RendererHooks;

  private gl: WebGL2RenderingContext | null;
  private disposed = false;
  private contextLost = false;

  private programs: {
    node: CompiledProgram | null;
    edge: CompiledProgram | null;
    pick: CompiledProgram | null;
  } = { node: null, edge: null, pick: null };
  private buffers: RendererBuffers = {
    quad: null,
    quadIndex: null,
    from: null,
    to: null,
    meta: null,
    normalEdge: null,
    brokenEdge: null,
    includeEdge: null,
    normalEdgeEnd: null,
    brokenEdgeEnd: null,
    includeEdgeEnd: null,
    thickGeometry: null,
    normalThickEdge: null,
    brokenThickEdge: null,
    includeThickEdge: null,
  };
  private vaos: RendererVaos = { node: null, edge: null, pick: null, thickEdge: null };
  private pickTexture: WebGLTexture | null = null;
  private pickFbo: WebGLFramebuffer | null = null;

  private pack: NodePack | null = null;
  private nodes: GpuNode[] = [];
  private layout: LayoutState | null = null;
  /** `to` position mirror, kept alongside `pack.positions` (the `from` mirror). */
  private toPositions: Float32Array = new Float32Array(0);
  private blockLayout: BlockLayout | null = null;
  private visibleBlocks: readonly CullBlock[] | null = null;
  private visibleEdges: {
    normal: readonly EdgeBlock[];
    broken: readonly EdgeBlock[];
    include?: readonly EdgeBlock[];
  } | null = null;
  /** base-instance draw exposed by this GL backend (some ANGLE builds omit it). */
  private supportsBaseInstance: boolean = false;
  private motionT = 1;
  private introAlpha = 1;
  /** Node radius multiplier from the display prefs; 1 = the base formula. */
  private nodeScale = 1;
  /** Edge stroke width (CSS px, before zoom division), mirrors the CPU pref. */
  private edgeThickness = 1;
  /** Directional arrowhead pref (drawn by the instanced thick-edge channel). */
  private arrows = false;
  /** Lazy instanced strip/arrow pass resources (only created when needed). */
  private thickProgram: CompiledProgram | null = null;
  private thickReady = false;
  private thickFailed = false;
  private thickNormalData = new Float32Array(0);
  private thickBrokenData = new Float32Array(0);
  private thickIncludeData = new Float32Array(0);
  private edgeStyles: { normal: EdgeStyle[]; broken: EdgeStyle[]; include: EdgeStyle[] } = {
    normal: [],
    broken: [],
    include: [],
  };
  private camera: CameraState = { x: 0, y: 0, k: 1 };
  private selection: RenderSelection = { ...EMPTY_SELECTION, boxed: [] };
  private palette: GraphPalette = { ...FALLBACK_PALETTE };
  private view = { w: 0, h: 0, dpr: 1 };
  private requestedDpr = 1;
  private visualTier: VisualTier = "A";
  private reducedMotion = false;
  private visualEnabled = true;
  private profile: VisualProfile = resolveVisualProfile("A", false);

  constructor(canvas: HTMLCanvasElement, hooks?: RendererHooks) {
    this.canvas = canvas;
    this.hooks = hooks ?? {};

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl2", {
        antialias: true,
        // Let the CSS background show through if the backing store is cleared
        // during a resize; `alpha:false` composited that clear as black.
        alpha: true,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
      });
    } catch {
      gl = null;
    }

    if (!gl) {
      this.gl = null;
      this.available = false;
      this.capability = {
        webgl2: false,
        maxTexture: 0,
        budgetBytes: DEFAULT_BUDGET_BYTES,
        reason: "no-webgl2",
      };
      return;
    }

    this.gl = gl;
    this.supportsBaseInstance =
      typeof (gl as WebGL2BaseInstance).drawElementsInstancedBaseInstance === "function";
    const renderer = probeRenderer(gl);
    const maxTexture = readIntParameter(gl, gl.MAX_TEXTURE_SIZE);
    this.capability = {
      webgl2: true,
      maxTexture,
      budgetBytes: DEFAULT_BUDGET_BYTES,
      renderer,
    };

    if (!this.rebuildAll()) {
      this.available = false;
      this.capability = { ...this.capability, reason: "program-link" };
      this.releaseAllResources();
      return;
    }

    this.available = true;
    this.attachContextListeners();
  }

  // ---------------------------------------------------------------- setup

  /** Recompile programs and rebuild static GL objects. Used by ctor and restore. */
  private rebuildAll(): boolean {
    const gl = this.gl;
    if (!gl) return false;

    const node = this.buildProgram(NODE_VERTEX_SRC, NODE_FRAGMENT_SRC);
    const edge = this.buildProgram(EDGE_VERTEX_SRC, EDGE_FRAGMENT_SRC);
    const pick = this.buildProgram(NODE_VERTEX_SRC, PICK_FRAGMENT_SRC);
    if (!node || !edge || !pick) return false;
    this.programs = { node, edge, pick };

    this.buffers.quad = gl.createBuffer();
    this.buffers.quadIndex = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.quad);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD_CORNERS, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.quadIndex);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, QUAD_INDICES, gl.STATIC_DRAW);

    this.vaos.node = gl.createVertexArray();
    this.vaos.edge = gl.createVertexArray();
    this.vaos.pick = gl.createVertexArray();

    if (this.pack) {
      this.uploadGraphBuffers();
      this.refillMetaColors();
      this.syncPositions();
    }
    return true;
  }

  private buildProgram(vsSrc: string, fsSrc: string): CompiledProgram | null {
    const gl = this.gl;
    if (!gl) return null;
    const vs = this.compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error("[gpu-graph] program link failed:", gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return null;
    }

    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    for (const name of [
      UNIFORM.camera,
      UNIFORM.viewport,
      UNIFORM.tint,
      UNIFORM.t,
      UNIFORM.intro,
      UNIFORM.dpr,
      UNIFORM.dash,
      UNIFORM.gap,
      UNIFORM.thickness,
      UNIFORM.arrows,
      UNIFORM.halo,
      UNIFORM.ripple,
      UNIFORM.flow,
      UNIFORM.gradient,
      UNIFORM.pulse,
      UNIFORM.edgeKind,
      UNIFORM.unresolvedTint,
    ]) {
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program, uniforms };
  }

  private compileShader(type: number, src: string): WebGLShader | null {
    const gl = this.gl;
    if (!gl) return null;
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error("[gpu-graph] shader compile failed:", gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  // ------------------------------------------------------------------ state

  setGraph(g: GpuGraph): void {
    this.nodes = g.nodes.slice();
    this.pack = packNodeInstances(g, {
      perm: this.blockLayout?.perm,
      edgeOrder: this.blockLayout?.edgeOrder,
    });
    this.edgeStyles = {
      normal: collectEdgeStyles(g, "normal", this.blockLayout),
      broken: collectEdgeStyles(g, "broken", this.blockLayout),
      include: collectEdgeStyles(g, "include", this.blockLayout),
    };
    this.toPositions = new Float32Array(this.pack.positions.length);
    if (!this.gl || !this.available || this.contextLost) return;

    const bytes = estimateBytes(this.pack);
    if (bytes > this.capability.budgetBytes) {
      this.capability = { ...this.capability, reason: "memory" };
      this.available = false;
      this.releaseGraphBuffers();
      return;
    }
    this.uploadGraphBuffers();
    this.refillMetaColors();
  }

  /** Attach the culling block layout (permutation + packed ranges). */
  setBlockLayout(layout: BlockLayout | null): void {
    this.blockLayout = layout;
  }

  setLayout(layout: LayoutState): void {
    this.layout = layout;
    this.syncPositions();
  }

  setCamera(c: CameraState): void {
    this.camera = { x: c.x, y: c.y, k: c.k };
  }

  setSelection(s: RenderSelection): void {
    this.selection = {
      hovered: s.hovered,
      selected: s.selected,
      anchor: s.anchor,
      boxed: s.boxed.slice(),
    };
    this.refillMetaColors();
  }

  setPalette(p: GraphPalette): void {
    this.palette = { ...p };
    this.refillMetaColors();
  }

  /**
   * Node radius multiplier (the display size slider). The radius lives in the
   * meta buffer, so this is a meta refill — no graph rebuild, no layout restart,
   * no index-buffer re-upload.
   */
  setNodeScale(scale: number): void {
    const next = Number.isFinite(scale) && scale > 0 ? scale : 1;
    if (next === this.nodeScale) return;
    this.nodeScale = next;
    this.refillMetaColors();
  }

  /** Current radius multiplier (read back by the tests / HUD). */
  get nodeSizeScale(): number {
    return this.nodeScale;
  }

  /**
   * Edge stroke width from the display prefs. Widths above 1 switch the edge
   * pass to the instanced screen-space strip channel; at 1 the legacy
   * `GL_LINES` path stays in use (ANGLE otherwise clamps lineWidth to 1).
   */
  setLinkThickness(thickness: number): void {
    this.edgeThickness = Number.isFinite(thickness) && thickness > 0 ? thickness : 1;
  }

  /** Directional arrowhead pref; the instanced edge pass draws filled glyphs. */
  setArrows(arrows: boolean): void {
    this.arrows = arrows;
  }

  /** Whether the arrowhead pref is currently on (read back by tests). */
  get arrowsOn(): boolean {
    return this.arrows;
  }

  resize(w: number, h: number, dpr: number): void {
    this.requestedDpr = Math.max(1, dpr);
    this.view = {
      w: Math.max(0, w),
      h: Math.max(0, h),
      dpr: Math.min(this.requestedDpr, this.profile.dprCap),
    };
    this.applyBackingSize();
  }

  /** Backing-store write, skipped when the pixel dimensions are unchanged. */
  private applyBackingSize(): void {
    if (!this.gl) return;
    const pxW = Math.round(this.view.w * this.view.dpr);
    const pxH = Math.round(this.view.h * this.view.dpr);
    // Assigning width/height resets the drawing buffer. Skip the write when
    // the backing store is already correct, so measurement passes with an
    // unchanged viewport cannot blank a frame.
    if (this.canvas.width === pxW && this.canvas.height === pxH) return;
    this.canvas.width = pxW;
    this.canvas.height = pxH;
    this.destroyPickTarget();
  }

  /** Select the visual grade; C and off remove bloom and flowing light. */
  setVisualTier(tier: VisualTier): void {
    if (tier === this.visualTier) return;
    this.visualTier = tier;
    this.updateVisualProfile();
  }

  /** Mirror the platform reduced-motion preference; disables all shader pulses. */
  setReducedMotion(reduced: boolean): void {
    if (reduced === this.reducedMotion) return;
    this.reducedMotion = reduced;
    this.updateVisualProfile();
  }

  /** Explicit switch to turn every decorative effect on or off. */
  setVisualEffects(enabled: boolean): void {
    if (enabled === this.visualEnabled) return;
    this.visualEnabled = enabled;
    this.updateVisualProfile();
  }

  get visualProfile(): VisualProfile {
    return this.profile;
  }

  /** True while a time-varying effect needs another frame after layout settles. */
  get visualAnimated(): boolean {
    return this.profile.animated && (this.pack?.nodeCount ?? 0) > 0;
  }

  private updateVisualProfile(): void {
    this.profile = resolveVisualProfile(this.visualTier, this.reducedMotion, this.visualEnabled);
    const dpr = Math.min(this.requestedDpr, this.profile.dprCap);
    if (dpr !== this.view.dpr) {
      this.view.dpr = dpr;
      this.applyBackingSize();
    }
  }

  /** Per-frame motion state: interpolation factor 0..1 and intro alpha 0..1. */
  setMotion(t: number, introAlpha: number): void {
    this.motionT = Math.min(1, Math.max(0, t));
    this.introAlpha = Math.min(1, Math.max(0, introAlpha));
  }

  /**
   * Visible packed blocks for this frame. `null` means "no culling" (submit the
   * whole instance set); an empty array submits no nodes.
   */
  setVisibleBlocks(blocks: readonly CullBlock[] | null): void {
    this.visibleBlocks = blocks;
  }

  /**
   * Visible edge blocks for this frame, per colour bucket. `null` (the default)
   * submits each whole index buffer in one call, which is what a build without
   * culling data gets.
   */
  setVisibleEdgeBlocks(
    blocks: {
      normal: readonly EdgeBlock[];
      broken: readonly EdgeBlock[];
      include?: readonly EdgeBlock[];
    } | null,
  ): void {
    this.visibleEdges = blocks;
  }

  /**
   * Rewind the interpolation: `from` = current display arrays, `to` = latest
   * targets. Arrays are in original node order; the block permutation remaps
   * them onto packed instance order. Called from the tick subscriber only.
   */
  rewind(fromX: Float32Array, fromY: Float32Array, toX: Float32Array, toY: Float32Array): void {
    const pack = this.pack;
    if (!pack) return;
    this.fillPacked(pack.positions, fromX, fromY);
    this.fillPacked(this.toPositions, toX, toY);
    this.uploadPositionBuffers();
  }

  /** Pin one node's both ends to the pointer position (drag follow). */
  pinDisplay(originalIndex: number, x: number, y: number): void {
    const gl = this.gl;
    const pack = this.pack;
    const perm = this.blockLayout?.perm;
    if (!gl || !pack || originalIndex < 0 || originalIndex >= this.nodes.length) return;
    const packed = perm ? perm[originalIndex] : originalIndex;
    if (packed < 0 || packed >= pack.nodeCount) return;
    pack.positions[packed * POS_STRIDE] = x;
    pack.positions[packed * POS_STRIDE + 1] = y;
    this.toPositions[packed * POS_STRIDE] = x;
    this.toPositions[packed * POS_STRIDE + 1] = y;
    const byteOffset = packed * POS_STRIDE * 4;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.from);
    gl.bufferSubData(gl.ARRAY_BUFFER, byteOffset, pack.positions, packed * POS_STRIDE, POS_STRIDE);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.to);
    gl.bufferSubData(gl.ARRAY_BUFFER, byteOffset, this.toPositions, packed * POS_STRIDE, POS_STRIDE);
    if (this.thickReady && this.needsThickPass()) this.updateThickInstances();
  }

  /** Push the latest layout positions into both dynamic position buffers (per-tick). */
  syncPositions(): void {
    const pack = this.pack;
    const layout = this.layout;
    if (!pack || !layout) return;
    this.fillPacked(pack.positions, layout.x, layout.y);
    this.fillPacked(this.toPositions, layout.x, layout.y);
    this.uploadPositionBuffers();
  }

  /** Remap original-order source arrays onto packed instance order. */
  private fillPacked(
    out: Float32Array,
    srcX: Float32Array,
    srcY: Float32Array,
  ): void {
    const pack = this.pack;
    if (!pack) return;
    const invPerm = this.blockLayout?.invPerm;
    const n = Math.min(pack.nodeCount, srcX.length, srcY.length);
    for (let p = 0; p < n; p++) {
      const orig = invPerm ? invPerm[p] : p;
      out[p * POS_STRIDE] = srcX[orig] ?? 0;
      out[p * POS_STRIDE + 1] = srcY[orig] ?? 0;
    }
  }

  private uploadPositionBuffers(): void {
    const gl = this.gl;
    const pack = this.pack;
    if (!gl || !pack || !this.buffers.from || !this.buffers.to) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.from);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, pack.positions);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.to);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.toPositions);
    if (this.thickReady && this.needsThickPass()) this.updateThickInstances();
  }

  // ----------------------------------------------------------------- render

  render(): RendererStats {
    const t0 = performance.now();
    const stats: RendererStats = {
      nodes: this.pack?.nodeCount ?? 0,
      edges: this.pack?.edgeCount ?? 0,
      edgesDrawn: 0,
      drawCalls: 0,
      frameMs: 0,
      gpu: this.capability.renderer ?? "unknown",
    };

    const gl = this.gl;
    if (!this.available || this.contextLost || this.disposed || !gl || !this.pack) {
      stats.frameMs = performance.now() - t0;
      return stats;
    }
    if (this.view.w === 0 || this.view.h === 0) {
      stats.frameMs = performance.now() - t0;
      return stats;
    }

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    if (typeof gl.lineWidth === "function") {
      gl.lineWidth(Math.min(4, Math.max(1, this.edgeThickness)));
    }

    const bg = hexToRgba(this.palette.bg);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    let drawCalls = 0;
    // CPU GraphView strokes resolved edges at globalAlpha 0.8, and broken ones
    // as a 5px/4px dash in the same alpha. GPU edges used to be opaque solid
    // lines, which read as a much heavier mesh than the Canvas2D view.
    const linkColor = hexToRgba(this.palette.link, [0.27, 0.27, 0.27, 0.8]);
    linkColor[3] *= 0.8;
    const brokenColor = hexToRgba(this.palette.broken, [0.878, 0.424, 0.459, 0.8]);
    brokenColor[3] *= 0.8;
    // #387: assembly edges sit in their own dotted gold bucket, independent of
    // ordinary solid links and red dashed broken edges.
    const includeColor = hexToRgba(this.palette.attachment, [0.878, 0.706, 0.255, 0.85]);
    let edgesDrawn = 0;

    const useThick = this.needsThickPass() && this.ensureThickResources();
    if (useThick) {
      if (this.pack.normalEdges.length > 0 && this.buffers.normalThickEdge) {
        const pass = this.drawThickEdgePass(
          this.buffers.normalThickEdge,
          this.pack.normalEdges.length / 2,
          linkColor,
          0,
          0,
          this.visibleEdges?.normal ?? null,
        );
        drawCalls += pass.calls;
        edgesDrawn += pass.edges;
      }
      if (this.pack.brokenEdges.length > 0 && this.buffers.brokenThickEdge) {
        const pass = this.drawThickEdgePass(
          this.buffers.brokenThickEdge,
          this.pack.brokenEdges.length / 2,
          brokenColor,
          5,
          4,
          this.visibleEdges?.broken ?? null,
        );
        drawCalls += pass.calls;
        edgesDrawn += pass.edges;
      }
      if (this.pack.includeEdges.length > 0 && this.buffers.includeThickEdge) {
        const pass = this.drawThickEdgePass(
          this.buffers.includeThickEdge,
          this.pack.includeEdges.length / 2,
          includeColor,
          2,
          4,
          this.visibleEdges?.include ?? null,
        );
        drawCalls += pass.calls;
        edgesDrawn += pass.edges;
      }
    } else if (this.pack.normalEdges.length > 0 && this.buffers.normalEdge) {
      const pass = this.drawEdgePass(
        this.buffers.normalEdge,
        this.buffers.normalEdgeEnd,
        this.pack.normalEdges.length,
        linkColor,
        0,
        0,
        this.visibleEdges?.normal ?? null,
      );
      drawCalls += pass.calls;
      edgesDrawn += pass.edges;
    }
    if (!useThick && this.pack.brokenEdges.length > 0 && this.buffers.brokenEdge) {
      const pass = this.drawEdgePass(
        this.buffers.brokenEdge,
        this.buffers.brokenEdgeEnd,
        this.pack.brokenEdges.length,
        brokenColor,
        5,
        4,
        this.visibleEdges?.broken ?? null,
      );
      drawCalls += pass.calls;
      edgesDrawn += pass.edges;
    }
    if (!useThick && this.pack.includeEdges.length > 0 && this.buffers.includeEdge) {
      const pass = this.drawEdgePass(
        this.buffers.includeEdge,
        this.buffers.includeEdgeEnd,
        this.pack.includeEdges.length,
        includeColor,
        2,
        4,
        this.visibleEdges?.include ?? null,
      );
      drawCalls += pass.calls;
      edgesDrawn += pass.edges;
    }
    if (this.pack.nodeCount > 0) {
      const program = this.programs.node;
      if (program) {
        gl.useProgram(program.program);
        this.uploadCommonUniforms(program);
        gl.bindVertexArray(this.vaos.node);
        drawCalls += this.drawNodeInstances();
      }
    }

    stats.drawCalls = drawCalls;
    stats.edgesDrawn = edgesDrawn;
    stats.frameMs = performance.now() - t0;
    return stats;
  }

  /**
   * Node submission: one instanced draw per visible block when the backend
   * exposes base-instance draws; otherwise a single full-graph instanced pass
   * (the block grid still drives CPU-side visibility counts / picking).
   */
  private drawNodeInstances(): number {
    const gl = this.gl;
    const pack = this.pack;
    if (!gl || !pack) return 0;
    const blocks = this.visibleBlocks;
    if (blocks === null || !this.supportsBaseInstance) {
      gl.drawElementsInstanced(
        gl.TRIANGLES,
        QUAD_INDICES.length,
        gl.UNSIGNED_SHORT,
        0,
        pack.nodeCount,
      );
      return 1;
    }
    let calls = 0;
    const gl2 = gl as WebGL2BaseInstance;
    for (const block of blocks) {
      if (block.count <= 0) continue;
      gl2.drawElementsInstancedBaseInstance(
        gl.TRIANGLES,
        QUAD_INDICES.length,
        gl.UNSIGNED_SHORT,
        0,
        block.count,
        block.base,
      );
      calls++;
    }
    return calls;
  }

  private drawEdgePass(
    indexBuffer: WebGLBuffer,
    endBuffer: WebGLBuffer | null,
    indexCount: number,
    color: [number, number, number, number],
    dash: number,
    gap: number,
    blocks: readonly EdgeBlock[] | null,
  ): { calls: number; edges: number } {
    const gl = this.gl;
    const program = this.programs.edge;
    if (!gl || !program) return { calls: 0, edges: 0 };
    // An empty visible set submits nothing at all — no program switch, no uniforms.
    if (blocks !== null && blocks.length === 0) return { calls: 0, edges: 0 };
    gl.useProgram(program.program);
    this.uploadCommonUniforms(program);
    const tint = program.uniforms[UNIFORM.tint];
    if (tint) gl.uniform4f(tint, color[0], color[1], color[2], color[3]);
    const tLoc = program.uniforms[UNIFORM.t];
    if (tLoc) gl.uniform1f(tLoc, this.motionT);
    const dashLoc = program.uniforms[UNIFORM.dash];
    if (dashLoc) gl.uniform1f(dashLoc, dash);
    const gapLoc = program.uniforms[UNIFORM.gap];
    if (gapLoc) gl.uniform1f(gapLoc, gap);
    const kindLoc = program.uniforms[UNIFORM.edgeKind];
    if (kindLoc) gl.uniform1f(kindLoc, dash > 0 ? 1 : 0);
    gl.bindVertexArray(this.vaos.edge);
    if (endBuffer) {
      gl.bindBuffer(gl.ARRAY_BUFFER, endBuffer);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 0, 0);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);

    // No culling data: submit the whole buffer, exactly as before.
    if (blocks === null) {
      gl.drawElements(gl.LINES, indexCount, gl.UNSIGNED_INT, 0);
      return { calls: 1, edges: indexCount / 2 };
    }

    // One contiguous range per visible block. Two uint32 indices per segment,
    // so the element count is `2 × count` and the byte offset `2 × base × 4`.
    let calls = 0;
    let edges = 0;
    for (const block of blocks) {
      if (block.count <= 0) continue;
      gl.drawElements(gl.LINES, block.count * 2, gl.UNSIGNED_INT, block.base * 2 * 4);
      calls++;
      edges += block.count;
    }
    return { calls, edges };
  }

  // ---------------------------------------------------- thick edge / arrows

  private needsThickPass(): boolean {
    return this.arrows || this.edgeThickness > 1.0001;
  }

  /** Lazily create the instanced strip/arrow program + buffers on first use. */
  private ensureThickResources(): boolean {
    if (this.thickReady) return true;
    if (this.thickFailed) return false;
    const gl = this.gl;
    const pack = this.pack;
    if (!gl || !pack) return false;
    const program = this.buildProgram(THICK_EDGE_VERTEX_SRC, THICK_EDGE_FRAGMENT_SRC);
    if (!program) {
      this.thickFailed = true;
      return false;
    }
    this.thickProgram = program;
    this.buffers.thickGeometry = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.thickGeometry);
    gl.bufferData(gl.ARRAY_BUFFER, THICK_EDGE_VERTICES, gl.STATIC_DRAW);
    this.vaos.thickEdge = gl.createVertexArray();
    this.rebuildThickBuffers();
    this.thickReady = true;
    return true;
  }

  private rebuildThickBuffers(): void {
    const gl = this.gl;
    const pack = this.pack;
    if (!gl || !pack || !this.vaos.thickEdge || !this.buffers.thickGeometry) return;
    if (!this.buffers.normalThickEdge) this.buffers.normalThickEdge = gl.createBuffer();
    if (!this.buffers.brokenThickEdge) this.buffers.brokenThickEdge = gl.createBuffer();
    if (pack.includeEdges.length > 0 && !this.buffers.includeThickEdge) {
      this.buffers.includeThickEdge = gl.createBuffer();
    }
    this.thickNormalData = this.buildThickData(pack.normalEdges, this.edgeStyles.normal);
    this.thickBrokenData = this.buildThickData(pack.brokenEdges, this.edgeStyles.broken);
    this.thickIncludeData = this.buildThickData(pack.includeEdges, this.edgeStyles.include);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.normalThickEdge);
    gl.bufferData(gl.ARRAY_BUFFER, this.thickNormalData, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.brokenThickEdge);
    gl.bufferData(gl.ARRAY_BUFFER, this.thickBrokenData, gl.DYNAMIC_DRAW);
    if (this.buffers.includeThickEdge) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.includeThickEdge);
      gl.bufferData(gl.ARRAY_BUFFER, this.thickIncludeData, gl.DYNAMIC_DRAW);
    }
    this.bindThickVao();
  }

  private bindThickVao(): void {
    const gl = this.gl;
    const vao = this.vaos.thickEdge;
    if (!gl || !vao || !this.buffers.thickGeometry) return;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.thickGeometry);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 3 * 4, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 3 * 4, 2 * 4);
    gl.bindVertexArray(null);
  }

  private buildThickData(pairs: Uint32Array, styles: readonly EdgeStyle[]): Float32Array<ArrayBuffer> {
    const count = Math.floor(pairs.length / 2);
    const out = new Float32Array(count * THICK_EDGE_STRIDE);
    const from = this.pack?.positions ?? new Float32Array(0);
    const to = this.toPositions;
    for (let i = 0; i < count; i++) {
      const s = pairs[i * 2] ?? 0;
      const t = pairs[i * 2 + 1] ?? 0;
      const base = i * THICK_EDGE_STRIDE;
      out[base] = from[s * 2] ?? 0;
      out[base + 1] = from[s * 2 + 1] ?? 0;
      out[base + 2] = from[t * 2] ?? 0;
      out[base + 3] = from[t * 2 + 1] ?? 0;
      out[base + 4] = to[s * 2] ?? 0;
      out[base + 5] = to[s * 2 + 1] ?? 0;
      out[base + 6] = to[t * 2] ?? 0;
      out[base + 7] = to[t * 2 + 1] ?? 0;
      const style = styles[i];
      out[base + 8] = style?.widthScale ?? 1;
      out[base + 9] = style?.arrowDir ?? 1;
      const arrowDir = style?.arrowDir ?? 1;
      const radiusDegree = arrowDir < 0 ? style?.sourceDegree ?? 0 : style?.targetDegree ?? 0;
      out[base + 10] = nodeRadius(radiusDegree, this.nodeScale);
      out[base + 11] = style?.hot ? 1 : 0;
    }
    return out;
  }

  private updateThickInstances(): void {
    const gl = this.gl;
    const pack = this.pack;
    if (!gl || !pack || !this.thickReady || !this.buffers.normalThickEdge || !this.buffers.brokenThickEdge) {
      return;
    }
    this.thickNormalData = this.buildThickData(pack.normalEdges, this.edgeStyles.normal);
    this.thickBrokenData = this.buildThickData(pack.brokenEdges, this.edgeStyles.broken);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.normalThickEdge);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.thickNormalData);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.brokenThickEdge);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.thickBrokenData);
    if (pack.includeEdges.length > 0 && this.buffers.includeThickEdge) {
      this.thickIncludeData = this.buildThickData(pack.includeEdges, this.edgeStyles.include);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.includeThickEdge);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.thickIncludeData);
    }
  }

  private bindThickInstanceAttribs(buffer: WebGLBuffer, byteOffset: number): void {
    const gl = this.gl;
    if (!gl) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, THICK_EDGE_STRIDE_BYTES, byteOffset);
    gl.vertexAttribDivisor(3, 1);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, THICK_EDGE_STRIDE_BYTES, byteOffset + 4 * 4);
    gl.vertexAttribDivisor(4, 1);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 4, gl.FLOAT, false, THICK_EDGE_STRIDE_BYTES, byteOffset + 8 * 4);
    gl.vertexAttribDivisor(5, 1);
  }

  private drawThickEdgePass(
    instanceBuffer: WebGLBuffer,
    edgeCount: number,
    color: [number, number, number, number],
    dash: number,
    gap: number,
    blocks: readonly EdgeBlock[] | null,
  ): { calls: number; edges: number } {
    const gl = this.gl;
    const program = this.thickProgram;
    const vao = this.vaos.thickEdge;
    if (!gl || !program || !vao || !instanceBuffer) return { calls: 0, edges: 0 };
    gl.useProgram(program.program);
    this.uploadCommonUniforms(program);
    const tint = program.uniforms[UNIFORM.tint];
    if (tint) gl.uniform4f(tint, color[0], color[1], color[2], color[3]);
    const tLoc = program.uniforms[UNIFORM.t];
    if (tLoc) gl.uniform1f(tLoc, this.motionT);
    const dashLoc = program.uniforms[UNIFORM.dash];
    if (dashLoc) gl.uniform1f(dashLoc, dash);
    const gapLoc = program.uniforms[UNIFORM.gap];
    if (gapLoc) gl.uniform1f(gapLoc, gap);
    const kindLoc = program.uniforms[UNIFORM.edgeKind];
    if (kindLoc) gl.uniform1f(kindLoc, dash > 0 ? 1 : 0);
    const thicknessLoc = program.uniforms[UNIFORM.thickness];
    if (thicknessLoc) gl.uniform1f(thicknessLoc, this.edgeThickness);
    const arrowsLoc = program.uniforms[UNIFORM.arrows];
    if (arrowsLoc) gl.uniform1f(arrowsLoc, this.arrows ? 1 : 0);

    gl.bindVertexArray(vao);
    if (blocks === null) {
      this.bindThickInstanceAttribs(instanceBuffer, 0);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, THICK_EDGE_VERTEX_COUNT, edgeCount);
      return { calls: 1, edges: edgeCount };
    }
    let calls = 0;
    let edges = 0;
    for (const block of blocks) {
      if (block.count <= 0) continue;
      this.bindThickInstanceAttribs(instanceBuffer, block.base * THICK_EDGE_STRIDE_BYTES);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, THICK_EDGE_VERTEX_COUNT, block.count);
      calls++;
      edges += block.count;
    }
    return { calls, edges };
  }

  // ------------------------------------------------------------------ pick

  /**
   * Read the node id under a CSS-pixel point. Returns -1 on a miss, when the
   * context is lost, or if the GPU readback fails (caller then uses CPU index).
   * The id is mapped back from packed instance order to the original graph index.
   */
  pick(cssX: number, cssY: number): number {
    const gl = this.gl;
    const pack = this.pack;
    if (!this.available || this.contextLost || this.disposed || !gl || !pack) return -1;
    if (cssX < 0 || cssY < 0 || cssX >= this.view.w || cssY >= this.view.h) return -1;

    try {
      if (!this.ensurePickTarget()) return -1;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFbo);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const program = this.programs.pick;
      if (!program) return -1;
      gl.useProgram(program.program);
      this.uploadCommonUniforms(program);
      gl.bindVertexArray(this.vaos.pick);
      this.drawNodeInstances();

      const px = Math.min(this.canvas.width - 1, Math.round(cssX * this.view.dpr));
      const py = Math.min(
        this.canvas.height - 1,
        Math.round((this.view.h - cssY) * this.view.dpr) - 1,
      );
      const buf = new Uint8Array(4);
      gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      const raw = decodePickColor(buf[0], buf[1], buf[2]);
      if (raw === 0) return -1;
      const packed = raw - 1;
      const invPerm = this.blockLayout?.invPerm;
      const original = invPerm ? invPerm[packed] : packed;
      return original >= 0 && original < this.nodes.length ? original : -1;
    } catch {
      if (gl) gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return -1;
    }
  }

  private ensurePickTarget(): boolean {
    const gl = this.gl;
    if (!gl) return false;
    if (this.pickFbo && this.pickTexture) return true;
    if (this.canvas.width === 0 || this.canvas.height === 0) return false;

    this.pickTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.pickTexture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      this.canvas.width,
      this.canvas.height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    this.pickFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      this.pickTexture,
      0,
    );
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!complete) {
      this.destroyPickTarget();
      return false;
    }
    return true;
  }

  // ------------------------------------------------------- context lifecycle

  /** Mark the context lost (test seam; the real event fires this too). */
  reportContextLost(): void {
    if (this.disposed) return;
    this.contextLost = true;
    this.hooks.onContextLost?.();
  }

  /**
   * Rebuild every GL object after `webglcontextrestored` and repaint from the
   * state we kept: the packed graph, positions, palette, selection and camera
   * all survive a loss, so the frame that comes back is the frame that was
   * there before. Returns false when the rebuild failed, in which case the
   * caller owns the fallback decision.
   */
  restore(): boolean {
    if (this.disposed || !this.gl) return false;
    this.releaseAllResources();
    this.contextLost = false;
    if (!this.rebuildAll()) {
      this.available = false;
      this.capability = { ...this.capability, reason: "program-link" };
      this.hooks.onContextRestoreFailed?.();
      return false;
    }
    this.available = true;
    this.capability = { ...this.capability, reason: undefined };
    this.hooks.onContextRestored?.();
    return true;
  }

  /** Idempotent: delete every GL object and detach listeners. Safe to call twice. */
  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachContextListeners();
    this.releaseAllResources();
    this.gl = null;
    this.available = false;
    this.pack = null;
    this.nodes = [];
  }

  // ------------------------------------------------------------ internals

  private uploadGraphBuffers(): void {
    const gl = this.gl;
    const pack = this.pack;
    if (!gl || !pack) return;

    this.buffers.from = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.from);
    gl.bufferData(gl.ARRAY_BUFFER, pack.positions, gl.DYNAMIC_DRAW);

    this.buffers.to = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.to);
    gl.bufferData(gl.ARRAY_BUFFER, this.toPositions, gl.DYNAMIC_DRAW);

    this.buffers.meta = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.meta);
    gl.bufferData(gl.ARRAY_BUFFER, pack.meta, gl.STATIC_DRAW);

    this.buffers.normalEdge = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.normalEdge);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, pack.normalEdges, gl.STATIC_DRAW);

    this.buffers.brokenEdge = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.brokenEdge);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, pack.brokenEdges, gl.STATIC_DRAW);

    if (pack.includeEdges.length > 0) {
      this.buffers.includeEdge = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.includeEdge);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, pack.includeEdges, gl.STATIC_DRAW);
    }

    this.buffers.normalEdgeEnd = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.normalEdgeEnd);
    gl.bufferData(gl.ARRAY_BUFFER, edgeEnds(pack.normalEdges.length), gl.STATIC_DRAW);

    this.buffers.brokenEdgeEnd = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.brokenEdgeEnd);
    gl.bufferData(gl.ARRAY_BUFFER, edgeEnds(pack.brokenEdges.length), gl.STATIC_DRAW);

    if (pack.includeEdges.length > 0) {
      this.buffers.includeEdgeEnd = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.includeEdgeEnd);
      gl.bufferData(gl.ARRAY_BUFFER, edgeEnds(pack.includeEdges.length), gl.STATIC_DRAW);
    }

    this.bindNodeVao(this.vaos.node);
    this.bindNodeVao(this.vaos.pick);
    this.bindEdgeVao(this.vaos.edge);
    if (this.thickReady) this.rebuildThickBuffers();
  }

  private bindNodeVao(vao: WebGLVertexArrayObject | null): void {
    const gl = this.gl;
    if (!gl || !vao || !this.buffers.quad || !this.buffers.quadIndex || !this.buffers.from || !this.buffers.to || !this.buffers.meta) return;
    gl.bindVertexArray(vao);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.from);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.to);
    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(6, 1);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.meta);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, META_STRIDE * 4, 0);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, META_STRIDE * 4, 4);
    gl.vertexAttribDivisor(3, 1);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, META_STRIDE * 4, 5 * 4);
    gl.vertexAttribDivisor(4, 1);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 1, gl.FLOAT, false, META_STRIDE * 4, 6 * 4);
    gl.vertexAttribDivisor(5, 1);

    // `drawElementsInstanced` needs an ELEMENT_ARRAY_BUFFER bound in this VAO.
    // The index buffer is uploaded on the default VAO, so binding it there
    // did nothing here and every node draw was rejected with
    // GL_INVALID_OPERATION while edges still rendered.
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers.quadIndex);

    gl.bindVertexArray(null);
  }

  private bindEdgeVao(vao: WebGLVertexArrayObject | null): void {
    const gl = this.gl;
    if (!gl || !vao || !this.buffers.from || !this.buffers.to || !this.buffers.meta) return;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.from);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.to);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    // Edge indices are node indices, so the packed meta alpha of each endpoint
    // is available to the edge shader with no extra index or position buffer.
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.meta);
    gl.enableVertexAttribArray(2);
    // Meta floats: [0] radius, [1..4] RGBA, [5] pickId ⇒ alpha starts at byte 16.
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, META_STRIDE * 4, 4 * 4);
    gl.bindVertexArray(null);
  }

  private refillMetaColors(): void {
    const gl = this.gl;
    const pack = this.pack;
    if (!pack) return;
    // Meta slots are addressed in packed instance order, the same order the
    // block draws submit, so a slot has to describe `invPerm[slot]`, not `slot`.
    const invPerm = this.blockLayout?.invPerm;
    const boxed = this.selection.boxed.length > 0 ? new Set(this.selection.boxed) : null;
    for (let i = 0; i < pack.nodeCount; i++) {
      const original = invPerm ? (invPerm[i] ?? i) : i;
      const node = this.nodes[original];
      if (!node) continue;
      const [r, g, b, a] = resolveNodeColor(node, original, this.palette, this.selection);
      let flags: NodeHighlight = NODE_STATE.none;
      if (this.selection.anchor === original || boxed?.has(original)) {
        flags = NODE_STATE.anchor;
      } else if (this.selection.selected === original) {
        flags = NODE_STATE.selected;
      } else if (this.selection.hovered === original) {
        flags = NODE_STATE.hover;
      }
      const offset = i * META_STRIDE;
      pack.meta[offset] = nodeRadius(node.degree, this.nodeScale);
      pack.meta[offset + 1] = r;
      pack.meta[offset + 2] = g;
      pack.meta[offset + 3] = b;
      pack.meta[offset + 4] = packNodeAlpha(flags, !node.resolved, a);
    }
    if (gl && this.buffers.meta) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.meta);
      gl.bufferData(gl.ARRAY_BUFFER, pack.meta, gl.STATIC_DRAW);
    }
    if (this.thickReady && this.needsThickPass()) this.updateThickInstances();
  }

  private uploadCommonUniforms(program: CompiledProgram): void {
    const gl = this.gl;
    if (!gl) return;
    const cam = program.uniforms[UNIFORM.camera];
    if (cam) gl.uniform3f(cam, this.camera.x, this.camera.y, this.camera.k);
    const view = program.uniforms[UNIFORM.viewport];
    if (view) gl.uniform2f(view, this.view.w, this.view.h);
    const tLoc = program.uniforms[UNIFORM.t];
    if (tLoc) gl.uniform1f(tLoc, this.motionT);
    const introLoc = program.uniforms[UNIFORM.intro];
    if (introLoc) gl.uniform1f(introLoc, this.introAlpha);
    const dprLoc = program.uniforms[UNIFORM.dpr];
    if (dprLoc) gl.uniform1f(dprLoc, this.view.dpr);
    const unresolvedLoc = program.uniforms[UNIFORM.unresolvedTint];
    if (unresolvedLoc) {
      const c = hexToRgba(this.palette.broken);
      gl.uniform4f(unresolvedLoc, c[0], c[1], c[2], c[3]);
    }
    const prof = this.profile;
    for (const [key, value] of [
      [UNIFORM.halo, prof.halo],
      [UNIFORM.ripple, prof.ripple],
      [UNIFORM.flow, prof.flow],
      [UNIFORM.gradient, prof.gradient],
      [UNIFORM.pulse, prof.pulse],
      [UNIFORM.dpr, prof.dprCap],
    ] as const) {
      const loc = program.uniforms[key];
      if (loc) gl.uniform1f(loc, value);
    }
  }

  private attachContextListeners(): void {
    this.canvas.addEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
  }

  private detachContextListeners(): void {
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);
  }

  private handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.reportContextLost();
  };

  private handleContextRestored = (): void => {
    this.restore();
  };
  private releaseGraphBuffers(): void {
    const gl = this.gl;
    if (!gl) return;
    this.deleteBuffer("from");
    this.deleteBuffer("to");
    this.deleteBuffer("meta");
    this.deleteBuffer("normalEdge");
    this.deleteBuffer("brokenEdge");
    this.deleteBuffer("includeEdge");
    this.deleteBuffer("normalEdgeEnd");
    this.deleteBuffer("brokenEdgeEnd");
    this.deleteBuffer("includeEdgeEnd");
    this.deleteBuffer("thickGeometry");
    this.deleteBuffer("normalThickEdge");
    this.deleteBuffer("brokenThickEdge");
    this.deleteBuffer("includeThickEdge");
    if (this.vaos.thickEdge) {
      gl.deleteVertexArray(this.vaos.thickEdge);
      this.vaos.thickEdge = null;
    }
    this.thickReady = false;
  }

  private releaseAllResources(): void {
    const gl = this.gl;
    if (!gl) return;

    for (const key of ["node", "edge", "pick"] as const) {
      const program = this.programs[key];
      if (program) {
        gl.deleteProgram(program.program);
        this.programs[key] = null;
      }
    }
    if (this.thickProgram) {
      gl.deleteProgram(this.thickProgram.program);
      this.thickProgram = null;
    }
    this.thickReady = false;
    this.thickFailed = false;
    for (const key of Object.keys(this.buffers) as Array<keyof RendererBuffers>) {
      this.deleteBuffer(key);
    }
    for (const key of Object.keys(this.vaos) as Array<keyof RendererVaos>) {
      const vao = this.vaos[key];
      if (vao) {
        gl.deleteVertexArray(vao);
        this.vaos[key] = null;
      }
    }
    this.destroyPickTarget();
  }

  private deleteBuffer(key: keyof RendererBuffers): void {
    const gl = this.gl;
    const buffer = this.buffers[key];
    if (gl && buffer) {
      gl.deleteBuffer(buffer);
      this.buffers[key] = null;
    }
  }

  private destroyPickTarget(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.pickTexture) {
      gl.deleteTexture(this.pickTexture);
      this.pickTexture = null;
    }
    if (this.pickFbo) {
      gl.deleteFramebuffer(this.pickFbo);
      this.pickFbo = null;
    }
  }
}

/** Collect width/arrow metadata in exactly the packed edge bucket order. */
function collectEdgeStyles(
  graph: GpuGraph,
  bucket: "normal" | "broken" | "include",
  blockLayout: BlockLayout | null,
): EdgeStyle[] {
  const inBucket = (edge: GpuEdge): boolean =>
    bucket === "include" ? edge.include === true : bucket === "broken" ? edge.broken === true && !edge.include : !edge.broken && !edge.include;
  const nodeCount = graph.nodes.length;
  const perm = blockLayout?.perm;
  const remap = (index: number): number => {
    if (index < 0 || index >= nodeCount) return -1;
    return perm ? (perm[index] ?? -1) : index;
  };
  const styleFor = (edge: GpuEdge): EdgeStyle | null => {
    const s = remap(edge.source);
    const t = remap(edge.target);
    if (s < 0 || t < 0) return null;
    const count = edge.count && edge.count > 0 ? edge.count : 1;
    return {
      widthScale: edgeVisualWidth({
        thickness: 1,
        count,
        kind: edge.edgeKind,
        hot: false,
      }),
      arrowDir: edge.arrowDir ?? 1,
      targetDegree: graph.nodes[edge.target]?.degree ?? 0,
      sourceDegree: graph.nodes[edge.source]?.degree ?? 0,
      hot: false,
    };
  };
  const out: EdgeStyle[] = [];
  const order = blockLayout?.edgeOrder?.[bucket];
  if (order) {
    for (let i = 0; i < order.length; i++) {
      const edge = graph.edges[order[i] ?? -1];
      if (!edge || !inBucket(edge)) continue;
      const style = styleFor(edge);
      if (style) out.push(style);
    }
    return out;
  }
  for (const edge of graph.edges) {
    if (!inBucket(edge)) continue;
    const style = styleFor(edge);
    if (style) out.push(style);
  }
  return out;
}

function probeRenderer(gl: WebGL2RenderingContext): string {
  try {
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (ext) {
      const masked = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (typeof masked === "string" && masked) return masked;
    }
    const renderer = gl.getParameter(gl.RENDERER);
    return typeof renderer === "string" && renderer ? renderer : "unknown";
  } catch {
    return "unknown";
  }
}

function readIntParameter(gl: WebGL2RenderingContext, name: number): number {
  try {
    const value = gl.getParameter(name);
    return typeof value === "number" ? value : 0;
  } catch {
    return 0;
  }
}
