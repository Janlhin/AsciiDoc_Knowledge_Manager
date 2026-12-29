import { useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { useApp } from "../AppContext";
import { basename } from "@core/vault";
import { loadRecentVaults, pushRecentVault, removeRecentVault } from "@core/recentVaults";
import { useI18n } from "@core/i18n";
import { PRODUCT } from "@core/product";
import { pluginSafeMode } from "@core/pluginSafeMode";
import { loadObsidianPlugins } from "@compat/obsidian/loader";

const LAST_VAULT_KEY = "geode.lastVaultPath";

function VaultPicker() {
  const app = useApp();
  const t = useI18n();
  return (
    <div className="vault-picker" data-testid="vault-picker">
      <div className="vault-picker-card">
        {/* ADKM: identity strings from the single placeholder source */}
        <h1>{PRODUCT.logo} {PRODUCT.name}</h1>
        <p>{PRODUCT.tagline}</p>
        <button className="btn-accent" onClick={() => void openVaultFlow(app)}>
          {t("app.openVaultButton")}
        </button>
      </div>
    </div>
  );
}

/**
 * R203 (G C1): the vault switcher modal — lists recently-opened vaults; click to reopen one,
 * or open another folder. Local `useState` reflects the recents list (it has no reactive store);
 * removing a row, or a failed switch (a recent path that no longer exists), prunes it from the list.
 * Mirrors the shared modal shell (overlay-click close); Escape→closeModal is global.
 */
function VaultSwitcherModal() {
  const app = useApp();
  const t = useI18n();
  const [vaults, setVaults] = useState<string[]>(() => loadRecentVaults());
  const close = () => app.workspace.closeModal();
  const onOverlayMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) close();
  };
  const open = (path: string) => {
    close();
    void switchToVault(app, path).catch((err) => {
      console.error("[vault] switch failed; forgetting", path, err);
      removeRecentVault(path);
    });
  };
  const forget = (path: string) => {
    removeRecentVault(path);
    setVaults(loadRecentVaults());
  };
  return (
    <div className="modal-overlay" onMouseDown={onOverlayMouseDown} data-testid="vaultswitcher-modal-overlay">
      <div className="modal-panel" role="dialog" aria-label={t("vaultSwitcher.title")} data-testid="vaultswitcher-modal">
        <div className="vaultswitcher-header">{t("vaultSwitcher.title")}</div>
        {vaults.length === 0 ? (
          <p className="vaultswitcher-empty" data-testid="vaultswitcher-empty">
            {t("vaultSwitcher.empty")}
          </p>
        ) : (
          <ul className="vaultswitcher-list">
            {vaults.map((path) => (
              <li key={path} className="vaultswitcher-item" data-testid="vaultswitcher-item">
                <button className="vaultswitcher-open" onClick={() => open(path)} title={path}>
                  <span className="vaultswitcher-name">{basename(path)}</span>
                  <span className="vaultswitcher-path">{path}</span>
                </button>
                <button
                  className="vaultswitcher-remove"
                  data-testid="vaultswitcher-remove"
                  aria-label={t("vaultSwitcher.remove")}
                  onClick={() => forget(path)}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
        <button className="btn-accent vaultswitcher-open-other" data-testid="vaultswitcher-open-other" onClick={() => { close(); void openVaultFlow(app); }}>
          {t("vaultSwitcher.openOther")}
        </button>
      </div>
    </div>
  );
}

async function openVaultFlow(app: ReturnType<typeof useApp>) {
  // #39: the native dialog result is recorded by Rust as the only trusted
  // vault root; the renderer can no longer choose an arbitrary IPC root.
  const picked = await app.vault.adapter.openVaultDialog();
  if (!picked) return;
  await switchToVault(app, picked);
}

/**
 * R203: switch the active vault to an already-known absolute path (no folder dialog) — the body of
 * openVaultFlow, reused by the vault switcher to reopen a recent vault. The exact sequence is
 * load-bearing for data safety; do NOT reorder or drop a step.
 */
async function switchToVault(app: ReturnType<typeof useApp>, picked: string) {
  // Flush pending edits into the OLD vault BEFORE re-pointing the adapter:
  // afterwards relative paths resolve into the new root, and a late save
  // would silently overwrite the new vault's file with old-vault content.
  // (DocumentManager additionally invalidates all handles on vault:changed
  // reason "load" — see DocumentHandle.handleVaultLoad.)
  await app.workspace.flushAll();
  // relative paths from the OLD vault must never anchor the local graph in the
  // new one (same-named files would silently collide)
  app.workspace.lastActiveFile.set(null);
  let root = picked;
  if (app.vault.adapter.kind === "tauri") {
    root = await app.vault.adapter.openVaultRecent(picked);
  }
  app.vault.adapter.setVaultPath(root);
  try {
    localStorage.setItem(LAST_VAULT_KEY, root);
  } catch {
    /* ignore */
  }
  await app.vault.load();
  pushRecentVault(root); // only after a successful load (a bad path throws above)
  // tabs persisted from the previous vault point at files the new vault does
  // not have — close them before plugins reload against the new vault
  app.workspace.closeMissingFileTabs((p) => app.vault.fileExists(p));
  // A10 safe mode: skip both community sources at vault open; builtins still load.
  if (!pluginSafeMode.get()) {
    try {
      await app.plugins.loadExternal(app.vault);
    } catch (err) {
      console.error("[vault] external plugin load failed", err);
    }
    try {
      await loadObsidianPlugins(app, app.vault);
    } catch (err) {
      console.error("[vault] obsidian plugin load failed", err);
    }
  }
}

export { LAST_VAULT_KEY, VaultPicker, VaultSwitcherModal, openVaultFlow };
