// @vitest-environment jsdom
/**
 * T-063 — renderer-side tests.
 *
 * Pure geometry / palette cases run with no GL at all; the renderer cases use
 * a typed FakeWebGL2 stub that records every GL call, so we can assert the
 * destroy() resource list and idempotence without a real GPU.
 */
import { describe, expect, it, vi } from "vitest";
import {
  decodePickColor,
  encodePickColor,
  META_STRIDE,
  nodeRadius,
  packNodeInstances,
  boundsOf,
  resolveNodeColor,
} from "../src/features/graph/gpu/geometry.ts";
import { createPickIndex } from "../src/features/graph/gpu/picking.ts";
import { FALLBACK_PALETTE, readPalette } from "../src/features/graph/gpu/palette.ts";
import { buildBlockLayout } from "../src/features/graph/gpu/culling.ts";
import { GpuGraphRenderer } from "../src/features/graph/gpu/renderer.ts";
import {
  LAYOUT_DEFAULTS,
  type GpuEdge,
  type GpuGraph,
  type GpuNode,
  type LayoutState,
} from "../src/features/graph/gpu/types.ts";

// --------------------------------------------------------------------- pure

describe("pick color codec", () => {
  it("round-trips boundary ids 0, 1, 65535 and 2^24 - 1", () => {
    for (const id of [0, 1, 65535, 16777215]) {
      const { r, g, b } = encodePickColor(id);
      expect(decodePickColor(r, g, b)).toBe(id);
    }
  });

  it("splits bytes little-endian: r = low byte, b = high byte", () => {
    const { r, g, b } = encodePickColor(0x010203);
    expect(r).toBe(0x03);
    expect(g).toBe(0x02);
    expect(b).toBe(0x01);
  });
});

describe("nodeRadius", () => {
  it("is monotonic non-decreasing in degree and caps at 14", () => {
    const r0 = nodeRadius(0, 1);
    const r10 = nodeRadius(10, 1);
    const r100 = nodeRadius(100, 1);
    expect(r10).toBeGreaterThanOrEqual(r0);
    expect(r100).toBeGreaterThanOrEqual(r10);
    expect(r100).toBeLessThanOrEqual(14);
  });

  it("scales linearly with nodeSize", () => {
    expect(nodeRadius(5, 2)).toBeCloseTo(nodeRadius(5, 1) * 2, 10);
  });
});

describe("resolveNodeColor", () => {
  const selection = { selected: null, anchor: null, hovered: null };
  const node = (over: Partial<GpuNode>): GpuNode => ({
    id: "note.adoc",
    label: "note",
    degree: 1,
    resolved: true,
    ...over,
  });

  it("keeps unresolved notes as rings even while hovered, like GraphView", () => {
    const color = resolveNodeColor(
      node({ id: "unresolved:missing.adoc", resolved: false }),
      0,
      FALLBACK_PALETTE,
      { ...selection, hovered: 0 },
    );
    expect(color[3]).toBeCloseTo(0.5, 2);
    expect(color[0]).toBeCloseTo(0x8b / 255, 2);
  });

  it("applies tag / attachment aux colours that GPU used to ignore", () => {
    const tag = resolveNodeColor(node({ id: "tag:adoc" }), 0, FALLBACK_PALETTE, selection);
    const att = resolveNodeColor(node({ id: "attachment:img.png" }), 0, FALLBACK_PALETTE, selection);
    expect(tag).toEqual([0x3a / 255, 0xa6 / 255, 0x55 / 255, 1]);
    expect(att).toEqual([0xe0 / 255, 0xb3 / 255, 0x41 / 255, 1]);
  });
});

describe("packNodeInstances", () => {
  const graph: GpuGraph = {
    nodes: [
      { id: "a", label: "A", resolved: true, degree: 2 },
      { id: "b", label: "B", resolved: true, degree: 1 },
      { id: "c", label: "C", resolved: false, degree: 0 },
    ],
    edges: [
      { source: 0, target: 1, broken: false },
      { source: 0, target: 2, broken: true },
      { source: 99, target: 1, broken: false }, // out of range, dropped
    ],
  };

  it("lays out positions (2 floats) and meta (7 floats) per node", () => {
    const pack = packNodeInstances(graph);
    expect(pack.nodeCount).toBe(3);
    expect(pack.positions.length).toBe(3 * 2);
    expect(pack.meta.length).toBe(3 * 7);
  });

  it("splits normal and broken edges and drops invalid indices", () => {
    const pack = packNodeInstances(graph);
    expect(pack.normalEdges.length).toBe(2);
    expect(pack.brokenEdges.length).toBe(2);
  });

  it("stores a 1-based pick id and unresolved ring flag", () => {
    const pack = packNodeInstances(graph);
    expect(pack.meta[5]).toBe(1);
    expect(pack.meta[12]).toBe(2);
    expect(pack.meta[19]).toBe(3);
    expect(pack.meta[6]).toBe(0);
    expect(pack.meta[13]).toBe(0);
    expect(pack.meta[20]).toBe(1);
  });
});

