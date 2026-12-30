/**
 * Desktop OS deep-link bridge. Delivers URLs received at launch or while the
 * app is running to the read-only `adkm://` executor. Uses the Tauri core API
 * already bundled with the app, so no extra guest-binding package is needed.
 */
import type { GeodeApp } from "@app/AppContext";
import { handleAdkmUri } from "./obsidianUriHandler";

export const DEEP_LINK_EVENT = "deep-link://new-url";
export const GET_CURRENT_COMMAND = "plugin:deep-link|get_current";

/** Normalize the URL list emitted by the native deep-link plugin. */
export function extractDeepLinkUrls(payload: unknown): string[] {
  if (typeof payload === "string") return [payload];
  if (!Array.isArray(payload)) return [];
  return payload.filter((item): item is string => typeof item === "string");
}

/** OS-inbound URLs are read-only `adkm://` only; write-capable `obsidian://` never reaches this path. */
export function handleOsDeepLinkUrls(app: GeodeApp, urls: readonly string[]): void {
  for (const url of urls) void handleAdkmUri(app, url);
}

/** Subscribe to OS deep links and replay the launch URL once the vault is ready. */
export async function installAppDeepLinkHandler(app: GeodeApp): Promise<void> {
  const [{ listen }, { invoke }] = await Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/core"),
  ]);
  await listen<unknown>(DEEP_LINK_EVENT, (event) => {
    handleOsDeepLinkUrls(app, extractDeepLinkUrls(event.payload));
  });
  const current = await invoke<unknown>(GET_CURRENT_COMMAND).catch(() => null);
  handleOsDeepLinkUrls(app, extractDeepLinkUrls(current));
}
