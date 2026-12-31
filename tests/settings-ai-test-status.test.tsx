// @vitest-environment jsdom
/**
 * Issue #445 — AI connection test status must interpolate model replies and
 * error messages literally, never as `String.replace` substitution patterns
 * (`$&`, `$'`, `` $` ``, `$$`).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@core/i18n";
import type { LlmProvider } from "@core/llm/types";

const mock = vi.hoisted(() => ({
  testProvider: vi.fn(),
  listSecretNames: vi.fn(() => [] as string[]),
  secretExists: vi.fn(async () => false),
  secretSet: vi.fn(async () => {}),
  secretDelete: vi.fn(async () => {}),
}));
vi.mock("@core/llm/client", () => ({ testProvider: mock.testProvider }));
vi.mock("@core/llm/secrets", () => ({
  listSecretNames: mock.listSecretNames,
  secretExists: mock.secretExists,
  secretSet: mock.secretSet,
  secretDelete: mock.secretDelete,
}));
import { ProviderEditor } from "../src/features/settings/settingsSections/AiAndAuditSections";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROVIDER: LlmProvider = {
  id: "ollama",
  label: "Ollama",
  baseUrl: "http://localhost:11434/v1",
  model: "llama3.1",
  secretName: "",
  temperature: 0.7,
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function renderEditor(): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(ProviderEditor, { provider: PROVIDER }));
  });
}

async function clickTest(): Promise<void> {
  const btn = host?.querySelector('[data-testid="settings-ai-test"]');
  if (!(btn instanceof HTMLButtonElement)) throw new Error("missing settings-ai-test");
  await act(async () => {
    btn.click();
    await Promise.resolve();
  });
}

function statusText(): string {
  const el = host?.querySelector('[data-testid="settings-ai-status"]');
  if (!(el instanceof HTMLElement)) throw new Error("missing settings-ai-status");
  return el.textContent ?? "";
}

beforeEach(() => {
  setLocale("en");
  mock.testProvider.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
});

describe("AI connection test status interpolation (issue #445)", () => {
  it("renders replacement-pattern characters in the model reply literally", async () => {
    const reply = "OK $& $' $` $$";
    mock.testProvider.mockResolvedValueOnce({ reply });
    await renderEditor();
    await clickTest();
    expect(statusText()).toBe(t("settings.aiTestOk", { reply }));
    expect(statusText()).toContain(reply);
    expect(statusText()).not.toContain("{reply}");
  });

  it("renders replacement-pattern characters in the error message literally", async () => {
    const message = "HTTP 500: bad $& $' $$";
    mock.testProvider.mockRejectedValueOnce(new Error(message));
    await renderEditor();
    await clickTest();
    expect(statusText()).toBe(t("settings.aiTestFail", { message }));
    expect(statusText()).toContain(message);
    expect(statusText()).not.toContain("{message}");
  });

  it("keeps literal reply wording in the zh locale too", async () => {
    setLocale("zh");
    const reply = "收到 $& $' $$";
    mock.testProvider.mockResolvedValueOnce({ reply });
    await renderEditor();
    await clickTest();
    expect(statusText()).toBe(t("settings.aiTestOk", { reply }));
    expect(statusText()).not.toContain("{reply}");
  });
});