describe("boundsOf", () => {
  it("returns the origin bounds for empty arrays", () => {
    expect(boundsOf(new Float32Array(0), new Float32Array(0))).toEqual({
      minX: 0,
      minY: 0,
      maxX: 0,
      maxY: 0,
    });
  });

  it("computes min/max over both arrays", () => {
    const b = boundsOf(new Float32Array([3, -2, 7]), new Float32Array([1, -5, 4]));
    expect(b).toEqual({ minX: -2, minY: -5, maxX: 7, maxY: 4 });
  });
});

describe("palette fallback", () => {
  it("returns the fallback set when no CSS variable is defined", () => {
    const palette = readPalette();
    expect(palette).toEqual(FALLBACK_PALETTE);
  });

  it("also falls back when handed a detached element", () => {
    const el = document.createElement("div");
    expect(readPalette(el)).toEqual(FALLBACK_PALETTE);
  });
});

// ------------------------------------------------------- fake GL renderer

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
  COMPILE_STATUS: 0x8b82,
  LINK_STATUS: 0x8b82,
} as const;

class FakeGL {
  constructor() {
    Object.assign(this, GL);
  }

  readonly deleteCounts = {
    program: 0,
    buffer: 0,
    vao: 0,
    texture: 0,
    fbo: 0,
    shader: 0,
  };
  readonly drawCalls: string[] = [];
  /** every `drawElements` with its element count and byte offset */
  readonly elementDraws: Array<{ count: number; offset: number }> = [];
  /** every instanced array draw `(vertexCount, instanceCount)` */
  readonly arrayInstancedDraws: Array<{ count: number; instances: number }> = [];
  /** every `bufferData` payload, in call order (used to read back the meta buffer) */
  readonly uploads: unknown[] = [];
  readonly buffersCreated: string[] = [];
  linkOk = true;
  compileOk = true;
  nextRead: Uint8Array | null = null;

  private nextId = 1;
  private shaders = new Map<number, Record<string, never>>();
  private programs = new Map<number, Record<string, never>>();
  private buffers = new Map<number, Record<string, never>>();
  private vaos = new Map<number, Record<string, never>>();
  private textures = new Map<number, Record<string, never>>();
  private fbos = new Map<number, Record<string, never>>();

  getExtension(name: string): Record<string, number> | null {
    if (name === "WEBGL_debug_renderer_info") {
      return { UNMASKED_RENDERER_WEBGL: 0x9245 };
    }
    return null;
  }

  getParameter(name: number): unknown {
    if (name === GL.RENDERER || name === 0x9245) return "FakeGPU";
    if (name === GL.MAX_TEXTURE_SIZE) return 4096;
    return null;
  }

  createShader(): number {
    const id = this.nextId++;
    this.shaders.set(id, {});
    return id;
  }
  shaderSource(shader: number): void {
    void shader;
  }
  compileShader(shader: number): void {
    void shader;
  }
  getShaderParameter(shader: number, pname: number): boolean {
    void shader;
    void pname;
    return this.compileOk;
  }
  getShaderInfoLog(): string {
    return "";
  }
  deleteShader(shader: number): void {
    if (this.shaders.delete(shader)) this.deleteCounts.shader++;
  }

  createProgram(): number {
    const id = this.nextId++;
    this.programs.set(id, {});
    return id;
  }
  attachShader(program: number, shader: number): void {
    void program;
    void shader;
  }
  linkProgram(program: number): void {
    void program;
  }
  getProgramParameter(program: number, pname: number): boolean {
    void program;
    void pname;
    return this.linkOk;
  }
  getProgramInfoLog(): string {
    return "";
  }
  deleteProgram(program: number): void {
    if (this.programs.delete(program)) this.deleteCounts.program++;
  }
  getUniformLocation(program: number, name: string): Record<string, string> {
    void program;
    return { name };
  }

  createBuffer(): number {
    const id = this.nextId++;
    this.buffers.set(id, {});
    this.buffersCreated.push(`buffer:${id}`);
    return id;
  }
  bindBuffer(target: number, buffer: number | null): void {
    void target;
    void buffer;
  }
  bufferData(target: number, data: unknown, usage: number): void {
    void target;
    void usage;
    this.uploads.push(data);
  }
  bufferSubData(target: number, offset: number, src: Float32Array, srcOffset: number, length: number): void {
    void target;
    void offset;
    void src;
    void srcOffset;
    void length;
  }
  deleteBuffer(buffer: number): void {
    if (this.buffers.delete(buffer)) this.deleteCounts.buffer++;
  }

