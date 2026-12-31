/**
 * T-063 (#20) — pool worker: force proposal for one node shard.
 *
 * Runs off the main thread; never imports DOM or React (see D-020 / verify-gpu).
 *
 * Root-cause fix (supersedes the broken shard-local force model behind #272):
 *  - Repulsion now runs the EXACT same {@link RepulsionKernel} over the FULL
 *    position snapshot as the single-thread `layout.ts`, writing forces only for
 *    this worker's owned nodes. Cross-shard near neighbours are therefore in the
 *    grid and exert exact pairwise force (previously cross-shard near repulsion
 *    was zero and other shards were reduced to single giant centroid masses).
 *  - Springs apply Newton's third law to BOTH endpoints: source gets `+sp`, and
 *    same-shard targets get `-sp` in `fx/fy` while cross-shard targets get `-sp`
 *    in the remote arrays (previously same-shard targets got NO spring force!).
 *  - Self-loops (`s === t`) are skipped so they cannot pull a node onto itself.
 */
import { LAYOUT_DEFAULTS } from "../types";
import type { LayoutOptions } from "../types";
import { springPair } from "./forces";
import { nodeCollisionRadius } from "./physics";
import { CollisionGrid } from "./collision";
import { RepulsionKernel } from "./repulsion";
import type { PoolInMessage, PoolTickMessage } from "./protocol";

interface WorkerState {
  workerId: number;
  n: number;
  ownCount: number;
  shardOf: Int32Array;
  shardStart: Int32Array;
  shardNodes: Int32Array;
  edgeStart: Int32Array;
  edgeByShard: Int32Array;
  es: Int32Array;
  et: Int32Array;
  mass: Float32Array;
  radius: Float32Array;
  opts: LayoutOptions;
  sab: boolean;
  /** live SAB views on SAB transport (read only at step start to build snapshot). */
  liveX: Float32Array;
  liveY: Float32Array;
  /** immutable per-tick worker-local snapshot of ALL node positions. */
  px: Float32Array;
  py: Float32Array;
  slotOf: Int32Array;
  kernel: RepulsionKernel;
  collisions: CollisionGrid;
  fx: Float32Array;
  fy: Float32Array;
  remoteIdx: Uint32Array;
  remoteFx: Float32Array;
  remoteFy: Float32Array;
  frozen: boolean;
}

let state: WorkerState | null = null;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : 0;
}

function runStep(st: WorkerState, wakeSet: Int32Array | undefined): PoolTickMessage {
  const t0 = nowMs();
  st.fx.fill(0);
  st.fy.fill(0);

  // Freeze one coherent position snapshot before computing any force.
  st.px.set(st.liveX);
  st.py.set(st.liveY);

  st.kernel.build(st.px, st.py);
  st.collisions.build(st.px, st.py);
  const tGrid = nowMs();

  const start = st.shardStart[st.workerId];
  const end = st.shardStart[st.workerId + 1];
  if (wakeSet) {
    for (let w = 0; w < wakeSet.length; w++) {
      const i = wakeSet[w];
      if (i < 0 || i >= st.n) continue;
      const slot = st.slotOf[i];
      if (slot < 0) continue;
      st.kernel.computeRepulsion(i, st.px, st.py, st.fx, st.fy, slot);
      st.collisions.compute(i, st.px, st.py, st.radius, st.fx, st.fy, slot);
    }
  } else {
    for (let k = start; k < end; k++) {
      const i = st.shardNodes[k];
      st.kernel.computeRepulsion(i, st.px, st.py, st.fx, st.fy, k - start);
      st.collisions.compute(i, st.px, st.py, st.radius, st.fx, st.fy, k - start);
    }
  }
  const tRep = nowMs();

  // springPair carries the capped soft over-length constraint from ./forces.
  const link = st.opts.linkDistance;
  let remoteLen = 0;
  for (let k = st.edgeStart[st.workerId]; k < st.edgeStart[st.workerId + 1]; k++) {
    const e = st.edgeByShard[k];
    const s = st.es[e];
    const t = st.et[e];
    if (s === t) continue; // self-loop spring exerts no external force
    const sp = springPair(link, st.px[s], st.py[s], st.px[t], st.py[t], st.opts.springStrength ?? 1);
    const slotS = st.slotOf[s];
    if (slotS >= 0) {
      st.fx[slotS] += sp.fx;
      st.fy[slotS] += sp.fy;
    }
    const slotT = st.slotOf[t];
    if (slotT >= 0) {
      // Same-shard target: apply the reaction force right here in fx/fy.
      st.fx[slotT] -= sp.fx;
      st.fy[slotT] -= sp.fy;
    } else {
      // Cross-shard target: return via remote deltas for the client merge.
      st.remoteIdx[remoteLen] = t;
      st.remoteFx[remoteLen] = -sp.fx;
      st.remoteFy[remoteLen] = -sp.fy;
      remoteLen++;
    }
  }
  const tSprings = nowMs();

  return {
    type: "tick",
    workerId: st.workerId,
    epoch: 0,
    fx: st.fx,
    fy: st.fy,
    remoteIndex: st.remoteIdx.subarray(0, remoteLen),
    remoteFx: st.remoteFx.subarray(0, remoteLen),
    remoteFy: st.remoteFy.subarray(0, remoteLen),
    stageMs: {
      buildGridMs: tGrid - t0,
      repulsionMs: tRep - tGrid,
      springsMs: tSprings - tRep,
    },
  };
}

