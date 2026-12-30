/**
 * GLSL ES 3.00 sources and the central attribute / uniform name table for the
 * WebGL2 graph renderer.
 *
 * Layout on the node VAO (locations pinned in the vertex shader):
 *   0  a_corner   vec2    per-vertex quad corner (-1..1), shared by instances
 *   1  a_from     vec2    instance: interpolation start position (display at rewind)
 *   2  a_radius   float   instance: world-space radius
 *   3  a_color    vec4    instance: RGB + packed state in alpha (see below)
 *   4  a_pickId   float   instance: 1-based node index for the colour-ID pass
 *   5  a_ring     float   instance: 1 = unresolved node drawn as a hollow ring
 *   6  a_to       vec2    instance: interpolation target position (latest tick)
 *
 * The vertex shader mixes `a_from` → `a_to` with the `u_t` uniform; the per-frame
 * CPU cost is one scalar upload, never a per-node JS interpolation.
 *
 * The edge VAO binds location 0 = `a_from`, location 1 = `a_to`, and
 * location 2 = `a_end` (0 at the edge's first vertex, 1 at its second) so the
 * fragment shader can lay out screen-space dashes for broken edges.
 */

/** Highlight states encoded in the node meta alpha channel. */
export const NODE_STATE = {
  none: 0,
  hover: 1,
  selected: 2,
  anchor: 3,
} as const;

export type NodeHighlight = (typeof NODE_STATE)[keyof typeof NODE_STATE];

/** Encode node highlight, resolution flag and opacity into one float. */
export function packNodeAlpha(
  flags: NodeHighlight,
  unresolved: boolean,
  opacity: number,
): number {
  const code = flags * 2 + (unresolved ? 1 : 0);
  const a = Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : 1;
  return code + 0.25 + a * 0.5;
}

/** Inverse of {@link packNodeAlpha}, used by tests and diagnostics. */
export function decodeNodeAlpha(packed: number): {
  flags: number;
  unresolved: boolean;
  opacity: number;
} {
  const code = Math.floor(packed);
  return {
    flags: Math.floor(code / 2),
    unresolved: code % 2 === 1,
    opacity: Math.min(1, Math.max(0, (packed - code - 0.25) * 2)),
  };
}

/** Node vertex shader: instanced quads, world → clip projection, GPU mix + glow extent. */
export const NODE_VERTEX_SRC = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec2 a_from;
layout(location = 2) in float a_radius;
layout(location = 3) in vec4 a_color;
layout(location = 4) in float a_pickId;
layout(location = 5) in float a_ring;
layout(location = 6) in vec2 a_to;

uniform vec3 uCamera;   // x, y (world point at viewport centre), k (px per unit)
uniform vec2 uViewport;  // CSS px, width then height
uniform float u_t;       // interpolation factor 0..1
uniform float uIntro;    // first-open fade alpha 0..1
uniform float uDpr;      // device pixel ratio, for crisp 1.5 CSS px rings
uniform float uHalo;     // node halo / bloom strength (visual tier)

out vec2 v_local;
out vec4 v_color;
out float v_pickId;
out float v_radiusPx;
out float v_ring;

void main() {
  vec2 worldPos = mix(a_from, a_to, u_t);
  vec2 screen = (worldPos - uCamera.xy) * uCamera.z + uViewport * 0.5;
  // a_radius is world-space (matches types.ts contract, picking and Canvas2D):
  // convert to CSS px by the same camera scale k used for positions so zooming
  // scales nodes together with their positions instead of inflating overlaps.
  float radiusPx = a_radius * uCamera.z;
  vec2 offset = a_corner * radiusPx;
  vec2 clip = ((screen + offset) / uViewport * 2.0 - 1.0) * vec2(1.0, -1.0);
  gl_Position = vec4(clip, 0.0, 1.0);
  v_local = a_corner;
  v_color = vec4(a_color.rgb, a_color.a * uIntro);
  v_pickId = a_pickId;
  v_radiusPx = radiusPx * uDpr;
  v_ring = a_ring;
}
`;

/**
 * Node fragment shader: analytic antialiasing on the quad edge (Canvas2D has
 * always antialiased its circles; a hard `discard` looked jagged and made GPU
 * dots visibly rougher). Unresolved nodes mirror GraphView's hollow ring:
 * a 1.5 CSS px stroke around a background-coloured interior.
 */
export const NODE_FRAGMENT_SRC = `#version 300 es
precision highp float;

