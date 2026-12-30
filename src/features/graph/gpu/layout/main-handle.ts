/**
 * T-063 (#20) — tier-C main-thread fallback handle.
 *
 * Runs the deterministic kernel on the main thread under an 8ms per-tick
 * budget: one tick per timer turn, an over-budget tick defers the next frame
 * so the UI can paint. Graphs above `mainTickNodeLimit` refuse a full tick
 * outright and stay frozen, with the reason visible in `stats().tierReason`.
 *
 * This handle keeps the real {@link LayoutState} kernel (it has to run it), so
 * `handle.layout` stays a full holder here — unlike the pool path, which only
 * keeps a lightweight positions holder on the main thread.
 */
import { createLayout } from "../layout";
import { WAKE_ALPHA, WAKE_HOPS, WAKE_TICKS } from "./physics";
import { buildAdjacency, localNeighborhood, type Adjacency } from "./shard";
import { DEFAULT_MAIN_TICK_NODE_LIMIT } from "./tier";
import type {
  AsyncLayoutHandle,
  LayoutClientOptions,
  LayoutStats,
  LayoutTargets,
} from "../layout-api";
import type { GpuGraph, LayoutOptions, LayoutState } from "../types";

/** main-thread tick budget; an over-budget tick defers the next frame. */
const MAIN_BUDGET_MS = 8;
/** frame cadence when driving the fallback from a timer. */
const FRAME_MS = 16;

class TargetsHolder implements LayoutTargets {
  readonly count: number;
  x: Float32Array;
  y: Float32Array;
  version = 0;
  localWake = false;

  constructor(x: Float32Array, y: Float32Array) {
    this.count = x.length;
    this.x = x;
    this.y = y;
  }

  bump(): void {
    this.version += 1;
  }
}

/** Main-thread fallback: one throttled tick per frame, 8ms budget. */
export class MainLayoutHandle implements AsyncLayoutHandle {
  readonly mode = "main" as const;
  readonly layout: LayoutState;
  readonly targets: TargetsHolder;
  private readonly nodeLimit: number;
  private readonly callbacks = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private frozenFlag = false;
  private settledFlag = false;
  private destroyed = false;
  private tickCount = 0;
  private droppedTicks = 0;
  private tierReason: string;
  private refused = false;
  private readonly adj: Adjacency;
  private wakeActive: Int32Array | null = null;
  private wakeRemaining = 0;
  private preWakeAlpha = 1;
  private preWakeSettled = false;
  private wakeRefreeze = false;

  constructor(
    graph: GpuGraph,
    opts?: Partial<LayoutOptions>,
    client?: LayoutClientOptions,
    reason?: string,
    sharedTargets?: TargetsHolder,
  ) {
    this.nodeLimit = client?.mainTickNodeLimit ?? DEFAULT_MAIN_TICK_NODE_LIMIT;
    this.adj = buildAdjacency(graph);
    this.layout = createLayout(graph, opts);
    // 回退时复用外层 handle 的 targets：池路径的 layout 是轻量 positions holder，
    // 只有把内核位置拷回同一块 targets 并 bump，外部看到的版本才不会停在 0。
    this.targets = sharedTargets ?? new TargetsHolder(this.layout.x, this.layout.y);

    if (graph.nodes.length > this.nodeLimit) {
      this.refused = true;
      this.tierReason = `over-main-limit: ${graph.nodes.length} > ${this.nodeLimit} nodes; full tick paused`;
    } else {
      this.tierReason = reason ?? "main-fallback";
    }
  }

  start(): void {
    if (this.destroyed || this.refused) return;
    this.frozenFlag = false;
    if (this.running) return;
    this.running = true;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    this.clearTimer();
  }

  freeze(): void {
    this.frozenFlag = true;
    this.stop();
  }

  thaw(): void {
    this.start();
  }

  /**
   * Local 1–2 hop relayout with alpha reheat; only the neighbourhood is
   * integrated for a bounded ~100 ms window, everything else stays untouched.
   */
  wake(indices: readonly number[]): void {
    if (this.refused || this.destroyed) return;
    const neigh = localNeighborhood(this.adj, indices, WAKE_HOPS);
    if (neigh.length === 0) return;
    this.wakeActive = Int32Array.from(neigh);
    if (this.wakeRemaining === 0) {
      this.preWakeAlpha = this.layout.alpha();
      this.preWakeSettled = this.layout.settled();
    }
    this.layout.reheat?.(WAKE_ALPHA);
    this.settledFlag = false;
    this.wakeRemaining = WAKE_TICKS;
    this.wakeRefreeze = this.frozenFlag || !this.running;
    this.frozenFlag = false;
    this.running = true;
    this.schedule();
  }

  pin(index: number, x: number, y: number): void {
    this.layout.x[index] = x;
    this.layout.y[index] = y;
    this.layout.vx[index] = 0;
    this.layout.vy[index] = 0;
  }

  unpin(_index: number): void {
    // main fallback keeps no pinned record; releasing lets future ticks move it.
  }

  setOptions(patch: Partial<LayoutOptions>): void {
    this.layout.setOptions(patch);
  }

  reheat(): void {
    this.layout.reheat?.();
    this.settledFlag = false;
    this.thaw();
  }

  onTick(cb: () => void): () => void {
    this.callbacks.add(cb);
    return () => {
      this.callbacks.delete(cb);
    };
  }

  settled(): boolean {
    return this.settledFlag || this.layout.settled();
  }

  stats(): LayoutStats {
    return {
      workers: 0,
      cores: Math.max(1, Math.floor(typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 1 : 1)),
      tier: "C",
      tierReason: this.tierReason,
      sab: false,
      wasm: false,
      frozen: this.frozenFlag,
      tickMedianMs: 0,
      tickP95Ms: 0,
      tickCount: this.tickCount,
      queueDepth: 0,
      droppedTicks: this.droppedTicks,
      stageMs: this.layout.lastStageMs ? { ...this.layout.lastStageMs } : undefined,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stop();
    this.callbacks.clear();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    if (!this.running || this.destroyed) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      if (!this.running) return;
      const t0 = performance.now();
      const active = this.wakeActive;
      if (active) this.layout.stepLocal?.(active);
      else this.layout.step();
      this.notify();
      if (active) {
        this.wakeRemaining -= 1;
        if (this.wakeRemaining <= 0) {
          this.wakeActive = null;
          this.targets.localWake = false;
          if (this.wakeRefreeze) {
            this.wakeRefreeze = false;
            this.layout.setAlpha?.(this.preWakeAlpha);
            this.settledFlag = this.preWakeSettled;
            this.frozenFlag = true;
            this.running = false;
            return;
          }
        }
      }
      if (this.layout.settled()) {
        this.running = false;
        this.settledFlag = true;
        this.targets.localWake = false;
        return;
      }
      const elapsed = performance.now() - t0;
      if (elapsed > MAIN_BUDGET_MS) this.droppedTicks += 1;
      // over budget: skip the next frame so the thread can paint / handle input
      this.timer = setTimeout(() => this.schedule(), elapsed > MAIN_BUDGET_MS ? FRAME_MS : 0);
    }, 0);
  }

  private notify(): void {
    this.tickCount += 1;
    this.targets.localWake = this.wakeActive !== null;
    if (this.targets.x !== this.layout.x) {
      this.targets.x.set(this.layout.x);
      this.targets.y.set(this.layout.y);
    }
    this.targets.bump();
    for (const cb of this.callbacks) cb();
  }
}
