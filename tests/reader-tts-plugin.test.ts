// @vitest-environment jsdom
/**
 * Issue #70 — the reading-view read-aloud bar is a real builtin plugin.
 *
 * The feature contributes one palette command (`app:show-tts`), one
 * CORE_PLUGIN_ROWS entry, one BUILTIN_PLUGINS record, and a right-sidebar panel
 * backed by the shared session. Disabling mid-speech hides the panel entry;
 * the session's stop() cancels the in-flight utterance, leaving no dangling
 * speech synthesis.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { t } from "@core/i18n";
import {
  getPluginDescription,
  getPluginName,
  PluginManager,
  type AppHandle,
} from "@core/plugins";
import { ReaderTtsBar } from "@features/readerTts/ReaderTtsBar";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { readerTtsPlugin } from "../src/plugins/reader-tts";
import {
  READER_TTS_PLUGIN_ID,
  isReaderTtsEnabled,
} from "../src/features/readerTts/readerTtsEnabled";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

// React 19 expects this flag when driving createRoot through act() outside a bundler.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function harness() {
  const commands = new CommandRegistry();
  const workspace = { setRightPanel: vi.fn() };
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    documents: {},
    commands,
    workspace,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  return { manager, commands, workspace };
}

beforeEach(() => {
  localStorage.clear();
});

describe("reader-tts plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === READER_TTS_PLUGIN_ID);
    expect(row?.pluginId).toBe(READER_TTS_PLUGIN_ID);
    expect(row?.defaultEnabled).toBe(true);
    expect(BUILTIN_PLUGINS.some((p) => p.id === READER_TTS_PLUGIN_ID)).toBe(true);
    expect(getPluginName(readerTtsPlugin)).not.toBe("settings.corePlugin.readerTts");
    expect(getPluginDescription(readerTtsPlugin)).not.toBe("settings.corePlugin.readerTtsDesc");
  });

  it("follows the manager's enabled flag and registers app:show-tts only while enabled", async () => {
    const h = harness();
    await h.manager.register(readerTtsPlugin, "builtin", { enabled: false });
    expect(h.manager.isEnabled(READER_TTS_PLUGIN_ID)).toBe(false);
    expect(h.commands.list().filter((c) => c.id === "app:show-tts")).toHaveLength(0);

    await h.manager.enable(READER_TTS_PLUGIN_ID);
    expect(h.manager.isEnabled(READER_TTS_PLUGIN_ID)).toBe(true);
    const commands = h.commands.list().filter((c) => c.id === "app:show-tts");
    expect(commands).toHaveLength(1);
    commands[0].callback();
    expect(h.workspace.setRightPanel).toHaveBeenCalledWith("tts");

    h.manager.disable(READER_TTS_PLUGIN_ID);
    expect(h.manager.isEnabled(READER_TTS_PLUGIN_ID)).toBe(false);
    expect(h.commands.list().filter((c) => c.id === "app:show-tts")).toHaveLength(0);

    // Re-enable must not duplicate any registration.
    await h.manager.enable(READER_TTS_PLUGIN_ID);
    expect(h.manager.isEnabled(READER_TTS_PLUGIN_ID)).toBe(true);
    expect(h.commands.list().filter((c) => c.id === "app:show-tts")).toHaveLength(1);
  });

  it("resetToDefaults() restores defaultEnabled=true", async () => {
    const h = harness();
    await h.manager.register(readerTtsPlugin, "builtin", { enabled: false });
    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(READER_TTS_PLUGIN_ID)).toBe(true);

    h.manager.disable(READER_TTS_PLUGIN_ID);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(READER_TTS_PLUGIN_ID)).toBe(true);
  });

  it("the gate delegates to the plugin manager and defaults to enabled", () => {
    const enabled = { isEnabled: vi.fn(() => true) };
    expect(isReaderTtsEnabled(enabled)).toBe(true);
    expect(enabled.isEnabled).toHaveBeenCalledWith(READER_TTS_PLUGIN_ID);

    const disabled = { isEnabled: vi.fn(() => false) };
    expect(isReaderTtsEnabled(disabled)).toBe(false);
    expect(isReaderTtsEnabled(undefined)).toBe(true);
  });

  it("localizes the plugin row name and description", () => {
    expect(t("settings.corePlugin.readerTts")).not.toBe("settings.corePlugin.readerTts");
    expect(t("settings.corePlugin.readerTtsDesc")).not.toBe("settings.corePlugin.readerTtsDesc");
  });

  it("keeps the id in one feature module and registers the TTS panel in the shell", () => {
    const app = read("../src/app/App.tsx");
    const ribbon = read("../src/app/Ribbon.tsx");
    expect(app).toContain("READER_TTS_PLUGIN_ID");
    expect(app).toContain('effectiveRight === "tts"');
    expect(app).toContain("readerTtsSession.setEnabled(");
    expect(ribbon).toMatch(/rightPanelAvailable\("tts"\)[\s\S]*?testid="ribbon-tts"/);
    expect(ribbon).toContain('toggleRightRibbonPanel("tts", ws, effectiveRight, workspace)');
    const feature = read("../src/features/readerTts/readerTtsEnabled.ts");
    expect(feature).toContain(`"${READER_TTS_PLUGIN_ID}"`);
    const commands = read("../src/features/readerTts/readerTtsCommands.ts");
    expect(commands).toContain('id: "app:show-tts"');
    const pane = read("../src/features/editor/EditorPane.tsx");
    expect(pane).toContain("isReaderTtsEnabled(app.plugins)");
    expect(pane).toContain("readerTtsSession.attach(");
    expect(pane).not.toContain("<ReaderTtsBar");
  });
});

describe("reader-tts bar gate cleanup (issue #70)", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let cancel: ReturnType<typeof vi.fn>;
  let speak: ReturnType<typeof vi.fn>;
  let setEnabled: ((on: boolean) => void) | null = null;

  beforeEach(() => {
    cancel = vi.fn();
    speak = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        getVoices: () => [{ voiceURI: "v", name: "Voice", lang: "en-US", default: true }],
        addEventListener: () => {},
        removeEventListener: () => {},
        speak,
        cancel,
        pause: () => {},
      },
    });
    Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
      configurable: true,
      value: class {
        text: string;
        lang = "en-US";
        rate = 1;
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        constructor(text: string) {
          this.text = text;
        }
      },
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    setEnabled = null;
  });

  it("unmounts the bar on disable and cancels the in-flight utterance", async () => {
    const content = document.createElement("div");
    content.innerHTML = "<h1>标题一</h1><p>正文内容</p>";
    const contentRef = { current: content };
    const scrollerRef = { current: document.createElement("div") };

    function GatedBar() {
      const [enabled, setOn] = useState(true);
      setEnabled = setOn;
      return enabled
        ? createElement(ReaderTtsBar, { scrollerRef, contentRef, docPath: "note.md", contentKey: "k" })
        : null;
    }

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(GatedBar));
    });

    expect(host!.querySelector('[data-testid="reader-tts-bar"]')).not.toBeNull();

    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="reader-tts-play"]')!.click();
    });
    expect(speak).toHaveBeenCalled();

    // Disable the plugin mid-speech: the bar unmounts and its controller
    // dispose() cancels the synthesizer — no dangling utterance.
    const cancelsBeforeDisable = cancel.mock.calls.length;
    act(() => setEnabled?.(false));
    expect(host!.querySelector('[data-testid="reader-tts-bar"]')).toBeNull();
    expect(cancel.mock.calls.length).toBeGreaterThan(cancelsBeforeDisable);
  });
});
