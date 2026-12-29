//! Credentials in the OS store, behind a one-time unlock.

use std::sync::atomic::{AtomicBool, Ordering};

use super::*;

/// Keychain namespace for every ADKM secret (Windows Credential Manager target
/// prefix / macOS Keychain service). Stable — changing it orphans stored keys.
pub(crate) const SECRET_SERVICE: &str = "adkm";

/// Maximum length of a secret entry name. Names are short namespace handles
/// such as `llm:openai` or `git-backup:github`; anything longer is not ours.
const MAX_SECRET_NAME_LEN: usize = 128;

/// #39: renderer script cannot be distinguished from "app code" in one
/// webview, so `secret_get` is gated behind a native confirmation that only a
/// human can answer. No silent enumeration of the credential store.
/// Known trade-off (#117): see "Current trust model and known boundaries" in
/// `docs/SECURITY.md` (one unlock lasts for the process lifetime).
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

/// Shared unlock gate: reads, writes and deletes all refuse while the store is
/// locked. Returns a clear error rather than silently skipping the operation.
fn require_unlocked(command: &str) -> Result<(), String> {
    if !SECRETS_UNLOCKED.load(Ordering::Relaxed) {
        return Err(format!(
            "{command}: access is locked; confirm in the native dialog first"
        ));
    }
    Ok(())
}

/// Validate the credential-store entry name. Only ASCII letters, digits and the
/// safe punctuation `. _ - :` are accepted. Whitespace, slashes, backslashes,
/// control characters and non-ASCII are rejected so a renderer command cannot
/// smuggle a path or control character into the `adkm` service namespace.
///
/// Existing legal keys are `llm:<providerId>` and `git-backup:<kind>`, which
/// use the colon as a namespace separator; it stays in the allowlist.
fn validate_secret_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("secret: name must not be empty".into());
    }
    if name.len() > MAX_SECRET_NAME_LEN {
        return Err(format!(
            "secret: name is longer than {MAX_SECRET_NAME_LEN} characters"
        ));
    }
    let invalid = name
        .chars()
        .any(|c| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':')));
    if invalid {
        return Err("secret: name may only contain ASCII letters, digits, and . _ - :".into());
    }
    Ok(())
}

/// Store (or overwrite) a secret in the OS credential store. Values never touch
/// the vault or localStorage: they live in Credential Manager / Keychain.
#[tauri::command(async)]
pub(crate) fn secret_set(app: tauri::AppHandle, name: String, value: String) -> CmdResult<()> {
    require_unlocked("secret_set")?;
    validate_secret_name(&name)?;

    let entry =
        keyring::Entry::new(SECRET_SERVICE, &name).map_err(|e| format!("secret_set: {e}"))?;

    // Overwriting an existing credential needs a second explicit yes in the
    // native dialog; a brand-new entry does not. The renderer cannot answer this
    // dialog on the user's behalf, so a stale or injected script cannot silently
    // replace a stored key.
    if entry.get_password().is_ok() {
        let overwrite = native_confirm(
            &app,
            "Overwrite stored API key",
            &format!("ADKM already has a stored key for \"{name}\". Overwrite it?"),
        );
        if !overwrite {
            return Err("secret_set: overwrite declined by the user".into());
        }
    }

    entry
        .set_password(&value)
        .map_err(|e| format!("secret_set: {e}"))
}

/// Read a secret. A missing entry is `Ok(None)` — not an error, so the caller
/// can distinguish "no key configured" from a real credential-store failure.
#[tauri::command(async)]
pub(crate) fn secret_get(name: String) -> CmdResult<Option<String>> {
    require_unlocked("secret_get")?;
    validate_secret_name(&name)?;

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
pub(crate) fn secret_delete(app: tauri::AppHandle, name: String) -> CmdResult<()> {
    require_unlocked("secret_delete")?;
    validate_secret_name(&name)?;

    let entry =
        keyring::Entry::new(SECRET_SERVICE, &name).map_err(|e| format!("secret_delete: {e}"))?;

    match entry.get_password() {
        Err(keyring::Error::NoEntry) => return Ok(()), // nothing to delete
        Err(e) => return Err(format!("secret_delete: {e}")),
        Ok(_) => {}
    }

    // Deleting a credential is destructive: require a native yes in the dialog,
    // symmetric with the overwrite confirmation on write.
    let confirmed = native_confirm(
        &app,
        "Delete stored API key",
        &format!("Delete the stored key for \"{name}\" from the OS credential store? This cannot be undone."),
    );
    if !confirmed {
        return Err("secret_delete: deletion declined by the user".into());
    }

    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("secret_delete: {e}")),
    }
}

#[cfg(test)]
mod gate_tests {
    use super::*;
    use std::sync::Mutex;

    /// `SECRETS_UNLOCKED` is process-global; serialize tests that toggle it so
    /// parallel test threads cannot observe another test's locked state.
    static GATE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn locked_store_rejects_reads_writes_and_deletes() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        SECRETS_UNLOCKED.store(false, Ordering::Relaxed);
        assert!(require_unlocked("secret_get").is_err());
        assert!(require_unlocked("secret_set").is_err());
        assert!(require_unlocked("secret_delete").is_err());

        unlock_secrets_for_test();
        assert!(require_unlocked("secret_get").is_ok());
        assert!(require_unlocked("secret_set").is_ok());
        assert!(require_unlocked("secret_delete").is_ok());
    }

    #[test]
    fn secret_name_accepts_existing_key_shapes() {
        for valid in [
            "llm:openai",
            "llm:qwen",
            "git-backup:github",
            "git-backup:huggingface",
            "custom.provider-name_1",
            "a.b-c_d:E",
        ] {
            assert!(
                validate_secret_name(valid).is_ok(),
                "{valid:?} must be accepted"
            );
        }
    }

    #[test]
    fn secret_name_rejects_unsafe_chars_and_shapes() {
        for bad in [
            "",
            "   ",
            "with space",
            "a/b",
            "a\\b",
            "a;b",
            "a|b",
            "a&b",
            "../escape",
            "中文键名",
            "tab\tinside",
            "newline\ninside",
        ] {
            assert!(
                validate_secret_name(bad).is_err(),
                "{bad:?} must be rejected"
            );
        }
        let too_long = "a".repeat(MAX_SECRET_NAME_LEN + 1);
        assert!(validate_secret_name(&too_long).is_err());
    }

    /// Read side must mirror set/delete: an unsafe name is rejected by the
    /// validator before any OS keyring lookup happens. The error must be the
    /// validator's own message, not a credential-store resolution failure.
    #[test]
    fn secret_get_rejects_invalid_name_before_keyring_call() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        unlock_secrets_for_test();
        for bad in ["", "   ", "with space", "../x", "a/b", "中文键名"] {
            let err = secret_get(bad.to_string())
                .expect_err("invalid name must be rejected before any keyring call");
            assert!(
                err.starts_with("secret: name"),
                "{bad:?} produced unexpected error: {err}"
            );
        }
    }
}
