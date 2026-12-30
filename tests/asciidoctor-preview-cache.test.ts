// @vitest-environment jsdom
/**
 * Issue #277 P1 — bounded AsciiDoc preview LRU + idle warmup.
 *
 * Switching notes should reuse recently converted HTML instead of paying
 * Asciidoctor on every switch, while keeping both entry count and cached
 * HTML bytes bounded. Warmup must be deferred to idle, idempotent, and
 * best-effort (failure resets so a later attempt can retry).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  isWorkerEnabled: vi.fn(() => true),
}));

vi.mock("@core/workers/workerPool", async (importOriginal) => {
  const real = await importOriginal<typeof import("@core/workers/workerPool")>();
  return {
    ...real,
    workerPool: {
      ...real.workerPool,
      submit: mocks.submit,
      isWorkerEnabled: mocks.isWorkerEnabled,
    },
  };
});

import {
  PREVIEW_CACHE_LIMIT,
  clearPreviewCache,
  getPreviewCacheStats,
  isAsciidoctorWarmupComplete,
  isAsciidoctorWarmupScheduled,
  renderAsciiDocForExport,
  renderAsciiDocPreview,
  resetAsciidoctorWarmupForTests,
  warmAsciidoctorPreview,
} from "@core/asciidoctorPreview";

interface IdleController {
  queue: Array<() => void>;
  requestIdleCallback: (cb: () => void) => number;
  cancelIdleCallback: (id: number) => void;
}

function installIdle(): IdleController {
  const queue: Array<() => void> = [];
  let nextId = 1;
  const requestIdleCallback = (cb: () => void): number => {
    const id = nextId++;
    queue.push(cb);
    return id;
  };
  const cancelIdleCallback = (id: number): void => {
    queue.splice(id - 1, 1);
  };
  Object.defineProperty(globalThis, "requestIdleCallback", {
    value: requestIdleCallback,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "cancelIdleCallback", {
    value: cancelIdleCallback,
    configurable: true,
    writable: true,
  });
  return { queue, requestIdleCallback, cancelIdleCallback };
}

let idle: IdleController;
const nativeIdle = (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
const nativeCancel = (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback;

function flushIdle(): void {
  const callbacks = idle.queue.splice(0);
  for (const cb of callbacks) cb();
}

beforeEach(() => {
  vi.clearAllMocks();
  clearPreviewCache();
  resetAsciidoctorWarmupForTests();
  idle = installIdle();
  mocks.isWorkerEnabled.mockReturnValue(true);
  mocks.submit.mockResolvedValue(undefined);
});

afterEach(() => {
  clearPreviewCache();
  if (nativeIdle === undefined) delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
  else (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback = nativeIdle;
  if (nativeCancel === undefined) delete (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback;
  else (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback = nativeCancel;
  vi.restoreAllMocks();
});

describe("issue #277 P1 — bounded preview LRU", () => {
  it("hits recent notes across switches and evicts the oldest past the limit", async () => {
    expect(PREVIEW_CACHE_LIMIT).toBeGreaterThanOrEqual(8);
    expect(PREVIEW_CACHE_LIMIT).toBeLessThanOrEqual(16);
    const sources = Array.from({ length: PREVIEW_CACHE_LIMIT + 2 }, (_, i) => `= Note ${i}\n\nBody ${i}.`);
    for (const source of sources) {
      await renderAsciiDocPreview(source, { forceInPage: true });
    }
    expect(getPreviewCacheStats().size).toBe(PREVIEW_CACHE_LIMIT);

    // The two oldest were evicted; the most recent is still a zero-cost hit.
    expect((await renderAsciiDocPreview(sources[0], { forceInPage: true })).elapsedMs).toBeGreaterThan(0);
    expect((await renderAsciiDocPreview(sources[PREVIEW_CACHE_LIMIT + 1], { forceInPage: true })).elapsedMs).toBe(0);
    expect(getPreviewCacheStats().size).toBe(PREVIEW_CACHE_LIMIT);
  });

  it("refreshes recency on a hit so the least-recently-used entry is evicted", async () => {
    const sources = Array.from({ length: PREVIEW_CACHE_LIMIT }, (_, i) => `= Recency ${i}\n\nBody.`);
    for (const source of sources) {
      await renderAsciiDocPreview(source, { forceInPage: true });
    }
    // Touch the oldest entry; it becomes the newest, so #1 is now LRU.
    expect((await renderAsciiDocPreview(sources[0], { forceInPage: true })).elapsedMs).toBe(0);
    await renderAsciiDocPreview(`= Newest ${PREVIEW_CACHE_LIMIT + 1}\n\nBody.`, { forceInPage: true });
    expect(getPreviewCacheStats().size).toBe(PREVIEW_CACHE_LIMIT);
    expect((await renderAsciiDocPreview(sources[0], { forceInPage: true })).elapsedMs).toBe(0);
    expect((await renderAsciiDocPreview(sources[1], { forceInPage: true })).elapsedMs).toBeGreaterThan(0);
  });

  it("keeps skipCache and checklistControls / export semantics unchanged", async () => {
    const source = "[%interactive]\n* [ ] Action";
    const first = await renderAsciiDocPreview(source, { forceInPage: true });
    expect(getPreviewCacheStats().size).toBe(1);

    // skipCache neither hits nor pollutes the LRU.
    const forced = await renderAsciiDocPreview(source, { forceInPage: true, skipCache: true });
    expect(forced.elapsedMs).toBeGreaterThan(0);
    expect(forced.html).toBe(first.html);
    expect(getPreviewCacheStats().size).toBe(1);

    // Export bypasses the cache entirely (checklistControls = false).
    const exported = await renderAsciiDocForExport(source, { forceInPage: true });
    expect(exported).not.toContain("adkm-task-");
    expect(getPreviewCacheStats().size).toBe(1);
    expect((await renderAsciiDocPreview(source, { forceInPage: true })).elapsedMs).toBe(0);
    // Checklist markers are never cached by reference.
    first.checklistMarkers[0].line = 999;
    expect((await renderAsciiDocPreview(source, { forceInPage: true })).checklistMarkers[0].line).toBe(1);
  });

  it("skips caching oversized HTML to keep the memory ceiling bounded", async () => {
    const huge = "= Big\n\n" + "x".repeat(600 * 1024);
    const first = await renderAsciiDocPreview(huge, { forceInPage: true });
    expect(first.html.length).toBeGreaterThan(512 * 1024);
    expect(getPreviewCacheStats().size).toBe(0);
    const second = await renderAsciiDocPreview(huge, { forceInPage: true });
    expect(second.elapsedMs).toBeGreaterThan(0);
  });
});

describe("issue #277 P1 — idle @asciidoctor/core warmup", () => {
  it("defers to idle, submits one worker warmup, and is idempotent", async () => {
    const p1 = warmAsciidoctorPreview();
    const p2 = warmAsciidoctorPreview();
    const p3 = warmAsciidoctorPreview();
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
    expect(isAsciidoctorWarmupScheduled()).toBe(true);
    expect(isAsciidoctorWarmupComplete()).toBe(false);
    expect(mocks.submit).not.toHaveBeenCalled();

    flushIdle();
    await p1;
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    const opts = mocks.submit.mock.calls[0][0] as { payload: unknown; priority: string; spec: { kind: string } };
    expect(opts.payload).toEqual({ warmup: true });
    expect(opts.priority).toBe("background");
    expect(opts.spec.kind).toBe("adoc");
    expect(isAsciidoctorWarmupComplete()).toBe(true);

    // Later calls reuse the completed warmup without extra submissions.
    await warmAsciidoctorPreview();
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  });

  it("resets on failure so a later startup can retry", async () => {
    mocks.submit.mockRejectedValueOnce(new Error("worker load failed"));
    const first = warmAsciidoctorPreview();
    flushIdle();
    await first;
    expect(isAsciidoctorWarmupComplete()).toBe(false);
    expect(isAsciidoctorWarmupScheduled()).toBe(false);

    const retry = warmAsciidoctorPreview();
    flushIdle();
    await retry;
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(isAsciidoctorWarmupComplete()).toBe(true);
  });

  it("warms the in-page module on tier C without submitting a worker task", async () => {
    mocks.isWorkerEnabled.mockReturnValue(false);
    const p = warmAsciidoctorPreview();
    flushIdle();
    await p;
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(isAsciidoctorWarmupComplete()).toBe(true);
  });
});
