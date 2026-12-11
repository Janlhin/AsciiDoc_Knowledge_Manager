//! Credentials in the OS store, behind a one-time unlock.

use std::sync::atomic::{AtomicBool, Ordering};

use super::*;

/// Keychain namespace for every ADKM secret (Windows Credential Manager target
/// prefix / macOS Keychain service). Stable — changing it orphans stored keys.
pub(crate) const SECRET_SERVICE: &str = "adkm";

/// #39: renderer script cannot be distinguished from "app code" in one
/// webview, so `secret_get` is gated behind a native confirmation that only a
/// human can answer. No silent enumeration of the credential store.
pub(crate) static SECRETS_UNLOCKED: AtomicBool = AtomicBool::new(false);

#[tauri::command(async)]
pub(crate) fn secret_is_unlocked() -> bool {
    SECRETS_UNLOCKED.load(Ordering::Relaxed)
}

#[tauri::command(async)]
pub(crate) fn secret_unlock(app: tauri::AppHandle) -> bool {
    let ok = native_confirm(
        &app,
        "Access stored API keys",
        "ADKM is asking to read API keys from the OS credential store. Only allow this if you triggered an AI action yourself.",
    );
    if ok {
        SECRETS_UNLOCKED.store(true, Ordering::Relaxed);
    }
    ok
}

/// Test-only shortcut: the real gate always requires a native dialog answer.
#[cfg(test)]
pub(crate) fn unlock_secrets_for_test() {
    SECRETS_UNLOCKED.store(true, Ordering::Relaxed);
}

/// Store (or overwrite) a secret in the OS credential store. Values never touch
/// the vault or localStorage: they live in Credential Manager / Keychain.
#[tauri::command(async)]
pub(crate) fn secret_set(name: String, value: String) -> CmdResult<()> {
    if name.trim().is_empty() {
        return Err("secret_set: name must not be empty".into());
    }
    keyring::Entry::new(SECRET_SERVICE, &name)
        .map_err(|e| format!("secret_set: {e}"))?
        .set_password(&value)
        .map_err(|e| format!("secret_set: {e}"))
}

/// Read a secret. A missing entry is `Ok(None)` — not an error, so the caller
/// can distinguish "no key configured" from a real credential-store failure.
#[tauri::command(async)]
pub(crate) fn secret_get(name: String) -> CmdResult<Option<String>> {
    if !SECRETS_UNLOCKED.load(Ordering::Relaxed) {
        return Err("secret_get: access is locked; confirm in the native dialog first".into());
    }
    let entry =
        keyring::Entry::new(SECRET_SERVICE, &name).map_err(|e| format!("secret_get: {e}"))?;
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("secret_get: {e}")),
    }
}

/// Delete a secret. Missing entries are a no-op (idempotent).
#[tauri::command(async)]
pub(crate) fn secret_delete(name: String) -> CmdResult<()> {
    let entry =
        keyring::Entry::new(SECRET_SERVICE, &name).map_err(|e| format!("secret_delete: {e}"))?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("secret_delete: {e}")),
    }
}
