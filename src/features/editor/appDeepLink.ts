/**
 * Desktop OS deep-link bridge. Delivers URLs received at launch or while the
 * app is running to the shared URI executor. Uses the Tauri core API already
 * bundled with the app, so no extra guest-binding package is needed.
 */
import type { GeodeApp } from "@app/AppContext";
import { handleAppUri } from "./obsidianUriHandler";

export const DEEP_LINK_EVENT = "deep-link://new-url";
export const GET_CURRENT_COMMAND = "plugin:deep-link|get_current";

/** Normalize the URL list emitted by the native deep-link plugin. */
export function extractDeepLinkUrls(payload: unknown): string[] {
  if (typeof payload === "string") return [payload];
  if (!Array.isArray(payload)) return [];
  return payload.filter((item): item is string => typeof item === "string");
}

/** Subscribe to OS deep links and replay the launch URL once the vault is ready. */
export async function installAppDeepLinkHandler(app: GeodeApp): Promise<void> {
  const [{ listen }, { invoke }] = await Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/core"),
  ]);
  await listen<unknown>(DEEP_LINK_EVENT, (event) => {
    for (const url of extractDeepLinkUrls(event.payload)) void handleAppUri(app, url);
  });
  const current = await invoke<unknown>(GET_CURRENT_COMMAND).catch(() => null);
  for (const url of extractDeepLinkUrls(current)) void handleAppUri(app, url);
}