  createVertexArray(): number {
    const id = this.nextId++;
    this.vaos.set(id, {});
    return id;
  }
  bindVertexArray(vao: number | null): void {
    void vao;
  }
  deleteVertexArray(vao: number): void {
    if (this.vaos.delete(vao)) this.deleteCounts.vao++;
  }
  enableVertexAttribArray(location: number): void {
    void location;
  }
  vertexAttribPointer(location: number, size: number, type: number, normalized: boolean, stride: number, offset: number): void {
    void location;
    void size;
    void type;
    void normalized;
    void stride;
    void offset;
  }
  vertexAttribDivisor(location: number, divisor: number): void {
    void location;
    void divisor;
  }

  createTexture(): number {
    const id = this.nextId++;
    this.textures.set(id, {});
    return id;
  }
  bindTexture(target: number, texture: number | null): void {
    void target;
    void texture;
  }
  texImage2D(target: number, level: number, internalFormat: number, w: number, h: number, border: number, format: number, type: number, data: unknown): void {
    void target;
    void level;
    void internalFormat;
    void w;
    void h;
    void border;
    void format;
    void type;
    void data;
  }
  texParameteri(target: number, pname: number, param: number): void {
    void target;
    void pname;
    void param;
  }
  deleteTexture(texture: number): void {
    if (this.textures.delete(texture)) this.deleteCounts.texture++;
  }

  createFramebuffer(): number {
    const id = this.nextId++;
    this.fbos.set(id, {});
    return id;
  }
  bindFramebuffer(target: number, fbo: number | null): void {
    void target;
    void fbo;
  }
  framebufferTexture2D(target: number, attachment: number, texTarget: number, texture: number, level: number): void {
    void target;
    void attachment;
    void texTarget;
    void texture;
    void level;
  }
  checkFramebufferStatus(target: number): number {
    void target;
    return GL.FRAMEBUFFER_COMPLETE;
  }
  deleteFramebuffer(fbo: number): void {
    if (this.fbos.delete(fbo)) this.deleteCounts.fbo++;
  }

  viewport(w: number, h: number, d: number, e: number): void {
    void w;
    void h;
    void d;
    void e;
  }
  enable(cap: number): void {
    void cap;
  }
  blendFunc(src: number, dst: number): void {
    void src;
    void dst;
  }
  clearColor(r: number, g: number, b: number, a: number): void {
    void r;
    void g;
    void b;
    void a;
  }
  clear(mask: number): void {
    void mask;
  }
  useProgram(program: number): void {
    void program;
  }
  uniform3f(location: Record<string, string> | null, x: number, y: number, z: number): void {
    void location;
    void x;
    void y;
    void z;
  }
  uniform2f(location: Record<string, string> | null, x: number, y: number): void {
    void location;
    void x;
    void y;
  }
  uniform4f(location: Record<string, string> | null, r: number, g: number, b: number, a: number): void {
    void location;
    void r;
    void g;
    void b;
    void a;
  }
  uniform1f(location: Record<string, string> | null, x: number): void {
    void location;
    void x;
  }
  drawElementsInstanced(mode: number, count: number, type: number, offset: number, instances: number): void {
    void count;
    void type;
    void offset;
    this.drawCalls.push(`instanced:${mode}:${instances}`);
  }
  drawElementsInstancedBaseInstance(
    mode: number,
    count: number,
    type: number,
    offset: number,
    instances: number,
    baseInstance: number,
  ): void {
    void count;
    void type;
    void offset;
    this.drawCalls.push(`instanced-base:${mode}:${instances}:${baseInstance}`);
  }
  drawElements(mode: number, count: number, type: number, offset: number): void {
    void type;
    this.drawCalls.push(`elements:${mode}`);
    this.elementDraws.push({ count, offset });
  }
  drawArraysInstanced(mode: number, first: number, count: number, instances: number): void {
    void first;
    this.drawCalls.push(`arrays-instanced:${mode}:${count}:${instances}`);
    this.arrayInstancedDraws.push({ count, instances });
  }
  readPixels(x: number, y: number, w: number, h: number, format: number, type: number, pixels: Uint8Array): void {
    void x;
    void y;
    void w;
    void h;
    void format;
    void type;
    if (this.nextRead) pixels.set(this.nextRead);
  }
}

function makeCanvasWith(fake: FakeGL): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "getContext").mockReturnValue(
    fake as unknown as WebGL2RenderingContext,
  );
  return canvas;
}

function makeLayout(count: number): LayoutState {
  return {
    count,
    x: new Float32Array(count).map((_, i) => i),
    y: new Float32Array(count).map((_, i) => -i),
    vx: new Float32Array(count),
    vy: new Float32Array(count),
    options: LAYOUT_DEFAULTS,
    alpha: () => 0.5,
    settled: () => false,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => ({ minX: 0, minY: 0, maxX: 1, maxY: 1 }),
    fingerprint: () => "test",
  };
}

const fixtureNodes: GpuNode[] = [
  { id: "a", label: "A", resolved: true, degree: 3 },
  { id: "b", label: "B", resolved: true, degree: 1 },
  { id: "c", label: "C", resolved: false, degree: 0 },
];
const fixtureEdges: GpuEdge[] = [
  { source: 0, target: 1, broken: false },
  { source: 0, target: 2, broken: true },
];
const fixtureGraph: GpuGraph = { nodes: fixtureNodes, edges: fixtureEdges };

