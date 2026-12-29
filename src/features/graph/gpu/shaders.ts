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
 *   6  a_to       vec2    instance: interpolation target position (latest tick)
 *
 * The vertex shader mixes `a_from` → `a_to` with the `u_t` uniform; the per-frame
 * CPU cost is one scalar upload, never a per-node JS interpolation.
 *
 * The edge VAO binds location 0 = `a_from`, location 1 = `a_to`, and location 2 =
 * `a_nodeState` (the same meta buffer's packed alpha, fetched by the edge index).
 * That lets the fragment shader distinguish resolved, unresolved and broken
 * endpoints without a third index buffer or an extra per-frame upload.
 *
 * Node state is packed into `a_color.a` so no additional VBO is needed:
 *   code    = flags * 2 + (unresolved ? 1 : 0)
 *   alpha   = code + 0.25 + opacity * 0.5
 * `opacity` (0..1) is the palette alpha; `flags` names the highlight state.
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
layout(location = 6) in vec2 a_to;

uniform vec3 uCamera;   // x, y (world point at viewport centre), k (px per unit)
uniform vec2 uViewport;  // CSS px, width then height
uniform float u_t;       // interpolation factor 0..1
uniform float uIntro;    // first-open fade alpha 0..1
uniform float uHalo;     // halo / bloom strength 0..1
uniform float uRipple;   // animated ripple strength 0..1
uniform float uDpr;      // device pixel ratio
uniform float uClock;    // animation clock in seconds

out vec2 v_local;
out vec4 v_color;
out float v_flags;
out float v_unresolved;
out float v_aa;

void main() {
  vec2 worldPos = mix(a_from, a_to, u_t);
  vec2 screen = (worldPos - uCamera.xy) * uCamera.z + uViewport * 0.5;
  float code = floor(a_color.a);
  float opacity = clamp((a_color.a - code - 0.25) * 2.0, 0.0, 1.0);
  float flags = floor(code * 0.5);
  float unresolved = mod(code, 2.0);
  float radiusPx = max(0.5, a_radius * uCamera.z * uDpr);
  float expand = 1.0 + uHalo * 0.95 + uRipple * step(0.5, flags) * 1.35;
  vec2 offset = a_corner * a_radius * expand;
  vec2 clip = ((screen + offset) / uViewport * 2.0 - 1.0) * vec2(1.0, -1.0);
  gl_Position = vec4(clip, 0.0, 1.0);
  v_local = a_corner * expand;
  v_color = vec4(a_color.rgb, opacity * uIntro);
  v_flags = flags;
  v_unresolved = unresolved;
  v_aa = clamp(1.5 / radiusPx, 0.02, 0.35);
}
`;

/**
 * Node fragment shader: anti-aliased disc + soft halo + optional hover/selected
 * ripple. All effects collapse to a plain disc when the strength uniforms are 0.
 */
export const NODE_FRAGMENT_SRC = `#version 300 es
precision mediump float;

in vec2 v_local;
in vec4 v_color;
in float v_flags;
in float v_unresolved;
in float v_aa;

uniform float uHalo;
uniform float uRipple;
uniform float uClock;

out vec4 fragColor;

void main() {
  float d = length(v_local);
  float core = 1.0 - smoothstep(1.0 - v_aa, 1.0 + v_aa * 0.5, d);
  float opacity = v_color.a;

  float halo = 0.0;
  if (uHalo > 0.0) {
    float t = clamp((d - 0.9) / 1.05, 0.0, 1.0);
    halo = exp(-3.0 * t) * uHalo * (0.30 + 0.30 * step(0.5, v_flags)) * (1.0 - core);
    if (v_unresolved > 0.5) {
      float u = (d - 1.18) / 0.14;
      halo += exp(-u * u) * uHalo * 0.35;
    }
  }

  float ripple = 0.0;
  if (v_flags > 0.5) {
    if (uRipple > 0.0) {
      float phase = fract(uClock * 0.75 + v_flags * 0.29);
      float ringR = 1.2 + phase * 1.25;
      float r = (d - ringR) / 0.10;
      ripple = exp(-r * r) * (1.0 - phase) * uRipple * 0.9;
    } else if (uHalo > 0.0) {
      float s = (d - 1.42) / 0.11;
      ripple = exp(-s * s) * uHalo * 0.42;
    }
  }

  float alpha = core * opacity + (halo + ripple) * opacity;
  if (alpha < 0.004) discard;
  vec3 rgb = v_color.rgb * (1.0 + 0.22 * step(0.5, v_flags) * core);
  fragColor = vec4(rgb, clamp(alpha, 0.0, 1.0));
}
`;

/** Edge vertex shader: from/to mix plus the target endpoint's packed node state. */
export const EDGE_VERTEX_SRC = `#version 300 es
layout(location = 0) in vec2 a_from;
layout(location = 1) in vec2 a_to;
layout(location = 2) in float a_nodeState;

uniform vec3 uCamera;
uniform vec2 uViewport;
uniform float u_t;

out vec2 v_screen;
flat out float v_targetState;

void main() {
  vec2 worldPos = mix(a_from, a_to, u_t);
  vec2 screen = (worldPos - uCamera.xy) * uCamera.z + uViewport * 0.5;
  vec2 clip = screen / uViewport * 2.0 - 1.0;
  gl_Position = vec4(clip, 0.0, 1.0);
  v_screen = screen;
  // Lines use the last-vertex convention: the flat varying carries the target.
  v_targetState = a_nodeState;
}
`;

/**
 * Edge fragment shader: screen-space line tangent (derived per fragment, no extra
 * attributes) drives a soft gradient, directional travelling light, dashed broken
 * edges with pulse, and dotted unresolved edges. Dash/dot patterns stay legible
 * even when every animated strength is zero, so the three states never collapse.
 */
export const EDGE_FRAGMENT_SRC = `#version 300 es
precision highp float;

in vec2 v_screen;
flat in float v_targetState;

uniform vec4 uColor;          // bucket colour (link / broken)
uniform vec4 uUnresolvedColor; // muted colour for edges pointing at unresolved nodes
uniform float uEdgeKind;      // 0 = normal bucket, 1 = broken bucket
uniform float uGradient;      // 0..1 gradient strength
uniform float uFlow;          // 0..1 directional flowing light
uniform float uPulse;         // 0..1 broken-edge pulse amplitude
uniform float uClock;         // animation clock in seconds
uniform float uDpr;
uniform float uIntro;

out vec4 fragColor;

void main() {
  vec2 dx = dFdx(v_screen * uDpr);
  vec2 dy = dFdy(v_screen * uDpr);
  vec2 tangent = length(dx) >= length(dy) ? dx : dy;
  float tLen = max(length(tangent), 0.0001);
  vec2 dir = tangent / tLen;
  float s = dot(v_screen * uDpr, dir);
  float code = floor(v_targetState);
  float targetUnresolved = mod(code, 2.0);

  vec4 col = uColor;
  if (uEdgeKind > 0.5) {
    float dash = step(5.5, mod(s, 10.0));
    if (dash < 0.5) discard;
    float pulse = 1.0 + uPulse * 0.42 * (0.5 + 0.5 * sin(s * 0.11 - uClock * 3.2));
    col.rgb *= pulse;
    col.a *= 0.88 + 0.12 * uPulse;
  } else if (targetUnresolved > 0.5) {
    float dotOn = step(2.8, mod(s, 6.0));
    if (dotOn < 0.5) discard;
    col = vec4(uUnresolvedColor.rgb, max(col.a, uUnresolvedColor.a));
  } else {
    float grad = 0.5 + 0.5 * sin(s * 0.012 + v_screen.x * 0.002);
    col.rgb *= mix(1.0, 0.76 + 0.42 * grad, uGradient);
    if (uFlow > 0.0) {
      float flow = pow(max(0.0, sin(s * 0.045 - uClock * 2.4)), 10.0);
      col.rgb += uFlow * flow * vec3(0.38, 0.44, 0.58);
      col.a = min(1.0, col.a + uFlow * flow * 0.25);
    }
  }
  fragColor = vec4(col.rgb, col.a * uIntro);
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

/** Attribute names, kept in one place so VAO setup and shaders never drift. */
export const ATTR = {
  corner: "a_corner",
  from: "a_from",
  to: "a_to",
  radius: "a_radius",
  color: "a_color",
  pickId: "a_pickId",
  nodeState: "a_nodeState",
} as const;

/** Uniform names. */
export const UNIFORM = {
  camera: "uCamera",
  viewport: "uViewport",
  tint: "uColor",
  unresolvedTint: "uUnresolvedColor",
  t: "u_t",
  intro: "uIntro",
  halo: "uHalo",
  ripple: "uRipple",
  flow: "uFlow",
  gradient: "uGradient",
  pulse: "uPulse",
  edgeKind: "uEdgeKind",
  clock: "uClock",
  dpr: "uDpr",
} as const;
