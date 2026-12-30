// @vitest-environment jsdom
/**
 * ADKM deep-link behavior: URI payloads, path confinement, inbound compatibility,
 * desktop protocol registration, context-menu action and three-way UI wording.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { setLocale, t, type I18nKey } from "@core/i18n";
import * as dictPanels from "@core/i18n/dict.panels";
import * as dictViews from "@core/i18n/dict.views";
import { zhHant } from "@core/i18n/dict.zhHant";
import {
  ADKM_URI_SCHEME,
  buildAdkmOpenUri,
  buildOpenUri,
  isAppUri,
  isSafeVaultRelativePath,
  parseAdkmUri,
  parseAppUri,
  parseObsidianUri,
} from "@core/obsidianUri";
import { Store } from "@core/store";
import { Explorer } from "@features/explorer/Explorer";
import { extractDeepLinkUrls, handleOsDeepLinkUrls } from "@features/editor/appDeepLink";
import {
  handleAdkmUri,
  handleAppUri,
  handleObsidianUri,
} from "@features/editor/obsidianUriHandler";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(initialFiles: string[]) {
  const files = new Set(initialFiles);
  const opened: Array<{ path: string; subpath?: string }> = [];
  const revealed: Array<{ path: string; from: number; to: number }> = [];
  const created: string[] = [];
  const searched: string[] = [];
  const app = {
    vault: {
      vaultName: "My Vault",
      fileExists: (path: string) => files.has(path),
      create: vi.fn(async (path: string, _content: string) => {
        created.push(path);
        files.add(path);
      }),
      modify: vi.fn(async () => {}),
    },
    workspace: {
      getActiveFile: () => null,
      openFile: (path: string) => opened.push({ path }),
      requestReveal: (path: string, from: number, to: number) => revealed.push({ path, from, to }),
      requestSearch: (query: string) => searched.push(query),
    },
    metadata: {
      resolveLink: (target: string) => (files.has(target) ? target : null),
      resolveSubpath: () => ({ from: 0, to: 3 }),
      revision: new Store(0),
    },
  };
  return { app: app as never, opened, revealed, created, searched, create: app.vault.create };
}

describe("ADKM URI payload and parser", () => {
  it("builds adkm://open with the full relative path including .adoc / .md / attachment extensions", () => {
    expect(buildAdkmOpenUri("My Vault", "docs/guide.adoc")).toBe(
      "adkm://open?vault=My%20Vault&file=docs%2Fguide.adoc",
    );
    expect(buildAdkmOpenUri("V", "notes/Hello World.md")).toBe(
      "adkm://open?vault=V&file=notes%2FHello%20World.md",
    );
    expect(buildAdkmOpenUri("V", "assets/diagram.png")).toContain("file=assets%2Fdiagram.png");
  });

  it("round-trips the exact path through parseAdkmUri and keeps the legacy obsidian builder", () => {
    for (const path of ["guide.adoc", "a/b/spec.adoc", "note.md", "data/表 格.csv"]) {
      const uri = buildAdkmOpenUri("Vault", path);
      const action = parseAdkmUri(uri);
      expect(action?.kind).toBe("open");
      expect((action as { file?: string }).file).toBe(path);
      expect((action as { vault?: string }).vault).toBe("Vault");
    }
    expect(buildOpenUri("Vault", "note.md")).toBe("obsidian://open?vault=Vault&file=note");
  });

  it("accepts only the open action on adkm:// (read-only, no write actions)", () => {
    expect(parseAdkmUri("adkm://new?file=x.md")).toBeNull();
    expect(parseAdkmUri("adkm://search?query=x")).toBeNull();
    expect(parseAdkmUri("adkm://unknown?x=1")).toBeNull();
    expect(parseAdkmUri("obsidian://open?file=x.adoc")).toBeNull();
    expect(parseAdkmUri("not a uri")).toBeNull();
    expect(ADKM_URI_SCHEME).toBe("adkm");
  });

  it.each([
    "../outside.adoc",
    "..\\outside.adoc",
    "a/../../b.adoc",
    "a\\..\\b.adoc",
    "/etc/passwd",
    "\\Windows\\win.ini",
    "C:/Windows/win.ini",
    "a/b\u0000.adoc",
  ])("rejects out-of-vault path in adkm:// URI: %s", (bad) => {
    expect(isSafeVaultRelativePath(bad)).toBe(false);
    expect(parseAdkmUri(`adkm://open?file=${encodeURIComponent(bad)}`)).toBeNull();
    expect(parseAdkmUri(`adkm://open?path=${encodeURIComponent(bad)}`)).toBeNull();
  });

  it("recognizes both app schemes and preserves obsidian:// inbound parsing", () => {
    expect(isAppUri("adkm://open?file=a.adoc")).toBe(true);
    expect(isAppUri("ADKM://open?file=a.adoc")).toBe(true);
    expect(isAppUri("obsidian://open?file=a.adoc")).toBe(true);
    expect(isAppUri("https://example.com")).toBe(false);

    expect(parseAppUri("adkm://open?file=a.adoc")).toEqual({
      kind: "open", vault: undefined, file: "a.adoc", path: undefined, heading: undefined, block: undefined,
    });
    expect(parseObsidianUri("obsidian://open?file=a.adoc&heading=Intro")?.kind).toBe("open");
    expect(parseObsidianUri("obsidian://new?name=Note")?.kind).toBe("new");
    expect(parseObsidianUri("obsidian://search?query=term")).toEqual({
      kind: "search", vault: undefined, query: "term",
    });
    expect(parseObsidianUri("obsidian://custom?a=1")).toEqual({
      kind: "unknown", action: "custom", params: { a: "1" },
    });
  });

  it("normalizes deep-link event payloads", () => {
    expect(extractDeepLinkUrls(["adkm://open?file=a.adoc"])).toEqual(["adkm://open?file=a.adoc"]);
    expect(extractDeepLinkUrls("adkm://open?file=a.adoc")).toEqual(["adkm://open?file=a.adoc"]);
    expect(extractDeepLinkUrls([null, 42, "obsidian://open?file=b.md"])).toEqual([
      "obsidian://open?file=b.md",
    ]);
    expect(extractDeepLinkUrls(null)).toEqual([]);
  });
});

describe("inbound URI executor", () => {
  it("opens an existing .adoc file from adkm:// without writing to the vault", async () => {
    const { app, opened, created } = makeApp(["docs/guide.adoc"]);
    const handled = await handleAdkmUri(app, buildAdkmOpenUri("Other Vault", "docs/guide.adoc"));
    expect(handled).toBe(true);
    expect(opened).toEqual([{ path: "docs/guide.adoc" }]);
    expect(created).toEqual([]);
  });

  it("rejects traversal, missing targets and non-open actions on adkm://", async () => {
    const { app, opened, created } = makeApp(["docs/guide.adoc"]);
    expect(await handleAdkmUri(app, "adkm://open?file=..%2Fsecret.adoc")).toBe(false);
    expect(await handleAdkmUri(app, "adkm://open?file=missing.adoc")).toBe(false);
    expect(await handleAdkmUri(app, "adkm://new?file=created.adoc")).toBe(false);
    expect(await handleAppUri(app, "https://example.com")).toBe(false);
    expect(opened).toEqual([]);
    expect(created).toEqual([]);
  });

  it("routes adkm:// and obsidian:// through the shared dispatcher", async () => {
    const { app, opened, searched } = makeApp(["docs/guide.adoc", "note.md"]);
    expect(await handleAppUri(app, "adkm://open?file=docs/guide.adoc")).toBe(true);
    expect(await handleAppUri(app, "obsidian://open?file=note.md")).toBe(true);
    expect(await handleObsidianUri(app, "obsidian://search?query=hello")).toBe(true);
    expect(opened.map((o) => o.path)).toEqual(["docs/guide.adoc", "note.md"]);
    expect(searched).toEqual(["hello"]);
  });

  it("keeps obsidian://new compatibility while still rejecting unsafe paths", async () => {
    const { app, created } = makeApp([]);
    expect(await handleObsidianUri(app, "obsidian://new?name=Inbox")).toBe(true);
    expect(created).toEqual(["Inbox.md"]);
    expect(await handleObsidianUri(app, "obsidian://new?file=../escape.md")).toBe(false);
    expect(created).toEqual(["Inbox.md"]);
  });

  it("accepts only adkm:// on the OS inbound path and rejects obsidian://new and other write URIs", () => {
    const { app, opened, created, searched } = makeApp(["docs/guide.adoc"]);
    handleOsDeepLinkUrls(app, [
      buildAdkmOpenUri("My Vault", "docs/guide.adoc"),
      "obsidian://new?name=Injected",
      "obsidian://new?file=docs%2Fevil.md&content=pwned",
      "obsidian://open?file=docs/guide.adoc",
      "obsidian://search?query=hello",
      "adkm://new?file=created.adoc",
      "https://example.com",
    ]);
    expect(opened).toEqual([{ path: "docs/guide.adoc" }]);
    expect(created).toEqual([]);
    expect(searched).toEqual([]);
  });
});

describe("desktop protocol registration", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const conf = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")) as {
    plugins?: Record<string, { desktop?: { schemes?: string[] } }>;
  };
  const capabilities = JSON.parse(
    readFileSync(join(root, "src-tauri/capabilities/default.json"), "utf8"),
  ) as { permissions?: string[] };
  const cargo = readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8");
  const mainRs = readFileSync(join(root, "src-tauri/src/main.rs"), "utf8");

  it("declares adkm as a desktop deep-link scheme", () => {
    expect(conf.plugins?.["deep-link"]?.desktop?.schemes).toContain("adkm");
  });

  it("wires the native plugin and guards scheme registration behind an is_registered check", () => {
    expect(cargo).toContain('tauri-plugin-deep-link = "2"');
    expect(mainRs).toContain("tauri_plugin_deep_link::init()");
    expect(mainRs).toContain("is_registered(ADKM_SCHEME)");
    expect(mainRs).toContain("should_register_adkm_scheme");
    expect(mainRs).toContain("register_all()");
    expect(capabilities.permissions).toContain("deep-link:default");
  });
});

describe("file explorer context menu and three-way wording", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let clipboardWrite: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: class {
        observe(): void {}
        disconnect(): void {}
      },
      configurable: true,
    });
    HTMLElement.prototype.scrollIntoView = () => {};
    clipboardWrite = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardWrite },
      configurable: true,
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    document.querySelector(".link-update-notice")?.remove();
    localStorage.clear();
  });

  function renderExplorer() {
    const tree = {
      kind: "folder", path: "", name: "Vault",
      children: [
        { kind: "file", path: "docs/guide.adoc", name: "guide.adoc", basename: "guide", extension: "adoc" },
      ],
    };
    const app = {
      vault: {
        vaultName: "Demo Vault",
        tree: new Store(tree),
      },
      workspace: {
        state: new Store({
          root: { kind: "leaf", id: "pane", tabs: [], activeTabId: "" },
          activePaneId: "pane",
        } as never),
        revealInExplorer: new Store<string | null>(null),
        explorerFileAction: new Store<unknown>(null),
      },
      metadata: { revision: new Store(0), getParseError: () => undefined },
      plugins: { collectFileMenu: () => [], collectFilesMenu: () => [] },
    } as never;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(AppContext.Provider, { value: app }, createElement(Explorer))));
    return host;
  }

  it("shows the ADKM link action with the new testid and copies the full .adoc path", async () => {
    setLocale("en");
    const el = renderExplorer();
    const row = el.querySelector('[data-testid="explorer-item"]') as HTMLElement;
    expect(row).not.toBeNull();
    act(() => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(el.querySelector('[data-testid="explorerctx-copy-obsidian-url"]')).toBeNull();
    const btn = el.querySelector('[data-testid="explorerctx-copy-adkm-url"]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toBe("Copy ADKM link");
    await act(async () => {
      btn!.click();
    });
    expect(clipboardWrite).toHaveBeenCalledWith(
      "adkm://open?vault=Demo%20Vault&file=docs%2Fguide.adoc",
    );
    expect(document.querySelector('[data-testid="link-update-notice"]')?.textContent).toBe(
      "ADKM link copied to clipboard",
    );
  });

  it("keeps en / zh / zh-Hant dictionaries aligned for the ADKM link labels", () => {
    const en = dictPanels.en as Record<string, string>;
    const zh = dictPanels.zh as Record<string, string>;
    expect(en["explorer.copyObsidianUrl"]).toBeUndefined();
    expect(en["explorer.copiedUrl"]).toBeUndefined();
    expect(en["explorer.copyAdkmUrl"]).toBe("Copy ADKM link");
    expect(zh["explorer.copyAdkmUrl"]).toBe("复制 ADKM 链接");
    expect(zhHant["explorer.copyAdkmUrl"]).toBe("複製 ADKM 連結");
    expect(en["explorer.copiedAdkmUrl"]).toBe("ADKM link copied to clipboard");
    expect(zh["explorer.copiedAdkmUrl"]).toBe("已复制 ADKM 链接到剪贴板");
    expect(zhHant["explorer.copiedAdkmUrl"]).toBe("已複製 ADKM 連結到剪貼簿");

    expect((dictViews.en as Record<string, string>)["settings.uriLinksEnabledDesc"]).toContain("adkm://");
    expect((dictViews.zh as Record<string, string>)["settings.uriLinksEnabledDesc"]).toContain("adkm://");
    expect(zhHant["settings.uriLinksEnabledDesc"]).toContain("adkm://");
    expect(typeof t("explorer.copyAdkmUrl" as I18nKey)).toBe("string");
  });
});