describe("GpuGraphRenderer (fake WebGL2)", () => {
  it("probes capability and reports the GPU name", () => {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    expect(renderer.available).toBe(true);
    expect(renderer.capability.webgl2).toBe(true);
    expect(renderer.capability.renderer).toBe("FakeGPU");
    expect(renderer.capability.maxTexture).toBe(4096);
    renderer.destroy();
  });

  it("resize() refreshes the logical viewport without rewriting an unchanged backing store", () => {
    const fake = new FakeGL();
    const canvas = makeCanvasWith(fake);
    let width = canvas.width;
    let height = canvas.height;
    let writes = 0;
    Object.defineProperty(canvas, "width", {
      configurable: true,
      get: () => width,
      set: (value: number) => {
        width = value;
        writes += 1;
      },
    });
    Object.defineProperty(canvas, "height", {
      configurable: true,
      get: () => height,
      set: (value: number) => {
        height = value;
        writes += 1;
      },
    });
    const renderer = new GpuGraphRenderer(canvas);

    // A jsdom canvas already starts at 300x150: a DPR-1 measurement must
    // update the logical viewport but leave the backing store alone.
    renderer.resize(300, 150, 1);
    expect(writes).toBe(0);
    renderer.resize(300, 150, 1);
    expect(writes).toBe(0);

    renderer.resize(300, 200, 1);
    expect(writes).toBe(2);
    expect(width).toBe(300);
    expect(height).toBe(200);
    renderer.destroy();
  });

  it("renders normal edges, broken edges and nodes (3 draw calls)", () => {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    renderer.setGraph(fixtureGraph);
    renderer.setLayout(makeLayout(3));
    renderer.resize(300, 200, 1);

    const stats = renderer.render();
    expect(stats.nodes).toBe(3);
    expect(stats.edges).toBe(2);
    expect(stats.drawCalls).toBe(3);
    expect(fake.drawCalls).toContain("elements:1");
    expect(fake.drawCalls.some((c) => c.startsWith("instanced:"))).toBe(true);
    renderer.destroy();
  });

  it("submits one base-instance draw per visible culling block", () => {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    renderer.setGraph(fixtureGraph);
    renderer.setLayout(makeLayout(3));
    renderer.resize(300, 200, 1);
    renderer.setVisibleBlocks([
      { base: 0, count: 1, minX: 0, minY: 0, maxX: 1, maxY: 1 },
      { base: 1, count: 2, minX: 0, minY: 0, maxX: 1, maxY: 1 },
    ]);

    renderer.render();
    expect(fake.drawCalls.filter((c) => c.startsWith("instanced-base:"))).toEqual([
      "instanced-base:4:1:0",
      "instanced-base:4:2:1",
    ]);
    renderer.destroy();
  });

  it("pick decodes the GPU colour id; a black backdrop returns -1", () => {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    renderer.setGraph(fixtureGraph);
    renderer.setLayout(makeLayout(3));
    renderer.resize(300, 200, 1);

    // backdrop: black → miss
    expect(renderer.pick(10, 10)).toBe(-1);

    // id 1 encoded → node index 0
    fake.nextRead = new Uint8Array([1, 0, 0, 255]);
    expect(renderer.pick(10, 10)).toBe(0);
    renderer.destroy();
  });

  it("destroy() deletes every program / buffer / VAO / texture / FBO and is idempotent", () => {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    renderer.setGraph(fixtureGraph);
    renderer.resize(300, 200, 1);
    renderer.pick(5, 5); // lazily creates the pick texture + FBO

    renderer.destroy();
    expect(fake.deleteCounts.program).toBe(3);
    // quad, quad index, from, to, meta, 2 edge ibos, 2 edge-end buffers
    expect(fake.deleteCounts.buffer).toBe(9);
    expect(fake.deleteCounts.vao).toBe(3);
    expect(fake.deleteCounts.texture).toBe(1);
    expect(fake.deleteCounts.fbo).toBe(1);

    const before = { ...fake.deleteCounts };
    renderer.destroy(); // second call must not throw or delete twice
    expect(fake.deleteCounts).toEqual(before);
  });

  it("keeps rendering without throwing after context loss, and pick returns -1", () => {
    const fake = new FakeGL();
    const onLost = vi.fn();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake), { onContextLost: onLost });
    renderer.setGraph(fixtureGraph);
    renderer.setLayout(makeLayout(3));
    renderer.resize(300, 200, 1);

    renderer.reportContextLost();
    expect(onLost).toHaveBeenCalledTimes(1);

    const stats = renderer.render();
    expect(stats.drawCalls).toBe(0);
    expect(renderer.pick(5, 5)).toBe(-1);
    renderer.destroy();
  });

  it("marks unavailable when WebGL2 context is null", () => {
    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockReturnValue(null);
    const renderer = new GpuGraphRenderer(canvas);
    expect(renderer.available).toBe(false);
    expect(renderer.capability.reason).toBe("no-webgl2");
    expect(renderer.render().drawCalls).toBe(0);
    expect(renderer.pick(1, 1)).toBe(-1);
    renderer.destroy();
    renderer.destroy(); // idempotent with no GL
  });

  it("marks program-link failure as unavailable and still destroys cleanly", () => {
    const fake = new FakeGL();
    fake.linkOk = false;
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    expect(renderer.available).toBe(false);
    expect(renderer.capability.reason).toBe("program-link");
    renderer.destroy();
  });
});

