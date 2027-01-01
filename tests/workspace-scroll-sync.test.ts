// @vitest-environment jsdom
/**
 * Issue #474 — 对照预设的「同步滚动」（审查缺口修复）。
 *
 * The compare preset is a static opaque layout, so the sync scrolling is a
 * separate runtime mechanism:
 *  - `isComparePresetLayout` fingerprints an applied layout as the compare
 *    preset (appearance-stripped, sanitizeState-normalized);
 *  - `WorkspaceBase.syncScrollActive` is armed by applyLayout exactly for that
 *    layout (including the startup-template path);
 *  - features/editor/scrollSync.ts propagates one pane's scroll to the other
 *    registered panes proportionally, with echo suppression and an enable gate.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import { setStartupMode } from "@core/startup";
import { Workspace, flattenLeaves } from "@core/workspace";
import { buildWorkspacePreset, isComparePresetLayout } from "@core/workspacePresets";
import { setStartupTemplate, setStartupTemplateMode } from "@core/workspaceStartup";
import { workspaceStateKey } from "@core/workspaceKeys";
import { mapScrollTop, registerSyncScroller, unregisterSyncScroller } from "@features/editor/scrollSync";

let enabled = true;

beforeEach(() => {
  enabled = true;
  setStartupMode("restore");
  setStartupTemplate("");
  setStartupTemplateMode("first");
  localStorage.clear();
});

afterEach(() => {
  unregisterSyncScroller("sync-test-a");
  unregisterSyncScroller("sync-test-b");
  setStartupTemplate("");
  setStartupTemplateMode("first");
  localStorage.clear();
});

/** A scroller with controllable metrics (jsdom has no layout engine). */
function fakeScroller(metrics: { scrollTop?: number; scrollHeight?: number; clientHeight?: number }): HTMLDivElement {
  const el = document.createElement("div");
  Object.defineProperty(el, "scrollTop", { value: metrics.scrollTop ?? 0, writable: true, configurable: true });
  Object.defineProperty(el, "scrollHeight", { value: metrics.scrollHeight ?? 0, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: metrics.clientHeight ?? 0, configurable: true });
  return el;
}

function scroll(el: HTMLElement): void {
  el.dispatchEvent(new Event("scroll"));
}

/* -------------------------------------------------------------- mapScrollTop */

describe("mapScrollTop (#474 sync scroll)", () => {
  it("maps proportionally within each container's scrollable span", () => {
    // source span 900, scrolled halfway → target span 400 → scrollTop 200
    expect(
      mapScrollTop(
        { scrollTop: 450, scrollHeight: 1000, clientHeight: 100 },
        { scrollTop: 0, scrollHeight: 500, clientHeight: 100 },
      ),
    ).toBe(200);
  });

  it("clamps to the target's scrollable range", () => {
    expect(
      mapScrollTop(
        { scrollTop: 10000, scrollHeight: 1000, clientHeight: 100 },
        { scrollTop: 0, scrollHeight: 500, clientHeight: 100 },
      ),
    ).toBe(400);
  });

  it("guards non-scrollable containers", () => {
    // source has no span → 0; target has no span → clamped to 0
    expect(mapScrollTop({ scrollTop: 50, scrollHeight: 100, clientHeight: 100 }, { scrollTop: 0, scrollHeight: 500, clientHeight: 100 })).toBe(0);
    expect(mapScrollTop({ scrollTop: 50, scrollHeight: 1000, clientHeight: 100 }, { scrollTop: 0, scrollHeight: 100, clientHeight: 100 })).toBe(0);
  });
});

/* ------------------------------------------------------------- runtime sync */

