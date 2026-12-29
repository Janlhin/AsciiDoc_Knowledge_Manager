//! Credentials in the OS store, behind a timed unlock gate.

use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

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
///
/// The gate is time-bounded: `None` is locked, `Some(last_activity)` records
/// the last unlock or successful secret access. Expiry is cleared lazily by
/// the shared gate check (no background timer), so all accesses see the same
/// 15-minute idle rule; closing the main window also relocks immediately.
pub(crate) static SECRETS_UNLOCKED: Mutex<Option<Instant>> = Mutex::new(None);

/// Maximum idle time between secret accesses before the gate relocks.
pub(crate) const SECRET_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Poisoning is always fail-closed: recovering a poisoned mutex resets the
/// state to locked rather than trusting a possibly stale unlocked timestamp.
/// Clearing the poison flag afterwards lets a later native confirmation unlock
/// again, while any access before that remains locked.
fn unlock_state() -> MutexGuard<'static, Option<Instant>> {
    SECRETS_UNLOCKED.lock().unwrap_or_else(|poisoned| {
        let mut state = poisoned.into_inner();
        *state = None;
        SECRETS_UNLOCKED.clear_poison();
        state
    })
}

/// Reset the unlock gate. Called on main-window close and by tests.
pub(crate) fn lock_secrets() {
    *unlock_state() = None;
}

/// Only closing the main window relocks stored keys; auxiliary windows (such
/// as `adoc-*` preview windows) must not end an active unlock session.
pub(crate) fn lock_secrets_on_window_close(window_label: &str) {
    if window_label == "main" {
        lock_secrets();
    }
}

fn unlock_secrets_at(now: Instant) {
    *unlock_state() = Some(now);
}

/// Atomically check the idle window at `now` before extending it. Expired
/// state is cleared instead of refreshed, so a slow native dialog cannot
/// revive an unlock that already timed out.
fn touch_activity_at(now: Instant, timeout: Duration) -> bool {
    let mut state = unlock_state();
    match *state {
        Some(last_activity) if now.saturating_duration_since(last_activity) < timeout => {
            *state = Some(now);
            true
        }
        Some(_) => {
            *state = None;
            false
        }
        None => false,
    }
}

fn locked_error(command: &str) -> String {
    format!("{command}: access is locked; confirm in the native dialog first")
}

fn touch_after_success(command: &str) -> Result<(), String> {
    touch_after_success_at(command, Instant::now(), SECRET_IDLE_TIMEOUT)
}

fn touch_after_success_at(command: &str, now: Instant, timeout: Duration) -> Result<(), String> {
    if touch_activity_at(now, timeout) {
        Ok(())
    } else {
        Err(locked_error(command))
    }
}

/// Check the gate at an explicit instant and timeout, clearing expired state
/// lazily so the next access has to go through `secret_unlock` again. There is
/// no background timer; every access shares this same check.
fn is_unlocked_at(now: Instant, timeout: Duration) -> bool {
    let mut state = unlock_state();
    match *state {
        Some(last_activity) if now.saturating_duration_since(last_activity) < timeout => true,
        Some(_) => {
            *state = None;
            false
        }
        None => false,
    }
}

#[tauri::command(async)]
pub(crate) fn secret_is_unlocked() -> bool {
    is_unlocked_at(Instant::now(), SECRET_IDLE_TIMEOUT)
}

#[tauri::command(async)]
pub(crate) fn secret_unlock(app: tauri::AppHandle) -> bool {
    let ok = native_confirm(
        &app,
        "Access stored API keys",
        "ADKM is asking to read API keys from the OS credential store. Only allow this if you triggered an AI action yourself.",
    );
    if ok {
        unlock_secrets_at(Instant::now());
    }
    ok
}

/// Test-only shortcut: the real gate always requires a native dialog answer.
#[cfg(test)]
pub(crate) fn unlock_secrets_for_test() {
    unlock_secrets_at(Instant::now());
}

/// Shared unlock gate: reads, writes and deletes all refuse while the store is
/// locked, including after idle expiry. Passing the gate does not extend the
/// idle window; only a successful operation does.
fn require_unlocked(command: &str) -> Result<(), String> {
    require_unlocked_at(command, Instant::now(), SECRET_IDLE_TIMEOUT)
}

fn require_unlocked_at(command: &str, now: Instant, timeout: Duration) -> Result<(), String> {
    if !is_unlocked_at(now, timeout) {
        return Err(locked_error(command));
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
        .map_err(|e| format!("secret_set: {e}"))?;
    touch_after_success("secret_set")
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
        Ok(value) => {
            touch_after_success("secret_get")?;
            Ok(Some(value))
        }
        Err(keyring::Error::NoEntry) => {
            touch_after_success("secret_get")?;
            Ok(None)
        }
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
        Err(keyring::Error::NoEntry) => {
            touch_after_success("secret_delete")?;
            return Ok(()); // nothing to delete
        }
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
        Ok(()) => touch_after_success("secret_delete"),
        Err(keyring::Error::NoEntry) => touch_after_success("secret_delete"),
        Err(e) => Err(format!("secret_delete: {e}")),
    }
}

#[cfg(test)]
mod gate_tests {
    use super::*;