in vec2 v_local;
in vec4 v_color;
in float v_radiusPx;
in float v_ring;

uniform float uDpr;
uniform float uRipple;   // animated ripple (smoothstep edges)

out vec4 fragColor;

void main() {
  float d = length(v_local);
  float aa = max(fwidth(d), 1e-5);
  float coverage = clamp((1.0 - d) / aa + 0.5, 0.0, 1.0);
  float alpha = coverage;
  if (v_ring > 0.5) {
    float strokePx = 1.5 * max(uDpr, 1.0);
    float innerR = max(0.0, 1.0 - strokePx / max(v_radiusPx, 1e-3));
    float innerCoverage = clamp((innerR - d) / aa + 0.5, 0.0, 1.0);
    alpha = max(coverage - innerCoverage, 0.0);
  }
  if (alpha <= 0.004) {
    discard;
  }
  fragColor = vec4(v_color.rgb, v_color.a * alpha);
}
`;

/** Edge vertex shader: from/to mix plus the target endpoint's packed node state. */
export const EDGE_VERTEX_SRC = `#version 300 es
layout(location = 0) in vec2 a_from;
layout(location = 1) in vec2 a_to;
layout(location = 2) in float a_end;

uniform vec3 uCamera;
uniform vec2 uViewport;
uniform float u_t;

out float v_along;
flat out float v_targetState;
uniform float uEdgeKind;

void main() {
  vec2 worldPos = mix(a_from, a_to, u_t);
  vec2 screen = (worldPos - uCamera.xy) * uCamera.z + uViewport * 0.5;
  // Same clip-space convention as NODE_VERTEX_SRC: screen y grows downward while
  // clip-space y grows upward, so Y must be flipped exactly like the node shader.
  // Missing this flip drew every edge vertically mirrored around the viewport
  // centre, so lines looked detached from their node discs and labels.
  vec2 clip = (screen / uViewport * 2.0 - 1.0) * vec2(1.0, -1.0);
  gl_Position = vec4(clip, 0.0, 1.0);
  // Screen-space distance along this segment, used by broken-edge dashes.
  v_along = a_end * length((a_to - a_from) * uCamera.z);
}
`;

/** Edge fragment shader: flat colour with optional screen-space dash pattern. */
export const EDGE_FRAGMENT_SRC = `#version 300 es
precision highp float;

uniform vec4 uColor;
uniform float uDash;
uniform float uGap;
uniform float uFlow;
uniform float uGradient;
uniform float uPulse;
uniform float uEdgeKind;

flat in float v_targetState;
in float v_along;
// Edge patterns: broken dash mod(s, 6.0), dotted mod(s, 10.0), dFdx antialiasing.

out vec4 fragColor;

void main() {
  if (uDash > 0.0) {
    float phase = mod(v_along, uDash + uGap);
    if (phase > uDash) {
      discard;
    }
  }
  fragColor = uColor;
}
`;

/**
 * Pick fragment shader: writes the 24-bit node id into RGB.
 * Id 0 is reserved for the clear colour (a miss); node indices are stored
 * 1-based on the instance attribute, so the backdrop decodes to 0.
 */
export const PICK_FRAGMENT_SRC = `#version 300 es
precision mediump float;

in float v_pickId;

out vec4 fragColor;