describe("scrollSync registry (#474 sync scroll)", () => {
  it("propagates a pane's scroll proportionally to the other registered panes", () => {
    const a = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    const b = fakeScroller({ scrollHeight: 800, clientHeight: 100 }); // span 700
    registerSyncScroller("sync-test-a", a, () => enabled);
    registerSyncScroller("sync-test-b", b, () => enabled);

    a.scrollTop = 450; // halfway of span 900
    scroll(a);
    expect(b.scrollTop).toBe(350); // halfway of span 700
  });

  it("does not cascade back: the programmatic echo scroll is swallowed", () => {
    const a = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    const b = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    registerSyncScroller("sync-test-a", a, () => enabled);
    registerSyncScroller("sync-test-b", b, () => enabled);

    a.scrollTop = 100;
    scroll(a);
    expect(b.scrollTop).toBe(100);
    // b's echo scroll event must not move a (it is already at the mapped spot)
    scroll(b);
    expect(a.scrollTop).toBe(100);
  });

  it("does nothing while the gate is disabled (non-compare layouts)", () => {
    enabled = false;
    const a = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    const b = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    registerSyncScroller("sync-test-a", a, () => enabled);
    registerSyncScroller("sync-test-b", b, () => enabled);

    a.scrollTop = 300;
    scroll(a);
    expect(b.scrollTop).toBe(0);
  });

  it("unregistered panes stop following", () => {
    const a = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    const b = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    registerSyncScroller("sync-test-a", a, () => enabled);
    registerSyncScroller("sync-test-b", b, () => enabled);
    unregisterSyncScroller("sync-test-b");

    a.scrollTop = 200;
    scroll(a);
    expect(b.scrollTop).toBe(0);
  });

  it("re-registering the same tab id with a new element swaps without stacking listeners", () => {
    const a = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    const b = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    const swapped = fakeScroller({ scrollHeight: 1000, clientHeight: 100 });
    registerSyncScroller("sync-test-a", a, () => enabled);
    registerSyncScroller("sync-test-a", swapped, () => enabled); // mode flip: CM → preview
    registerSyncScroller("sync-test-b", b, () => enabled);

    swapped.scrollTop = 400;
    scroll(swapped);
    expect(b.scrollTop).toBe(400);
    // the OLD element of the same tab id is no longer a sync source
    a.scrollTop = 900;
    scroll(a);
    expect(b.scrollTop).toBe(400);
  });
});

/* ------------------------------------------------- compare preset detection */

describe("isComparePresetLayout (#474)", () => {
  it("matches the compare preset layout (also after a sanitize round trip)", () => {
    expect(isComparePresetLayout(buildWorkspacePreset("compare"))).toBe(true);
    // a workspaces.json entry that is byte-equal to the preset (saved verbatim)
    expect(isComparePresetLayout(JSON.parse(JSON.stringify(buildWorkspacePreset("compare"))))).toBe(true);
  });

  it("ignores the global appearance fields (they are not part of a workspace)", () => {
    const raw = {
      ...JSON.parse(JSON.stringify(buildWorkspacePreset("compare"))),
      theme: "dark",
      fontSize: 22,
    };
    expect(isComparePresetLayout(raw)).toBe(true);
  });

  it("rejects the other presets, user layouts and malformed input", () => {
    expect(isComparePresetLayout(buildWorkspacePreset("writing"))).toBe(false);
    expect(isComparePresetLayout(buildWorkspacePreset("review"))).toBe(false);
    expect(isComparePresetLayout(null)).toBe(false);
    expect(isComparePresetLayout("compare")).toBe(false);
    expect(isComparePresetLayout({ root: null })).toBe(false);
  });

  it("rejects the compare preset once its layout was modified", () => {
    const raw = JSON.parse(JSON.stringify(buildWorkspacePreset("compare"))) as Record<string, unknown>;
    (raw as { leftSidebarOpen: boolean }).leftSidebarOpen = true;
    expect(isComparePresetLayout(raw)).toBe(false);
  });
});

/* --------------------------------------------------------- workspace arming */

describe("Workspace.syncScrollActive (#474)", () => {
  it("arms when the compare preset layout is applied, disarms for others", () => {
    const events = new EventBus();
    const ws = new Workspace(events);
    expect(ws.syncScrollActive.get()).toBe(false);

    ws.applyLayout(buildWorkspacePreset("compare"), () => false);
    expect(ws.syncScrollActive.get()).toBe(true);

    ws.applyLayout(buildWorkspacePreset("writing"), () => false);
    expect(ws.syncScrollActive.get()).toBe(false);
  });

  it("arms through the startup template path (always mode, persist suppressed)", () => {
    const key = workspaceStateKey("C:/VaultSyncScroll");
    const saved = JSON.stringify(buildWorkspacePreset("writing"));
    localStorage.setItem(key, saved);
    setStartupTemplate("compare");
    setStartupTemplateMode("always");
    const events = new EventBus();
    const ws = new Workspace(events);
    events.emit("vault:changed", { reason: "load", path: "C:/VaultSyncScroll" });
    const state = ws.state.get();
    expect(ws.syncScrollActive.get()).toBe(true);
    expect(flattenLeaves(state.root)).toHaveLength(2);
    // the saved last layout is intact (always mode persists nothing)
    expect(localStorage.getItem(key)).toBe(saved);
  });
});