// ------------------------------------------------------- edge culling draws

describe("GpuGraphRenderer edge culling (fake WebGL2)", () => {
  /** 0 - 1 (normal), 1 - 2 (broken), 2 drives the second normal block. */
  const cullGraph: GpuGraph = {
    nodes: [
      { id: "a", label: "A", resolved: true, degree: 2 },
      { id: "b", label: "B", resolved: true, degree: 3 },
      { id: "c", label: "C", resolved: true, degree: 2 },
      { id: "d", label: "D", resolved: true, degree: 1 },
    ],
    edges: [
      { source: 0, target: 1, broken: false },
      { source: 2, target: 3, broken: false },
      { source: 1, target: 2, broken: true },
    ],
  };

  function setup() {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    // A real block layout so the uploaded index buffers use block order.
    const layout = buildBlockLayout(
      new Float32Array([0, 10, 2000, 2010]),
      new Float32Array(4),
      cullGraph,
      1,
    );
    renderer.setBlockLayout(layout);
    renderer.setGraph(cullGraph);
    renderer.setLayout(makeLayout(4));
    renderer.resize(300, 200, 1);
    return { fake, renderer, layout };
  }

  it("submits one contiguous LINES range per visible edge block", () => {
    const { fake, renderer } = setup();
    renderer.setVisibleEdgeBlocks({
      normal: [
        { base: 0, count: 1, minX: 0, minY: 0, maxX: 10, maxY: 0 },
        { base: 1, count: 1, minX: 1990, minY: -5, maxX: 2020, maxY: 5 },
      ],
      broken: [{ base: 0, count: 1, minX: 0, minY: 0, maxX: 2010, maxY: 0 }],
    });
    const stats = renderer.render();

    expect(fake.elementDraws).toEqual([
      { count: 2, offset: 0 },
      { count: 2, offset: 8 },
      { count: 2, offset: 0 },
    ]);
    expect(stats.edgesDrawn).toBe(3);
    // 3 edge ranges + 1 full-graph node pass
    expect(stats.drawCalls).toBe(4);
    renderer.destroy();
  });

  it("skips the offscreen block instead of drawing it", () => {
    const { fake, renderer } = setup();
    renderer.setVisibleEdgeBlocks({
      normal: [{ base: 0, count: 1, minX: 0, minY: 0, maxX: 10, maxY: 0 }],
      broken: [],
    });
    const stats = renderer.render();

    expect(fake.elementDraws).toEqual([{ count: 2, offset: 0 }]);
    expect(stats.edgesDrawn).toBe(1);
    expect(stats.edges).toBe(3);
    renderer.destroy();
  });

  it("draws the whole buffers when no culling data is attached", () => {
    const { fake, renderer } = setup();
    const stats = renderer.render();
    expect(fake.elementDraws).toEqual([
      { count: 4, offset: 0 },
      { count: 2, offset: 0 },
    ]);
    expect(stats.edgesDrawn).toBe(3);
    renderer.destroy();
  });

  it("all-blocks-visible covers every edge exactly once, in order", () => {
    const { fake, renderer, layout } = setup();
    renderer.setVisibleEdgeBlocks(layout.edgeBlocks);
    renderer.render();

    const total = fake.elementDraws.reduce((sum, d) => sum + d.count, 0);
    expect(total).toBe(cullGraph.edges.length * 2);
    const offsets = fake.elementDraws.map((d) => d.offset);
    expect(offsets).toEqual([0, 8, 0]);
    renderer.destroy();
  });

  it("#387 draws include assembly edges in their own dotted pass", () => {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    const graph: GpuGraph = {
      nodes: [
        { id: "a.adoc", label: "a", resolved: true, degree: 1 },
        { id: "b.adoc", label: "b", resolved: true, degree: 1 },
        { id: "c.adoc", label: "c", resolved: true, degree: 1 },
      ],
      edges: [
        { source: 0, target: 1, broken: false, include: true },
        { source: 1, target: 2, broken: false },
      ],
    };
    const layout = buildBlockLayout(
      new Float32Array([0, 10, 20]),
      new Float32Array(3),
      graph,
      1,
    );
    renderer.setBlockLayout(layout);
    renderer.setGraph(graph);
    renderer.setLayout(makeLayout(3));
    renderer.resize(300, 200, 1);
    const uniform1f = vi.spyOn(fake, "uniform1f");
    const stats = renderer.render();

    expect(stats.edgesDrawn).toBe(2);
    expect(fake.elementDraws).toHaveLength(2);
    expect(Array.from(layout.edgeOrder.include)).toEqual([0]);
    expect(uniform1f.mock.calls.some(([loc, value]) => loc?.name === "uDash" && value === 2)).toBe(true);
    expect(uniform1f.mock.calls.some(([loc, value]) => loc?.name === "uGap" && value === 4)).toBe(true);
    renderer.destroy();
  });
});

