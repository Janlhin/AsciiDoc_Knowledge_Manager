// @vitest-environment jsdom
/**
 * Visual rendering layer: shader switches, capability tier degradation,
 * reduced-motion gating, HiDPI scaling and three-state edge semantics.
 */
import { describe, expect, it, vi } from "vitest";
import { GpuGraphRenderer, resolveVisualProfile, type VisualTier } from "../src/features/graph/gpu/renderer.ts";
import {
  EDGE_FRAGMENT_SRC,
  EDGE_VERTEX_SRC,
  NODE_FRAGMENT_SRC,
  NODE_VERTEX_SRC,
  NODE_STATE,
  decodeNodeAlpha,
  packNodeAlpha,
} from "../src/features/graph/gpu/shaders.ts";
import { META_STRIDE } from "../src/features/graph/gpu/geometry.ts";
import { LAYOUT_DEFAULTS, type GpuGraph, type LayoutState } from "../src/features/graph/gpu/types.ts";

const GL = {
  VERTEX_SHADER: 0x8b71,
  FRAGMENT_SHADER: 0x8b30,
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  STATIC_DRAW: 0x88e4,
  DYNAMIC_DRAW: 0x88e8,
  TRIANGLES: 4,
  LINES: 1,
  UNSIGNED_SHORT: 0x1403,
  UNSIGNED_INT: 0x1405,
  FLOAT: 0x1406,
  BLEND: 0x0be2,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  COLOR_BUFFER_BIT: 0x4000,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  UNSIGNED_BYTE: 0x1401,
  TEXTURE_2D: 0x0de1,
  NEAREST: 0x2600,
  FRAMEBUFFER: 0x8d40,
  COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  MAX_TEXTURE_SIZE: 0xd33,
  RENDERER: 0x1f02,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
} as const;

/** Records uniform writes by name and shader sources so tests assert real GL use. */
class RecordingGL {
  constructor() {
    Object.assign(this, GL);
  }

  readonly shaders: string[] = [];
  readonly draws: Array<{ mode: number; count: number; offset: number }> = [];
  readonly uniforms: Array<{ name: string; values: number[] }> = [];
  readonly attribs: Array<{ location: number; offset: number; stride: number }> = [];
  readonly metaUploads: Float32Array[] = [];
  private nextId = 1;
  private locations = new Map<number, string>();

  getExtension(): null {
    return null;
  }
  getParameter(name: number): unknown {
    if (name === GL.MAX_TEXTURE_SIZE) return 4096;
    if (name === GL.RENDERER) return "RecordingGPU";
    return null;
  }
  createShader(): number {
    return this.nextId++;
  }
  shaderSource(_shader: number, src: string): void {
    this.shaders.push(src);
  }
  compileShader(): void {}
  getShaderParameter(): boolean {
    return true;
  }
  getShaderInfoLog(): string {
    return "";
  }
  deleteShader(): void {}
  createProgram(): number {
    return this.nextId++;
  }
  attachShader(): void {}
  linkProgram(): void {}
  getProgramParameter(): boolean {
    return true;
  }
  getProgramInfoLog(): string {
    return "";
  }
  deleteProgram(): void {}
  getUniformLocation(program: number, name: string): { name: string } {
    this.locations.set(program, name);
    return { name };
  }
  createBuffer(): number {
    return this.nextId++;
  }
  bindBuffer(): void {}
  bufferData(_target: number, data: unknown): void {
    if (data instanceof Float32Array && data.length % META_STRIDE === 0 && data.length > 0) {
      this.metaUploads.push(data);
    }
  }
  bufferSubData(): void {}
  deleteBuffer(): void {}
  createVertexArray(): number {
    return this.nextId++;
  }
  bindVertexArray(): void {}
  deleteVertexArray(): void {}
  enableVertexAttribArray(): void {}
  vertexAttribPointer(location: number, _size: number, _type: number, _norm: boolean, stride: number, offset: number): void {
    this.attribs.push({ location, offset, stride });
  }
  vertexAttribDivisor(): void {}
  createTexture(): number {
    return this.nextId++;
  }
  bindTexture(): void {}
  texImage2D(): void {}
  texParameteri(): void {}
  deleteTexture(): void {}
  createFramebuffer(): number {
    return this.nextId++;
  }
  bindFramebuffer(): void {}
  framebufferTexture2D(): void {}
  checkFramebufferStatus(): number {
    return GL.FRAMEBUFFER_COMPLETE;
  }
  deleteFramebuffer(): void {}
  viewport(): void {}
  enable(): void {}
  blendFunc(): void {}
  clearColor(): void {}
  clear(): void {}
  useProgram(): void {}
  uniform1f(location: { name: string } | null, x: number): void {
    if (location) this.uniforms.push({ name: location.name, values: [x] });
  }
  uniform2f(location: { name: string } | null, x: number, y: number): void {
    if (location) this.uniforms.push({ name: location.name, values: [x, y] });
  }
  uniform3f(location: { name: string } | null, x: number, y: number, z: number): void {
    if (location) this.uniforms.push({ name: location.name, values: [x, y, z] });
  }
  uniform4f(location: { name: string } | null, r: number, g: number, b: number, a: number): void {
    if (location) this.uniforms.push({ name: location.name, values: [r, g, b, a] });
  }
  drawElementsInstanced(): void {}
  drawElementsInstancedBaseInstance(): void {}
  drawElements(mode: number, count: number, _type: number, offset: number): void {
    this.draws.push({ mode, count, offset });
  }
  readPixels(): void {}

