// @vitest-environment jsdom
/**
 * Shared motion tokens, reduced-motion guards, intensity persistence and
 * automatic low-end downgrade, including three-locale settings copy.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { setLocale, t, type I18nKey } from "@core/i18n";
import * as dictViews from "@core/i18n/dict.views";
import { zhHant } from "@core/i18n/dict.zhHant";
import {
  DEFAULT_MOTION_INTENSITY,
  LOW_END_CORE_LIMIT,
  MOTION_DURATION_MS,
  MOTION_EASE,
  MOTION_PHYSICS,
  applyMotionSettings,
  effectiveMotionIntensity,
  isLowEndMotionDevice,
  isMotionDowngraded,
  motionCssVariables,
  motionDampingRatio,
  motionIntensity,
  reducedMotion,
  resolveMotionIntensity,
  setMotionEnvironment,
  setMotionIntensity,
  watchReducedMotion,
} from "@core/motion";
import { Store } from "@core/store";
import { requestSettingsSection } from "@core/settingsNav";
import { buildSettingsSearchIndex, searchSettingsEntries } from "@features/settings/settingsSearch";
import { SettingsModal } from "@features/settings/SettingsModal";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");
const motionScss = read("../src/styles/motion.scss");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NEW_KEYS: readonly I18nKey[] = [
  "settings.motionIntensity",
  "settings.motionIntensityDesc",
  "settings.motionIntensityOff",
  "settings.motionIntensityRestricted",
  "settings.motionIntensityExpressive",
  "settings.motionDowngradeHint",
  "settings.motionReducedHint",
];

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let mediaListeners: Array<() => void> = [];
let mediaMatches = false;
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

function installMatchMedia(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      media: query,
      get matches() {
        return query.includes("prefers-reduced-motion") ? mediaMatches : false;
      },
      addEventListener: (_type: string, cb: () => void) => {
        mediaListeners.push(cb);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        mediaListeners = mediaListeners.filter((entry) => entry !== cb);
      },
    }),
  });
}

function flipReducedMotion(next: boolean): void {
  mediaMatches = next;
  for (const cb of [...mediaListeners]) cb();
}

beforeEach(() => {
  localStorage.clear();
  mediaListeners = [];
  mediaMatches = false;
  installMatchMedia();
  setLocale("en");
  setMotionEnvironment({});
  reducedMotion.set(false);
  setMotionIntensity(DEFAULT_MOTION_INTENSITY);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  requestSettingsSection("");
  localStorage.clear();
  setMotionEnvironment({});
  reducedMotion.set(false);
  setMotionIntensity(DEFAULT_MOTION_INTENSITY);
  if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
  else delete (window as { matchMedia?: unknown }).matchMedia;
  vi.unstubAllGlobals();
});

describe("motion tokens and CSS variable parity", () => {
  it("defines ordered duration presets and a critically damped spring approximation", () => {
    expect(MOTION_DURATION_MS.instant).toBe(0);
    expect(MOTION_DURATION_MS.fast).toBeGreaterThan(MOTION_DURATION_MS.instant);
    expect(MOTION_DURATION_MS.normal).toBeGreaterThan(MOTION_DURATION_MS.fast);
    expect(MOTION_DURATION_MS.expressive).toBeGreaterThan(MOTION_DURATION_MS.normal);
    expect(MOTION_EASE.standard).toMatch(/^cubic-bezier\(/);
    expect(MOTION_EASE.decelerate).toMatch(/^cubic-bezier\(/);
    expect(MOTION_EASE.spring).toMatch(/^cubic-bezier\(/);
    expect(MOTION_PHYSICS.damping).toBeCloseTo(
      2 * Math.sqrt(MOTION_PHYSICS.stiffness * MOTION_PHYSICS.mass),
      0,
    );
    expect(motionDampingRatio()).toBeGreaterThan(0.95);
    expect(motionDampingRatio()).toBeLessThan(1.05);
  });

  it("generates the exact custom properties declared in motion.scss", () => {
    const vars = motionCssVariables();
    expect(Object.keys(vars)).toHaveLength(8);
    const rootBlock = motionScss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    const declared = new Map<string, string>();
    for (const match of rootBlock.matchAll(/(--motion-[a-z-]+):\s*([^;]+);/g)) {
      if (match[1] && match[2]) declared.set(match[1], match[2].trim());
    }
    expect([...declared.keys()].sort()).toEqual(Object.keys(vars).sort());
    for (const [name, value] of Object.entries(vars)) {
      expect(declared.get(name), name).toBe(value);
    }
  });

  it("animates only transform and opacity inside keyframes", () => {
    const blocks = motionScss.matchAll(/@keyframes\s+[\w-]+\s*\{([\s\S]*?)\n\}/g);
    const found = [...blocks];
    expect(found.length).toBeGreaterThanOrEqual(3);
    for (const block of found) {
      const properties = [...(block[1] ?? "").matchAll(/^\s{2,4}([a-z-]+):/gm)].map((m) => m[1]);
      expect(properties.length).toBeGreaterThan(0);
      for (const property of properties) {
        expect(["opacity", "transform"]).toContain(property);
      }
    }
  });
});

describe("global reduced-motion guard", () => {
  it("disables transitions and keyframes in CSS and installs a runtime listener", () => {
    expect(motionScss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(motionScss).toContain("animation: none !important");
    expect(motionScss).toContain("transition: none !important");
    const mainSource = read("../src/main.tsx");
    expect(mainSource).toContain('import "./styles/motion.scss"');
    expect(mainSource).toContain("initMotionSettings(");
    const gpuSource = read("../src/features/graph/gpu/GpuGraphView.tsx");
    expect(gpuSource).toContain("useStore(reducedMotion)");
    expect(gpuSource).toContain("reducedMotionRef");

    const stop = watchReducedMotion();
    expect(reducedMotion.get()).toBe(false);
    expect(document.documentElement.getAttribute("data-motion-intensity")).toBe("expressive");
    expect(document.documentElement.getAttribute("data-motion-reduced")).toBe("false");

    flipReducedMotion(true);
    expect(reducedMotion.get()).toBe(true);
    expect(document.documentElement.getAttribute("data-motion-intensity")).toBe("off");
    expect(document.documentElement.getAttribute("data-motion-reduced")).toBe("true");

    flipReducedMotion(false);
    expect(reducedMotion.get()).toBe(false);
    expect(document.documentElement.getAttribute("data-motion-reduced")).toBe("false");
    stop();
    mediaMatches = true;
    expect(reducedMotion.get()).toBe(false);
  });
});

describe("motion intensity persistence and low-end downgrade", () => {
  it("defaults to expressive and persists explicit choices", async () => {
    vi.resetModules();
    const fresh = await import("@core/motion");
    expect(fresh.motionIntensity.get()).toBe("expressive");
    expect(fresh.effectiveMotionIntensity()).toBe("expressive");

    fresh.setMotionIntensity("off");
    expect(localStorage.getItem("geode.motionIntensity")).toBe("off");
    expect(fresh.effectiveMotionIntensity()).toBe("off");

    vi.resetModules();
    const reloaded = await import("@core/motion");
    expect(reloaded.motionIntensity.get()).toBe("off");
    expect(reloaded.effectiveMotionIntensity()).toBe("off");
  });

  it("falls back to expressive on invalid stored values", async () => {
    localStorage.setItem("geode.motionIntensity", "invalid");
    vi.resetModules();
    const fresh = await import("@core/motion");
    expect(fresh.motionIntensity.get()).toBe("expressive");
  });

  it("auto-downgrades expressive on low-core or lowest-tier devices with a visible state", () => {
    expect(LOW_END_CORE_LIMIT).toBe(4);
    expect(isLowEndMotionDevice({ cores: 4 })).toBe(true);
    expect(isLowEndMotionDevice({ cores: 3 })).toBe(true);
    expect(isLowEndMotionDevice({ cores: 8, gpuTier: "C" })).toBe(true);
    expect(isLowEndMotionDevice({ cores: 8, gpuTier: "A" })).toBe(false);
    expect(resolveMotionIntensity("expressive", { cores: 4 })).toBe("restricted");
    expect(resolveMotionIntensity("off", { cores: 4 })).toBe("off");

    setMotionEnvironment({ cores: 4, gpuTier: "C" });
    setMotionIntensity("expressive");
    expect(motionIntensity.get()).toBe("expressive");
    expect(effectiveMotionIntensity()).toBe("restricted");
    expect(isMotionDowngraded()).toBe(true);
    expect(document.documentElement.getAttribute("data-motion-intensity")).toBe("restricted");
    expect(document.documentElement.getAttribute("data-motion-downgraded")).toBe("true");

    setMotionIntensity("off");
    expect(effectiveMotionIntensity()).toBe("off");
    expect(isMotionDowngraded()).toBe(false);

    applyMotionSettings();
    expect(document.documentElement.getAttribute("data-motion-reduced")).toBe("true");
  });
});

describe("three-locale copy and settings surface", () => {
  it("provides en, zh and zh-Hant translations for every new key", () => {
    const en = dictViews.en as Record<string, string>;
    const zh = dictViews.zh as Record<string, string>;
    for (const key of NEW_KEYS) {
      expect(en[key], `${key} en`).toBeTruthy();
      expect(zh[key], `${key} zh`).toBeTruthy();
      expect(zhHant[key], `${key} zh-Hant`).toBeTruthy();
      expect(zhHant[key], `${key} distinct`).not.toBe(en[key]);
    }
    expect(t("settings.motionIntensity")).toBe("Motion intensity");
    setLocale("zh");
    expect(t("settings.motionIntensity")).toBe("动效强度");
    expect(t("settings.motionIntensityOff")).toBe("关闭");
    expect(t("settings.motionIntensityRestricted")).toBe("克制");
    expect(t("settings.motionIntensityExpressive")).toBe("华丽");
    setLocale("zh-Hant");
    expect(t("settings.motionIntensity")).toBe("動效強度");
    expect(t("settings.motionIntensityExpressive")).toBe("華麗");
    expect(t("settings.motionDowngradeHint")).toContain("自動降級");
  });

  it("indexes the control in settings search across locales", () => {
    const entries = buildSettingsSearchIndex();
    const entry = entries.find((e) => e.targetTestId === "settings-motion-intensity");
    expect(entry).toBeDefined();
    expect(entry?.sectionId).toBe("appearance");
    expect(searchSettingsEntries(entries, "motion intensity").some((e) => e.id === entry?.id)).toBe(true);
    expect(searchSettingsEntries(entries, "动效强度").some((e) => e.id === entry?.id)).toBe(true);
    expect(searchSettingsEntries(entries, "動效強度").some((e) => e.id === entry?.id)).toBe(true);
  });

  it("renders the three intensity options and surfaces the downgrade + reduced hints", async () => {
    setMotionEnvironment({ cores: 4 });
    setMotionIntensity("expressive");
    requestSettingsSection("appearance");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const app = {
      plugins: {
        revision: new Store(0),
        settingsSections: new Store([]),
        list: () => [],
        getIssues: () => [],
      },
      workspace: { closeModal: vi.fn(), state: new Store({ theme: "system", fontSize: 16 }) },
      obsidianLoadReport: new Store([]),
      obsidianCss: { state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }) },
    } as never;
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
    });

    const select = host!.querySelector('[data-testid="settings-motion-intensity"]') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    expect(Array.from(select!.options).map((o) => [o.value, o.textContent])).toEqual([
      ["off", "Off"],
      ["restricted", "Restrained"],
      ["expressive", "Expressive"],
    ]);
    expect(host!.querySelector('[data-testid="settings-motion-downgrade-hint"]')?.textContent).toContain(
      "automatically limited to restrained",
    );

    let stopWatch: () => void = () => {};
    act(() => {
      stopWatch = watchReducedMotion();
      flipReducedMotion(true);
    });
    expect(host!.querySelector('[data-testid="settings-motion-reduced-hint"]')?.textContent).toContain(
      "reduced-motion is enabled",
    );

    await act(async () => {
      select!.value = "off";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(localStorage.getItem("geode.motionIntensity")).toBe("off");
    expect(document.documentElement.getAttribute("data-motion-intensity")).toBe("off");
    stopWatch();
  });
});