// -------------------------------------------------------- context recovery

describe("GpuGraphRenderer context recovery (fake WebGL2)", () => {
  const recoverGraph: GpuGraph = {
    nodes: [
      { id: "a", label: "A", resolved: true, degree: 0 },
      { id: "b", label: "B", resolved: true, degree: 3 },
      { id: "c", label: "C", resolved: true, degree: 1 },
      { id: "d", label: "D", resolved: true, degree: 2 },
    ],
    edges: [
      { source: 0, target: 1, broken: false },
      { source: 2, target: 3, broken: false },
      { source: 1, target: 2, broken: true },
    ],
  };

  /** A renderer with a non-identity block layout, camera, selection and cull set. */
  function setup() {
    const fake = new FakeGL();
    const onLost = vi.fn();
    const onRestored = vi.fn();
    const onRestoreFailed = vi.fn();
    const canvas = makeCanvasWith(fake);
    const renderer = new GpuGraphRenderer(canvas, {
      onContextLost: onLost,
      onContextRestored: onRestored,
      onContextRestoreFailed: onRestoreFailed,
    });
    const layout = buildBlockLayout(
      new Float32Array([0, 10, 400, 410]),
      new Float32Array([0, 10, 400, 410]),
      recoverGraph,
      1,
    );
    renderer.setBlockLayout(layout);
    renderer.setGraph(recoverGraph);
    renderer.setLayout(makeLayout(4));
    renderer.resize(300, 200, 1);
    renderer.setCamera({ x: 12, y: -4, k: 1.5 });
    renderer.setSelection({ hovered: 1, selected: 2, anchor: null, boxed: [] });
    renderer.setVisibleBlocks(layout.blocks.slice(0, 1));
    renderer.setVisibleEdgeBlocks(layout.edgeBlocks);
    return { fake, renderer, canvas, layout, onLost, onRestored, onRestoreFailed };
  }

  /** Everything the frame submission would put on the GPU. */
  function frame(fake: FakeGL, renderer: GpuGraphRenderer) {
    fake.drawCalls.length = 0;
    fake.elementDraws.length = 0;
    const stats = renderer.render();
    return {
      calls: [...fake.drawCalls],
      elements: fake.elementDraws.map((d) => ({ ...d })),
      nodes: stats.nodes,
      edges: stats.edges,
      edgesDrawn: stats.edgesDrawn,
      drawCalls: stats.drawCalls,
    };
  }

  it("repaints the identical frame after the context comes back", () => {
    const { fake, renderer, canvas, onRestored } = setup();
    const before = frame(fake, renderer);
    expect(before.drawCalls).toBeGreaterThan(0);

    // Lose it: nothing is submitted, the picture stops.
    renderer.reportContextLost();
    expect(renderer.render().drawCalls).toBe(0);

    // The browser restores it; the renderer rebuilds in place from kept state.
    canvas.dispatchEvent(new Event("webglcontextrestored"));

    const after = frame(fake, renderer);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(renderer.available).toBe(true);
    expect(after).toEqual(before);
    renderer.destroy();
  });

  it("re-creates the GL objects it needs, not a new graph", () => {
    const { fake, renderer, canvas } = setup();
    const buffersBefore = fake.deleteCounts.buffer;
    const programsBefore = fake.deleteCounts.program;
    const builtBefore = fake.buffersCreated.length;

    renderer.reportContextLost();
    canvas.dispatchEvent(new Event("webglcontextrestored"));

    // The old objects were released and a full set was built again.
    expect(fake.deleteCounts.program).toBeGreaterThan(programsBefore);
    expect(fake.deleteCounts.buffer).toBeGreaterThan(buffersBefore);
    expect(fake.buffersCreated.length).toBeGreaterThan(builtBefore);
    renderer.destroy();
  });

  it("reports a failed rebuild instead of pretending the view is back", () => {
    const { fake, renderer, canvas, onRestored, onRestoreFailed } = setup();
    frame(fake, renderer);

    renderer.reportContextLost();
    fake.linkOk = false; // the rebuild cannot link its programs
    canvas.dispatchEvent(new Event("webglcontextrestored"));

    expect(onRestoreFailed).toHaveBeenCalledTimes(1);
    expect(onRestored).not.toHaveBeenCalled();
    expect(renderer.available).toBe(false);
    expect(renderer.capability.reason).toBe("program-link");
    expect(renderer.render().drawCalls).toBe(0);
    renderer.destroy();
  });

  it("survives a loss/restore cycle twice with the same frame both times", () => {
    const { fake, renderer, canvas } = setup();
    const first = frame(fake, renderer);
    for (let i = 0; i < 2; i++) {
      renderer.reportContextLost();
      canvas.dispatchEvent(new Event("webglcontextrestored"));
      expect(frame(fake, renderer)).toEqual(first);
    }
    renderer.destroy();
  });
});