  last(name: string): number[] | undefined {
    for (let i = this.uniforms.length - 1; i >= 0; i--) {
      if (this.uniforms[i]?.name === name) return this.uniforms[i]?.values;
    }
    return undefined;
  }

  all(name: string): number[][] {
    return this.uniforms.filter((u) => u.name === name).map((u) => u.values);
  }
}

function makeCanvas(gl: RecordingGL): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "getContext").mockReturnValue(gl as unknown as WebGL2RenderingContext);
  return canvas;
}

const graph: GpuGraph = {
  nodes: [
    { id: "a", label: "A", resolved: true, degree: 2 },
    { id: "b", label: "B", resolved: true, degree: 1 },
    { id: "c", label: "C", resolved: false, degree: 0 },
  ],
  edges: [
    { source: 0, target: 1, broken: false },
    { source: 0, target: 2, broken: true },
  ],
};

function makeLayout(): LayoutState {
  return {
    count: 3,
    x: new Float32Array([0, 20, -20]),
    y: new Float32Array([0, 10, -10]),
    vx: new Float32Array(3),
    vy: new Float32Array(3),
    options: LAYOUT_DEFAULTS,
    alpha: () => 0,
    settled: () => true,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => ({ minX: -20, minY: -10, maxX: 20, maxY: 10 }),
    fingerprint: () => "",
  };
}

function setup(tier: VisualTier = "S") {
  const gl = new RecordingGL();
  const renderer = new GpuGraphRenderer(makeCanvas(gl));
  renderer.setGraph(graph);
  renderer.setLayout(makeLayout());
  renderer.resize(300, 200, 2);
  renderer.setVisualTier(tier);
  return { gl, renderer };
}

function lastMeta(gl: RecordingGL): Float32Array {
  const meta = gl.metaUploads[gl.metaUploads.length - 1];
  if (!meta) throw new Error("meta buffer was never uploaded");
  return meta;
}

describe("visual profile tiers", () => {
  it("grades halo, ripple, flow, gradient and pulse monotonically across S/A/B/C", () => {
    const s = resolveVisualProfile("S", false);
    const a = resolveVisualProfile("A", false);
    const b = resolveVisualProfile("B", false);
    const c = resolveVisualProfile("C", false);
    expect(s.halo).toBeGreaterThan(a.halo);
    expect(a.halo).toBeGreaterThan(b.halo);
    expect(s.flow).toBeGreaterThan(a.flow);
    expect(a.flow).toBeGreaterThan(b.flow);
    expect(s.pulse).toBeGreaterThanOrEqual(a.pulse);
    expect(a.pulse).toBeGreaterThan(b.pulse);
    expect(c.halo).toBe(0);
    expect(c.ripple).toBe(0);
    expect(c.flow).toBe(0);
    expect(c.pulse).toBe(0);
    expect(c.animated).toBe(false);
  });

  it("keeps static styles on reduced motion but removes every animated strength", () => {
    const reduced = resolveVisualProfile("S", true);
    expect(reduced.halo).toBeGreaterThan(0);
    expect(reduced.gradient).toBeGreaterThan(0);
    expect(reduced.ripple).toBe(0);
    expect(reduced.flow).toBe(0);
    expect(reduced.pulse).toBe(0);
    expect(reduced.animated).toBe(false);
  });

  it("turns off all decorative lighting through the explicit off path", () => {
    const off = resolveVisualProfile("S", false, false);
    expect(off).toMatchObject({ halo: 0, ripple: 0, flow: 0, gradient: 0, pulse: 0, dprCap: 1, animated: false });
  });
});

describe("packed node state", () => {
  it("round-trips highlight, unresolved flag and palette opacity", () => {
    for (const flags of [NODE_STATE.none, NODE_STATE.hover, NODE_STATE.selected, NODE_STATE.anchor]) {
      for (const unresolved of [false, true]) {
        for (const opacity of [0, 0.5, 1]) {
          const decoded = decodeNodeAlpha(packNodeAlpha(flags, unresolved, opacity));
          expect(decoded.flags).toBe(flags);
          expect(decoded.unresolved).toBe(unresolved);
          expect(decoded.opacity).toBeCloseTo(opacity, 5);
        }
      }
    }
  });
});