    /// `SECRETS_UNLOCKED` is process-global; serialize tests that toggle it so
    /// parallel test threads cannot observe another test's locked state.
    static GATE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn locked_store_rejects_reads_writes_and_deletes() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        lock_secrets();
        assert!(!secret_is_unlocked());
        assert!(require_unlocked("secret_get").is_err());
        assert!(require_unlocked("secret_set").is_err());
        assert!(require_unlocked("secret_delete").is_err());
        lock_secrets();
    }

    #[test]
    fn unlocked_gate_accepts_read_write_and_delete_operations() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        lock_secrets();
        let t0 = Instant::now();
        unlock_secrets_at(t0);
        assert!(secret_is_unlocked());
        for command in ["secret_get", "secret_set", "secret_delete"] {
            assert!(
                require_unlocked_at(command, t0 + Duration::from_secs(1), SECRET_IDLE_TIMEOUT)
                    .is_ok(),
                "{command} should pass while unlocked"
            );
        }
        lock_secrets();
    }

    #[test]
    fn idle_timeout_relocks_automatically() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        lock_secrets();
        let t0 = Instant::now();
        unlock_secrets_at(t0);
        assert!(is_unlocked_at(
            t0 + SECRET_IDLE_TIMEOUT - Duration::from_secs(1),
            SECRET_IDLE_TIMEOUT
        ));

        let expired = t0 + SECRET_IDLE_TIMEOUT;
        assert!(!is_unlocked_at(expired, SECRET_IDLE_TIMEOUT));
        assert!(
            unlock_state().is_none(),
            "expired gate must clear its state"
        );
        assert!(!secret_is_unlocked());

        // The shared command gate also relocks on expiry instead of only
        // reporting locked while leaving the timestamp behind.
        unlock_secrets_at(t0);
        assert!(require_unlocked_at("secret_get", expired, SECRET_IDLE_TIMEOUT).is_err());
        assert!(unlock_state().is_none());
        assert!(require_unlocked("secret_set").is_err());
        lock_secrets();
    }

    #[test]
    fn successful_activity_refresh_extends_unlock_window() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        lock_secrets();
        let t0 = Instant::now();
        unlock_secrets_at(t0);

        // Passing the gate alone must not extend the window; only a successful
        // operation refreshes the timestamp.
        let just_before_expiry = t0 + SECRET_IDLE_TIMEOUT - Duration::from_secs(1);
        assert!(require_unlocked_at("secret_get", just_before_expiry, SECRET_IDLE_TIMEOUT).is_ok());
        assert_eq!(*unlock_state(), Some(t0));
        assert!(touch_activity_at(just_before_expiry, SECRET_IDLE_TIMEOUT));
        assert_eq!(*unlock_state(), Some(just_before_expiry));

        let extended = just_before_expiry + SECRET_IDLE_TIMEOUT - Duration::from_secs(1);
        assert!(require_unlocked_at("secret_set", extended, SECRET_IDLE_TIMEOUT).is_ok());
        assert!(touch_activity_at(extended, SECRET_IDLE_TIMEOUT));
        assert_eq!(*unlock_state(), Some(extended));

        let expired = extended + SECRET_IDLE_TIMEOUT;
        assert!(require_unlocked_at("secret_delete", expired, SECRET_IDLE_TIMEOUT).is_err());
        assert!(unlock_state().is_none());
        lock_secrets();
    }

    #[test]
    fn slow_confirm_dialog_cannot_revive_expired_unlock() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        lock_secrets();
        let t0 = Instant::now();
        unlock_secrets_at(t0);

        // Gate passes when the native confirm dialog opens.
        assert!(require_unlocked_at(
            "secret_set",
            t0 + Duration::from_secs(1),
            SECRET_IDLE_TIMEOUT
        )
        .is_ok());
        assert_eq!(*unlock_state(), Some(t0));

        // The dialog stays open past the idle window: post-operation refresh
        // must clear the expired state and require a fresh unlock.
        let after_dialog = t0 + SECRET_IDLE_TIMEOUT + Duration::from_secs(1);
        for command in ["secret_set", "secret_delete"] {
            unlock_secrets_at(t0);
            let err =
                touch_after_success_at(command, after_dialog, SECRET_IDLE_TIMEOUT).unwrap_err();
            assert!(err.contains("locked"), "{command}: unexpected error: {err}");
            assert!(unlock_state().is_none());
            assert!(require_unlocked(command).is_err());
        }
        lock_secrets();
    }

    #[test]
    fn main_window_close_relocks_but_auxiliary_windows_do_not() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        lock_secrets();
        unlock_secrets_for_test();

        lock_secrets_on_window_close("adoc-note-1");
        assert!(
            secret_is_unlocked(),
            "auxiliary window close must not relock"
        );
        assert!(require_unlocked("secret_get").is_ok());

        lock_secrets_on_window_close("main");
        assert!(!secret_is_unlocked(), "main window close must relock");
        assert!(require_unlocked("secret_get").is_err());
        lock_secrets();
    }

    #[test]
    fn lock_secrets_resets_gate() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        unlock_secrets_for_test();
        assert!(secret_is_unlocked());
        lock_secrets();
        assert!(unlock_state().is_none());
        assert!(!secret_is_unlocked());
        assert!(require_unlocked("secret_set").is_err());
    }

    #[test]
    fn poisoned_unlock_state_recovers_as_locked() {
        let _guard = GATE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // Poison while unlocked: recovery must still fail closed to locked.
        unlock_secrets_for_test();
        assert!(secret_is_unlocked());

        let _ = std::panic::catch_unwind(|| {
            let _poison = SECRETS_UNLOCKED.lock().unwrap();
            panic!("poison the unlock state");
        });
        assert!(SECRETS_UNLOCKED.is_poisoned());
        assert!(unlock_state().is_none());
        assert!(!secret_is_unlocked());
        assert!(require_unlocked("secret_get").is_err());
        assert!(require_unlocked("secret_set").is_err());
        assert!(require_unlocked("secret_delete").is_err());

        unlock_secrets_for_test();
        assert!(secret_is_unlocked());
        lock_secrets();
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