describe("GpuGraphRenderer node size (fake WebGL2)", () => {
  const sizeGraph: GpuGraph = {
    nodes: [
      { id: "a", label: "A", resolved: true, degree: 0 },
      { id: "b", label: "B", resolved: true, degree: 4 },
      { id: "c", label: "C", resolved: true, degree: 9 },
      { id: "d", label: "D", resolved: true, degree: 1 },
    ],
    edges: [
      { source: 0, target: 1, broken: false },
      { source: 2, target: 3, broken: false },
    ],
  };

  /** Last meta payload uploaded (7 floats per instance). */
  function metaOf(fake: FakeGL): Float32Array {
    const uploads = fake.uploads.filter(
      (u): u is Float32Array => u instanceof Float32Array && u.length === sizeGraph.nodes.length * 7,
    );
    expect(uploads.length).toBeGreaterThan(0);
    return uploads[uploads.length - 1];
  }

  function setup() {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    // A block layout whose permutation is deliberately not the identity, so the
    // packed slot order and the graph order disagree.
    const layout = buildBlockLayout(
      new Float32Array([0, 2, 400, 402]),
      new Float32Array([0, 2, 400, 402]),
      sizeGraph,
      1,
    );
    expect(Array.from(layout.invPerm)).not.toEqual([0, 1, 2, 3]);
    renderer.setBlockLayout(layout);
    renderer.setGraph(sizeGraph);
    renderer.resize(300, 200, 1);
    return { fake, renderer, layout };
  }

  it("stores the radius of the node actually drawn in each packed slot", () => {
    const { fake, layout } = setup();
    const meta = metaOf(fake);
    for (let slot = 0; slot < sizeGraph.nodes.length; slot++) {
      const node = sizeGraph.nodes[layout.invPerm[slot]];
      expect(meta[slot * 7]).toBeCloseTo(nodeRadius(node.degree, 1), 10);
    }
  });

  it("scales every radius by the requested factor, leaving colours and ids alone", () => {
    const { fake, renderer } = setup();
    // The renderer refills the same array in place, so keep a copy.
    const before = new Float32Array(metaOf(fake));
    renderer.setNodeScale(2.5);
    const after = metaOf(fake);

    for (let slot = 0; slot < sizeGraph.nodes.length; slot++) {
      expect(after[slot * 7]).toBeCloseTo(before[slot * 7] * 2.5, 6);
      for (let k = 1; k < 7; k++) {
        expect(after[slot * 7 + k]).toBe(before[slot * 7 + k]);
      }
    }
  });

  it("ignores a repeated scale and refuses non-positive input", () => {
    const { fake, renderer } = setup();
    const uploadsBefore = fake.uploads.length;
    renderer.setNodeScale(1); // already the default → no refill
    expect(fake.uploads.length).toBe(uploadsBefore);

    renderer.setNodeScale(0);
    expect(renderer.nodeSizeScale).toBe(1);
    renderer.setNodeScale(Number.NaN);
    expect(renderer.nodeSizeScale).toBe(1);
    renderer.setNodeScale(0.5);
    expect(renderer.nodeSizeScale).toBe(0.5);
    renderer.destroy();
  });

  it("maps a picked slot id back to the graph index through the permutation", () => {
    const { fake, renderer, layout } = setup();
    // Slot 2 is the third instance the block draws; its node is invPerm[2].
    fake.nextRead = new Uint8Array([3, 0, 0, 255]);
    expect(renderer.pick(10, 10)).toBe(layout.invPerm[2]);
    renderer.destroy();
  });
});

// ----------------------------------------- thick-edge / arrow renderer path