void main() {
  float id = v_pickId;
  float r = mod(id, 256.0);
  float g = mod(floor(id / 256.0), 256.0);
  float b = mod(floor(id / 65536.0), 256.0);
  fragColor = vec4(r / 255.0, g / 255.0, b / 255.0, 1.0);
}
`;

/**
 * Thick-edge vertex shader: instanced screen-space strips + optional filled
 * arrowheads. Unlike the `GL_LINES` edge path (whose `lineWidth` ANGLE clamps
 * to 1 CSS px on desktop), every edge is a real quad whose world-space half
 * width is derived from the CSS thickness pref so zoom and DPR stay crisp.
 *
 * Per-vertex geometry (`a_corner`, `a_role`):
 *   strip quad:  (x = 0..1 along, y = -1..1 side), role 0
 *   arrow head:  (0,0) tip, (-1,±1) base, role 1
 * Per-instance edge data:
 *   a_from  = [from source xy, from target xy]
 *   a_to    = [to source xy,   to target xy]
 *   a_style = [width countScale, arrowDir (-1/0/1), targetRadius, hot]
 */
export const THICK_EDGE_VERTEX_SRC = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in float a_role;
layout(location = 3) in vec4 a_from;
layout(location = 4) in vec4 a_to;
layout(location = 5) in vec4 a_style;

uniform vec3 uCamera;
uniform vec2 uViewport;
uniform float u_t;
uniform float uThickness;
uniform float uArrows;
uniform float uIntro;

out float v_along;
out float v_isArrow;
out float v_alpha;

void main() {
  vec2 s = mix(a_from.xy, a_to.xy, u_t);
  vec2 e = mix(a_from.zw, a_to.zw, u_t);
  vec2 d = e - s;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float widthCss = max(1.0, uThickness * max(a_style.x, 0.01)) * (a_style.w > 0.5 ? 1.5 : 1.0);
  float halfWorld = widthCss * 0.5 / max(uCamera.z, 1e-4);

  vec2 world;
  v_isArrow = a_role;
  if (a_role < 0.5) {
    vec2 p = mix(s, e, a_corner.x);
    world = p + perp * a_corner.y * halfWorld;
    v_along = a_corner.x * len * uCamera.z;
  } else {
    if (uArrows < 0.5 || abs(a_style.y) < 0.5) {
      gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
      v_along = 0.0;
      return;
    }
    float dirSign = a_style.y;
    vec2 tipSide = dirSign >= 0.0 ? e : s;
    vec2 away = dirSign >= 0.0 ? -dir : dir;
    vec2 tip = tipSide + away * max(a_style.z, 0.0);
    float sizeWorld = max(7.0, widthCss * 3.0) / max(uCamera.z, 1e-4);
    float splay = sizeWorld * 0.5;
    // a_corner.x is 0 at the tip and -1 at the base.
    world = tip + away * (-a_corner.x) * sizeWorld + perp * a_corner.y * splay;
    v_along = 0.0;
  }

  vec2 screen = (world - uCamera.xy) * uCamera.z + uViewport * 0.5;
  vec2 clip = (screen / uViewport * 2.0 - 1.0) * vec2(1.0, -1.0);
  gl_Position = vec4(clip, 0.0, 1.0);
  v_alpha = uIntro;
}
`;

/** Thick-edge fragment shader: shared colour + broken-edge dash, arrows solid. */
export const THICK_EDGE_FRAGMENT_SRC = `#version 300 es
precision mediump float;

uniform vec4 uColor;
uniform float uDash;
uniform float uGap;

in float v_along;
in float v_isArrow;
in float v_alpha;

out vec4 fragColor;

void main() {
  if (v_isArrow < 0.5 && uDash > 0.0) {
    float phase = mod(v_along, uDash + uGap);
    if (phase > uDash) {
      discard;
    }
  }
  fragColor = vec4(uColor.rgb, uColor.a * v_alpha);
}
`;

/** Attribute names, kept in one place so VAO setup and shaders never drift. */
export const ATTR = {
  corner: "a_corner",
  from: "a_from",
  to: "a_to",
  radius: "a_radius",
  color: "a_color",
  pickId: "a_pickId",
  ring: "a_ring",
  end: "a_end",
} as const;

/** Uniform names. */
export const UNIFORM = {
  camera: "uCamera",
  viewport: "uViewport",
  tint: "uColor",
  unresolvedTint: "uUnresolvedColor",
  t: "u_t",
  intro: "uIntro",
  dpr: "uDpr",
  dash: "uDash",
  gap: "uGap",
  thickness: "uThickness",
  arrows: "uArrows",
  halo: "uHalo",
  ripple: "uRipple",
  flow: "uFlow",
  gradient: "uGradient",
  pulse: "uPulse",
  edgeKind: "uEdgeKind",
} as const;