describe("shader sources", () => {
  it("compile node glow, ripple and anti-aliasing paths", () => {
    expect(NODE_VERTEX_SRC).toContain("uniform float uHalo");
    expect(NODE_VERTEX_SRC).toContain("uniform float uDpr");
    expect(NODE_FRAGMENT_SRC).toContain("smoothstep");
    expect(NODE_FRAGMENT_SRC).toContain("uRipple");
  });

  it("compile edge gradient, flowing light, dashed and dotted state paths", () => {
    expect(EDGE_VERTEX_SRC).toContain("flat out float v_targetState");
    expect(EDGE_FRAGMENT_SRC).toContain("dFdx");
    expect(EDGE_FRAGMENT_SRC).toContain("uFlow");
    expect(EDGE_FRAGMENT_SRC).toContain("uGradient");
    expect(EDGE_FRAGMENT_SRC).toContain("uEdgeKind");
    expect(EDGE_FRAGMENT_SRC).toContain("uPulse");
    expect(EDGE_FRAGMENT_SRC).toContain("mod(s, 10.0)");
    expect(EDGE_FRAGMENT_SRC).toContain("mod(s, 6.0)");
  });
});

describe("renderer visual wiring", () => {
  it("passes tier strengths to the shaders and caps HiDPI backing store", () => {
    const { gl, renderer } = setup("S");
    expect(renderer.visualAnimated).toBe(true);
    renderer.render();
    expect(gl.last("uHalo")?.[0]).toBeCloseTo(0.9, 5);
    expect(gl.last("uRipple")?.[0]).toBeCloseTo(1, 5);
    expect(gl.last("uFlow")?.[0]).toBeCloseTo(1, 5);
    expect(gl.last("uPulse")?.[0]).toBeCloseTo(1, 5);
    expect(gl.last("uDpr")?.[0]).toBe(2);
    expect(gl.all("uEdgeKind")).toEqual([[0], [1]]);
    expect(gl.last("uUnresolvedColor")?.length).toBe(4);
    renderer.destroy();
  });

  it("degrades to C with bloom, flow and pulse disabled and dpr capped to 1", () => {
    const { gl, renderer } = setup("S");
    renderer.setVisualTier("C");
    expect(renderer.visualAnimated).toBe(false);
    renderer.render();
    expect(gl.last("uHalo")?.[0]).toBe(0);
    expect(gl.last("uRipple")?.[0]).toBe(0);
    expect(gl.last("uFlow")?.[0]).toBe(0);
    expect(gl.last("uPulse")?.[0]).toBe(0);
    expect(gl.last("uGradient")?.[0]).toBeCloseTo(0.3, 5);
    expect(gl.last("uDpr")?.[0]).toBe(1);
    renderer.destroy();
  });

  it("suppresses animated uniforms under reduced motion without hiding static styles", () => {
    const { gl, renderer } = setup("S");
    renderer.setReducedMotion(true);
    expect(renderer.visualAnimated).toBe(false);
    renderer.render();
    expect(gl.last("uRipple")?.[0]).toBe(0);
    expect(gl.last("uFlow")?.[0]).toBe(0);
    expect(gl.last("uPulse")?.[0]).toBe(0);
    expect(gl.last("uHalo")?.[0]).toBeGreaterThan(0);
    expect(gl.last("uGradient")?.[0]).toBeGreaterThan(0);
    renderer.destroy();
  });

  it("supports an explicit off switch for every decorative effect", () => {
    const { gl, renderer } = setup("S");
    renderer.setVisualEffects(false);
    renderer.render();
    for (const name of ["uHalo", "uRipple", "uFlow", "uPulse", "uGradient"]) {
      expect(gl.last(name)?.[0]).toBe(0);
    }
    expect(gl.last("uDpr")?.[0]).toBe(1);
    renderer.destroy();
  });

  it("encodes selection and unresolved state in meta alpha and binds it to edges", () => {
    const { gl, renderer } = setup("S");
    renderer.setSelection({ hovered: 1, selected: 2, anchor: null, boxed: [] });
    const meta = lastMeta(gl);
    expect(decodeNodeAlpha(meta[4]).flags).toBe(NODE_STATE.none);
    expect(decodeNodeAlpha(meta[4]).unresolved).toBe(false);
    expect(decodeNodeAlpha(meta[META_STRIDE + 4]).flags).toBe(NODE_STATE.hover);
    expect(decodeNodeAlpha(meta[2 * META_STRIDE + 4]).flags).toBe(NODE_STATE.selected);
    expect(decodeNodeAlpha(meta[2 * META_STRIDE + 4]).unresolved).toBe(true);
    expect(gl.attribs).toContainEqual({ location: 2, offset: 16, stride: META_STRIDE * 4 });
    renderer.destroy();
  });

  it("keeps three edge draw passes and submits only visible blocks", () => {
    const { gl, renderer } = setup("A");
    gl.draws.length = 0;
    renderer.setVisibleBlocks([{ base: 0, count: 2, minX: 0, minY: 0, maxX: 20, maxY: 20 }]);
    renderer.setVisibleEdgeBlocks({
      normal: [{ base: 0, count: 1, minX: 0, minY: 0, maxX: 20, maxY: 20 }],
      broken: [],
    });
    const stats = renderer.render();
    expect(stats.drawCalls).toBe(2); // one visible normal edge block + one node block
    expect(gl.draws.length).toBe(1); // only the normal-edge gl.LINES range
    expect(gl.all("uEdgeKind")).toEqual([[0]]);
    renderer.destroy();
  });
});