describe("GpuGraphRenderer thick edges and arrows (fake WebGL2)", () => {
  function setup() {
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    renderer.setGraph(fixtureGraph);
    renderer.setLayout(makeLayout(3));
    renderer.resize(300, 200, 1);
    return { fake, renderer };
  }

  it("keeps the legacy LINES path by default (no extra program)", () => {
    const { fake, renderer } = setup();
    const stats = renderer.render();
    expect(stats.drawCalls).toBe(3);
    expect(fake.drawCalls).toContain("elements:1");
    expect(fake.drawCalls.some((c) => c.startsWith("arrays-instanced:"))).toBe(false);
    renderer.destroy();
    expect(fake.deleteCounts.program).toBe(3);
    expect(fake.deleteCounts.buffer).toBe(9);
    expect(fake.deleteCounts.vao).toBe(3);
  });

  it("uses instanced strips when linkThickness is above 1 and still draws both buckets + nodes", () => {
    const { fake, renderer } = setup();
    renderer.setLinkThickness(3);
    const stats = renderer.render();
    expect(stats.edgesDrawn).toBe(2);
    expect(stats.drawCalls).toBe(3);
    expect(fake.drawCalls.filter((c) => c.startsWith("arrays-instanced:"))).toEqual([
      "arrays-instanced:4:9:1",
      "arrays-instanced:4:9:1",
    ]);
    expect(fake.arrayInstancedDraws).toEqual([
      { count: 9, instances: 1 },
      { count: 9, instances: 1 },
    ]);
    expect(fake.uploads.some((u) => u instanceof Float32Array && u.length === 12)).toBe(true);
    renderer.destroy();
  });

  it("uses the instanced path for arrows even at 1px and exposes arrowsOn", () => {
    const { fake, renderer } = setup();
    renderer.setArrows(true);
    expect(renderer.arrowsOn).toBe(true);
    renderer.render();
    expect(fake.drawCalls.filter((c) => c.startsWith("arrays-instanced:"))).toHaveLength(2);
    renderer.destroy();
  });

  it("packs per-edge positions and style fields for the thick pass", () => {
    const { fake, renderer } = setup();
    renderer.setLinkThickness(2);
    renderer.render();
    const instances = fake.uploads.filter(
      (u): u is Float32Array => u instanceof Float32Array && u.length === 12,
    );
    expect(instances).toHaveLength(2);
    // Normal edge 0→1: layout positions are (0,0)→(1,-1); widthScale 1,
    // arrowDir defaults to 1, target radius uses the target node's degree.
    const normal = instances[0];
    expect(normal[0]).toBeCloseTo(0, 6);
    expect(normal[1]).toBeCloseTo(0, 6);
    expect(normal[2]).toBeCloseTo(1, 6);
    expect(normal[3]).toBeCloseTo(-1, 6);
    expect(normal[4]).toBeCloseTo(0, 6);
    expect(normal[5]).toBeCloseTo(0, 6);
    expect(normal[6]).toBeCloseTo(1, 6);
    expect(normal[7]).toBeCloseTo(-1, 6);
    expect(normal[8]).toBeCloseTo(1, 6);
    expect(normal[9]).toBe(1);
    expect(normal[10]).toBeCloseTo(nodeRadius(1, 1), 6);
    // Broken edge 0→2 targets degree-0 node C.
    const broken = instances[1];
    expect(broken[10]).toBeCloseTo(nodeRadius(0, 1), 6);
    renderer.destroy();
  });

  it("submits one instanced range per visible edge culling block", () => {
    const { fake, renderer } = setup();
    renderer.setLinkThickness(2);
    renderer.setVisibleEdgeBlocks({
      normal: [{ base: 0, count: 1, minX: 0, minY: 0, maxX: 1, maxY: 1 }],
      broken: [{ base: 0, count: 1, minX: 0, minY: 0, maxX: 1, maxY: 1 }],
    });
    renderer.render();
    expect(fake.arrayInstancedDraws).toEqual([
      { count: 9, instances: 1 },
      { count: 9, instances: 1 },
    ]);
    renderer.destroy();
  });

  it("deletes the lazily-created thick program, geometry, two instance buffers and VAO", () => {
    const { fake, renderer } = setup();
    renderer.setLinkThickness(2);
    renderer.render();
    renderer.destroy();
    expect(fake.deleteCounts.program).toBe(4);
    expect(fake.deleteCounts.buffer).toBe(12);
    expect(fake.deleteCounts.vao).toBe(4);
  });
});

describe("GpuGraphRenderer / PickIndex radius consistency", () => {
  it("pickIndex.radiusOf(i) equals meta[i * META_STRIDE] for a high-degree hub", () => {
    const hubGraph: GpuGraph = {
      nodes: [
        { id: "a", label: "A", resolved: true, degree: 0 },
        { id: "hub", label: "Hub", resolved: true, degree: 100 },
        { id: "edge", label: "Edge", resolved: true, degree: 25 },
      ],
      edges: [],
    };
    const fake = new FakeGL();
    const renderer = new GpuGraphRenderer(makeCanvasWith(fake));
    renderer.setGraph(hubGraph);
    renderer.resize(300, 200, 1);
    const uploads = fake.uploads.filter(
      (u): u is Float32Array =>
        u instanceof Float32Array && u.length === hubGraph.nodes.length * META_STRIDE,
    );
    expect(uploads.length).toBeGreaterThan(0);
    const meta = uploads[uploads.length - 1];
    const pick = createPickIndex(
      { count: hubGraph.nodes.length, x: new Float32Array([0, 10, 20]), y: new Float32Array(3) },
      hubGraph,
      1,
    );
    for (let i = 0; i < hubGraph.nodes.length; i++) {
      expect(pick.radiusOf(i)).toBe(meta[i * META_STRIDE]);
    }
    expect(pick.radiusOf(1)).toBe(14);
    renderer.destroy();
  });
});