const ctx: {
  onmessage: ((event: MessageEvent<PoolInMessage>) => void) | null;
  postMessage: (msg: PoolTickMessage | { type: "ready"; workerId: number } | { type: "settled"; workerId: number }) => void;
} = self as unknown as typeof ctx;

ctx.onmessage = (event: MessageEvent<PoolInMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case "init": {
      const opts: LayoutOptions = { ...LAYOUT_DEFAULTS, ...(msg.opts ?? {}) };
      const ownCount = msg.shardStart[msg.workerId + 1] - msg.shardStart[msg.workerId];
      const slotOf = new Int32Array(msg.shardOf.length).fill(-1);
      for (let k = msg.shardStart[msg.workerId]; k < msg.shardStart[msg.workerId + 1]; k++) {
        slotOf[msg.shardNodes[k]] = k - msg.shardStart[msg.workerId];
      }

      let liveX: Float32Array;
      let liveY: Float32Array;
      if (msg.sab && msg.sabX && msg.sabY) {
        liveX = new Float32Array(msg.sabX);
        liveY = new Float32Array(msg.sabY);
      } else {
        liveX = msg.x.slice();
        liveY = msg.y.slice();
      }
      const n = msg.shardOf.length;
      const px = new Float32Array(n);
      const py = new Float32Array(n);
      px.set(liveX);
      py.set(liveY);

      const edgeCount = msg.edgeStart[msg.workerId + 1] - msg.edgeStart[msg.workerId];
      state = {
        workerId: msg.workerId,
        n,
        ownCount,
        shardOf: msg.shardOf,
        shardStart: msg.shardStart,
        shardNodes: msg.shardNodes,
        edgeStart: msg.edgeStart,
        edgeByShard: msg.edgeByShard,
        es: msg.es,
        et: msg.et,
        mass: msg.mass,
        radius: msg.radius ?? new Float32Array(msg.shardOf.length).map((_, i) => nodeCollisionRadius(msg.mass[i] - 1)),
        opts,
        sab: msg.sab,
        liveX,
        liveY,
        px,
        py,
        slotOf,
        kernel: new RepulsionKernel(n, opts, msg.mass),
        collisions: new CollisionGrid(n),
        fx: new Float32Array(ownCount),
        fy: new Float32Array(ownCount),
        remoteIdx: new Uint32Array(edgeCount),
        remoteFx: new Float32Array(edgeCount),
        remoteFy: new Float32Array(edgeCount),
        frozen: false,
      };
      ctx.postMessage({ type: "ready", workerId: msg.workerId });
      break;
    }
    case "step": {
      if (!state || state.frozen) return;
      if (!state.sab) {
        if (msg.snapshotX) state.liveX.set(msg.snapshotX);
        if (msg.snapshotY) state.liveY.set(msg.snapshotY);
      }
      const tick = runStep(state, msg.wakeSet);
      tick.epoch = msg.epoch;
      ctx.postMessage(tick);
      break;
    }
    case "options": {
      if (!state) break;
      state.opts = { ...state.opts, ...(msg.opts ?? {}) };
      state.kernel.opts.charge = state.opts.charge;
      state.kernel.opts.theta = state.opts.theta;
      state.kernel.opts.repelCutoff = state.opts.repelCutoff;
      break;
    }
    case "freeze": {
      if (state) state.frozen = true;
      break;
    }
    case "thaw": {
      if (state) state.frozen = false;
      break;
    }
    case "pin":
    case "unpin":
      // pin/unpin is applied by the client on the canonical state; accepted for protocol parity.
      break;
    case "destroy":
      state = null;
      break;
  }
};
