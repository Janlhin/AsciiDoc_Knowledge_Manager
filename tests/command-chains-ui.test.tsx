// @vitest-environment jsdom
/**
 * Issue #398 — manager UI flow: "Manage command chains" → pick commands in
 * order → name → save → bind hotkey / pin like any ordinary command.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { commandChains, registerCommandChainCommands, setCommandChains, chainCommandId } from "@core/commandChains";
import { CommandRegistry } from "@core/commands";
import { loadPinnedCommands, setPinnedCommands } from "@core/commandMru";
import { CommandChainManager } from "@features/settings/settingsSections/CommandChainsSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function setInput(testid: string, value: string) {
  const el = host!.querySelector(`[data-testid="${testid}"]`) as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(testid: string) {
  const el = host!.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement | null;
  expect(el).not.toBeNull();
  await act(async () => el!.click());
}

function harness() {
  const commands = new CommandRegistry();
  const order: string[] = [];
  commands.register({ id: "app:step-a", name: "Alpha step", callback: () => { order.push("a"); } });
  commands.register({ id: "app:step-b", name: "Beta step", callback: async () => { await Promise.resolve(); order.push("b"); } });
  const app = {
    vault: { vaultName: "UiVault" },
    commands,
  } as never;
  const dispose = registerCommandChainCommands(commands);
  return { app, commands, order, dispose };
}

beforeEach(() => {
  localStorage.clear();
  setCommandChains([]);
  document.body.replaceChildren();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  localStorage.clear();
});

describe("command chain manager UI (#398)", () => {
  it("builds a named chain in pick order, binds a hotkey, pins and deletes it", async () => {
    const h = harness();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: h.app }, createElement(CommandChainManager)));
    });

    await setInput("cmdchain-name-input", "Morning routine");
    await setInput("cmdchain-picker-input", "Beta step");
    await click("cmdchain-picker-item");
    await setInput("cmdchain-picker-input", "Alpha step");
    await click("cmdchain-picker-item");
    expect(host.querySelectorAll('[data-testid="cmdchain-step"]')).toHaveLength(2);
    await click("cmdchain-save");

    const chains = commandChains.get();
    expect(chains).toHaveLength(1);
    expect(chains[0]?.name).toBe("Morning routine");
    expect(chains[0]?.commands).toEqual(["app:step-b", "app:step-a"]);
    const id = chainCommandId(chains[0]!.id);
    expect(h.commands.get(id)).toBeDefined();

    // hotkey + pin work like any ordinary command
    await act(async () => h.commands.setHotkeyOverride(id, "Mod+Shift+K"));
    setPinnedCommands("UiVault", [id]);
    expect(loadPinnedCommands("UiVault")).toContain(id);
    const event = {
      key: "K", code: "KeyK", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false,
      isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn(),
    };
    await act(async () => {
      expect(h.commands.handleKeydown(event as never)).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.order).toEqual(["b", "a"]);

    // delete cleans up registration, hotkey override and pin
    await click(`cmdchain-delete-${chains[0]!.id}`);
    expect(commandChains.get()).toEqual([]);
    expect(h.commands.get(id)).toBeUndefined();
    expect(h.commands.hasHotkeyOverride(id)).toBe(false);
    expect(loadPinnedCommands("UiVault")).not.toContain(id);
    await act(async () => h.dispose());
  });

  it("surfaces validation errors and supports editing an existing chain", async () => {
    const h = harness();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: h.app }, createElement(CommandChainManager)));
    });

    await click("cmdchain-save");
    expect(host.querySelector('[data-testid="cmdchain-error"]')?.textContent).toContain("name");

    await setInput("cmdchain-name-input", "Mini");
    await click("cmdchain-save");
    expect(host.querySelector('[data-testid="cmdchain-error"]')?.textContent).toContain("at least one command");

    await setInput("cmdchain-picker-input", "Alpha step");
    await click("cmdchain-picker-item");
    await click("cmdchain-save");
    const chain = commandChains.get()[0]!;
    expect(chain.commands).toEqual(["app:step-a"]);

    await click(`cmdchain-edit-${chain.id}`);
    expect((host.querySelector('[data-testid="cmdchain-name-input"]') as HTMLInputElement).value).toBe("Mini");
    await setInput("cmdchain-name-input", "Mini v2");
    await click("cmdchain-save");
    expect(commandChains.get()[0]?.name).toBe("Mini v2");
    expect(commandChains.get()).toHaveLength(1);
    await act(async () => h.dispose());
  });
});
