//! Shared security gates for the Tauri trust chain (#39/#41/#42).
//!
//! Keep these helpers independent of Tauri so they can be unit-tested without
//! an AppHandle. Any filesystem or network command must go through them.

use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::path::{Component, Path, PathBuf};

/// Strip the Windows verbatim prefix `canonicalize()` adds so that paths
/// returned by IPC and paths compared against a canonical root use the same
/// spelling.
pub fn strip_verbatim(s: &str) -> &str {
    s.trim_start_matches(r"\\?\")
}

/// Stable, path-free category for an I/O error. The renderer still gets to
/// tell "missing" from "denied" from "already exists", without the local
/// absolute path that the OS `io::Error` embeds in its display text.
pub fn io_error_category(e: &std::io::Error) -> &'static str {
    match e.kind() {
        std::io::ErrorKind::NotFound => "not found",
        std::io::ErrorKind::PermissionDenied => "permission denied",
        std::io::ErrorKind::AlreadyExists => "already exists",
        std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidData => "invalid input",
        std::io::ErrorKind::IsADirectory => "is a directory",
        std::io::ErrorKind::NotADirectory => "not a directory",
        _ => "io error",
    }
}

/// Build the IPC-safe error for a filesystem operation on a caller-supplied
/// relative `context`. The full OS error (with any absolute path) is written
/// to the local log only; the wire message keeps the relative context plus the
/// category, so usernames and directory structure do not leave the machine.
pub fn io_error_message(context: &str, e: &std::io::Error) -> String {
    eprintln!("[fs] {context}: {e}");
    format!("{context}: {}", io_error_category(e))
}

/// Platform-independent absolute-path check.
///
/// `Path::is_absolute()` reflects only the HOST platform: on the Linux CI
/// runner `C:/Windows` is a relative path (POSIX roots are `/`), so a gate
/// built solely on it accepts Windows drive paths when compiled on Linux.
/// ADKM ships for Windows, so reject both spellings explicitly and keep the
/// gate identical on every build host.
fn is_absolute_any_platform(rel: &str) -> bool {
    if rel.starts_with('/') || rel.starts_with('\\') {
        return true; // POSIX root / UNC (\\host\share)
    }
    let b = rel.as_bytes();
    // Windows drive letter: "C:/...", "C:\\...", "C:////..." — the separator
    // count is irrelevant for a drive-qualified path.
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// Windows treats `CON`, `PRN`, `AUX`, `NUL` and `COM1`–`COM9` / `LPT1`–`LPT9`
/// as device names even with an appended extension (`NUL.md`), so a note that
/// lands on one can collide with the device and misbehave. On non-Windows hosts
/// the check is a no-op.
#[cfg(windows)]
fn is_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let serial = stem.get(3..).and_then(|s| s.parse::<u8>().ok());
    match stem.get(..3) {
        Some("COM") => serial.is_some_and(|n| (1..=9).contains(&n)),
        Some("LPT") => serial.is_some_and(|n| (1..=9).contains(&n)),
        _ => false,
    }
}

#[cfg(not(windows))]
fn is_reserved_device_name(_name: &str) -> bool {
    false
}

/// Lexical part of the vault gate: reject absolute paths, prefixes, root
/// components and `..`. Returns a relative path with only Normal/CurDir parts.
pub fn lexical_rel(rel: &str) -> Result<PathBuf, String> {
    let path = Path::new(rel);
    if path.as_os_str().is_empty() || is_absolute_any_platform(rel) {
        return Err(format!("illegal vault-relative path: '{rel}'"));
    }
    for comp in path.components() {
        match comp {
            Component::Normal(name) => {
                if is_reserved_device_name(name.to_string_lossy().as_ref()) {
                    return Err(format!("reserved Windows device name: '{rel}'"));
                }
            }
            Component::CurDir => {}
            _ => return Err(format!("illegal path component in '{rel}'")),
        }
    }
    if !path.components().any(|c| matches!(c, Component::Normal(_))) {
        return Err(format!("vault-relative path has no file name: '{rel}'"));
    }
    Ok(path.to_path_buf())
}

/// Resolve a vault-relative path under a CANONICAL root.
///
/// Every existing component is checked with `symlink_metadata` (rejects
/// symlinks and Windows junctions), and the deepest existing ancestor is
/// canonicalized and required to remain under `root`. This closes the
/// `notes -> C:\Users\...` junction escape from #41. A final component that
/// does not exist yet is appended after the ancestor check so create/write
/// paths work normally.
pub fn resolve_under(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel_path = lexical_rel(rel)?;
    let mut cursor = root.to_path_buf();
    // Deepest path component that actually exists. Everything after it is
    // pending creation and is appended to the canonicalized ancestor below.
    let mut existing = root.to_path_buf();
    let mut pending: Vec<std::ffi::OsString> = Vec::new();
    for comp in rel_path.components() {
        let Component::Normal(name) = comp else {
            continue; // CurDir is a no-op after lexical_rel
        };
        let candidate = cursor.join(name);
        match fs::symlink_metadata(&candidate) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("refusing symlink/junction in vault path: '{rel}'"));
                }
                existing = candidate.clone();
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                pending.push(name.to_os_string());
            }
            Err(e) => return Err(io_error_message(&format!("stat {rel}"), &e)),
        }
        cursor = candidate;
    }

    // Canonicalize the deepest existing ancestor to collapse any reparse point
    // we could not see via file_type(), and require it to stay in the vault.
    let live = fs::canonicalize(&existing)
        .map_err(|e| io_error_message(&format!("canonicalize {rel}"), &e))?;
    let live = PathBuf::from(strip_verbatim(&live.to_string_lossy()));
    let root_norm = PathBuf::from(strip_verbatim(&root.to_string_lossy()));
    if !live.starts_with(&root_norm) {
        return Err(format!("path escapes the open vault: '{rel}'"));
    }

    let mut out = live;
    for name in pending {
        out.push(name);
    }
    Ok(out)
}

/// True when an IP is safe for a generic (non-user-approved) outbound request.
/// Loopback, private, link-local, CGNAT, ULA, multicast, reserved and
/// IPv4-mapped-private addresses are all rejected (#42).
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    if o[0] == 0 || o[0] == 10 || o[0] == 127 || o[0] >= 224 {
        return false;
    }
    if o[0] == 169 && o[1] == 254 {
        return false;
    }
    if o[0] == 172 && (16..=31).contains(&o[1]) {
        return false;
    }
    if o[0] == 192 && o[1] == 168 {
        return false;
    }
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        return false;
    }
    if o[0] == 198 && (18..=19).contains(&o[1]) {
        return false;
    }
    if o[0] == 192 && o[1] == 0 && o[2] == 2 {
        return false;
    }
    if o[0] == 192 && o[1] == 0 && o[2] == 0 {
        return false;
    }
    if o[0] == 198 && o[1] == 51 && o[2] == 100 {
        return false;
    }
    if o[0] == 203 && o[1] == 0 && o[2] == 113 {
        return false;
    }
    true
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    let s = ip.segments();
    if ip.is_unspecified() || ip.is_loopback() {
        return false;
    }
    // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
    if (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 || (s[0] & 0xff00) == 0xff00 {
        return false;
    }
    // ::/96 IPv4-compatible (deprecated) also encodes private ranges.
    if s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0 {
        let v4 = Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
        return is_public_v4(v4);
    }
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UrlPolicy {
    /// Generic page/plugin requests: https only, public addresses only.
    Public,
    /// User-approved LLM endpoint: http allowed, private addresses allowed
    /// only after the native confirmation for this exact host.
    LlmApproved,
}

/// Parse and validate a URL against the policy, including DNS results.
/// Every redirect hop calls this again; a hostname that flips to a private
/// address between hops is rejected here and again in the pinned resolver.
pub fn validate_url(url: &str, policy: UrlPolicy) -> Result<(String, String, u16), String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("invalid URL: {e}"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "https" && !(scheme == "http" && policy == UrlPolicy::LlmApproved) {
        return Err(format!(
            "URL scheme '{scheme}' is not allowed ({policy:?}); use https or a user-approved LLM endpoint"
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL has no host".to_string())?
        .to_ascii_lowercase();
    if host.is_empty() {
        return Err("URL has no host".into());
    }
    if policy == UrlPolicy::Public {
        validate_host(&host)?;
    }
    let port = parsed
        .port()
        .unwrap_or(if scheme == "https" { 443 } else { 80 });
    Ok((scheme, host, port))
}

/// Validate a host literal / DNS result set for the public policy.
pub fn validate_host(host: &str) -> Result<(), String> {
    if host_has_blocked_address(host)? {
        return Err(format!("host '{host}' resolves to a blocked address"));
    }
    Ok(())
}

/// True when a literal or any DNS answer is private/loopback/link-local. Used
/// by `llm_stream` to decide whether a native user approval is required.
pub fn host_has_blocked_address(host: &str) -> Result<bool, String> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(!is_public_ip(ip));
    }
    let addrs = (host, 443)
        .to_socket_addrs()
        .map_err(|e| format!("cannot resolve host '{host}': {e}"))?;
    let mut any = false;
    for addr in addrs {
        any = true;
        if !is_public_ip(addr.ip()) {
            return Ok(true);
        }
    }
    if !any {
        return Err(format!("host '{host}' has no addresses"));
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn io_errors_are_categorized_without_paths() {
        use std::io::ErrorKind;
        assert_eq!(
            io_error_category(&std::io::Error::new(ErrorKind::NotFound, "x")),
            "not found"
        );
        assert_eq!(
            io_error_category(&std::io::Error::new(ErrorKind::PermissionDenied, "x")),
            "permission denied"
        );
        assert_eq!(
            io_error_category(&std::io::Error::new(ErrorKind::AlreadyExists, "x")),
            "already exists"
        );
        let msg = io_error_message(
            "read notes/a.md",
            &std::io::Error::new(
                ErrorKind::NotFound,
                "C:\\Users\\Janlhin\\secret.md: not found",
            ),
        );
        assert_eq!(msg, "read notes/a.md: not found");
        assert!(!msg.contains("Janlhin"));
    }

    /// `stat` against a non-NotFound OS error: a component sitting under a
    /// regular file gives ENOTDIR on Unix. The wire message keeps the operation
    /// prefix and the vault-relative path, but never the on-disk absolute path.
    #[cfg(unix)]
    #[test]
    fn stat_failure_message_keeps_rel_and_strips_absolute_path() {
        let base = std::env::temp_dir().join(format!("adkm-sec-stat-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let vault = base.join("vault");
        fs::create_dir_all(&vault).unwrap();
        fs::write(vault.join("notes.md"), "body").unwrap();
        let root = fs::canonicalize(&vault).unwrap();
        let root = PathBuf::from(strip_verbatim(&root.to_string_lossy()));

        let rel = "notes.md/child";
        let err = resolve_under(&root, rel).unwrap_err();

        // Renderer still sees the operation prefix and the vault-relative path.
        assert!(err.starts_with("stat "), "message was: {err}");
        assert!(err.contains(rel), "message was: {err}");
        // ENOTDIR, not NotFound: this proves the non-NotFound stat branch ran.
        assert!(err.ends_with("not a directory"), "message was: {err}");
        assert!(
            !err.contains(base.to_string_lossy().as_ref()),
            "message was: {err}"
        );
        assert!(
            !err.contains(root.join("notes.md").to_string_lossy().as_ref()),
            "message was: {err}"
        );
        fs::remove_dir_all(&base).unwrap();
    }

    /// `canonicalize` against a missing ancestor: the root supplied here does
    /// not exist on disk, so the deepest existing ancestor cannot be
    /// canonicalized. The wire message carries the relative context only.
    #[test]
    fn canonicalize_failure_message_keeps_rel_and_strips_absolute_path() {
        let base = std::env::temp_dir().join(format!("adkm-sec-canon-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("vault"); // never created on disk

        let rel = "notes.md/child";
        let err = resolve_under(&root, rel).unwrap_err();

        assert!(err.starts_with("canonicalize "), "message was: {err}");
        assert!(err.contains(rel), "message was: {err}");
        assert!(
            !err.contains(root.to_string_lossy().as_ref()),
            "message was: {err}"
        );
        assert!(
            !err.contains(base.to_string_lossy().as_ref()),
            "message was: {err}"
        );
    }

    #[test]
    fn lexical_rel_rejects_absolute_and_traversal() {
        assert!(lexical_rel("../secret.txt").is_err());
        assert!(lexical_rel("").is_err());
        assert!(lexical_rel(".").is_err());
        assert!(lexical_rel("C:/Windows").is_err());
        // Reserved Windows device names are refused, with or without extension.
        #[cfg(windows)]
        {
            assert!(lexical_rel("NUL.md").is_err());
            assert!(lexical_rel("con").is_err());
            assert!(lexical_rel("COM1").is_err());
            assert!(lexical_rel("LPT9.txt").is_err());
            assert!(lexical_rel("AUX.doc").is_err());
            // COM10 / LPT10 are not reserved.
            assert!(lexical_rel("com10.md").is_ok());
        }
        assert!(lexical_rel("notes/a.md").is_ok());
        assert!(lexical_rel("C:////Windows////win.ini").is_err());
        assert!(lexical_rel(r"\\server\share\secret.txt").is_err());
        assert!(lexical_rel("/etc/passwd").is_err());
        assert!(lexical_rel("ok/note.md").is_ok());
    }

    #[test]
    fn blocked_addresses_cover_ssrf_ranges() {
        for s in [
            "127.0.0.1",
            "0.0.0.0",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "224.0.0.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_public_ip(s.parse().unwrap()), "{s} must be blocked");
        }
        for s in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
            assert!(is_public_ip(s.parse().unwrap()), "{s} must be allowed");
        }
    }

    #[test]
    fn public_policy_rejects_localhost_and_private_literals() {
        assert!(validate_url("http://127.0.0.1:1420/x", UrlPolicy::Public).is_err());
        assert!(validate_url(
            "https://169.254.169.254/latest/meta-data",
            UrlPolicy::Public
        )
        .is_err());
        assert!(validate_url("http://example.com", UrlPolicy::Public).is_err());
        assert!(validate_url("https://1.1.1.1/", UrlPolicy::Public).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn junction_escape_is_rejected() {
        use std::process::Command;
        let base = std::env::temp_dir().join(format!("adkm-junction-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let vault = base.join("vault");
        let outside = base.join("outside");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let link = vault.join("notes");
        let status = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .status()
            .unwrap();
        if !status.success() {
            let _ = fs::remove_dir_all(&base);
            eprintln!("mklink /J unavailable in this environment — skipping junction case");
            return;
        }
        let root = fs::canonicalize(&vault).unwrap();
        let root = PathBuf::from(strip_verbatim(&root.to_string_lossy()));
        assert!(resolve_under(&root, "notes/secret.txt").is_err());
        let _ = fs::remove_dir(&link);
        fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_rejected() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir().join(format!("adkm-sec-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let vault = base.join("vault");
        let outside = base.join("outside");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "secret").unwrap();
        symlink(&outside, vault.join("notes")).unwrap();
        let root = fs::canonicalize(&vault).unwrap();
        let root = PathBuf::from(strip_verbatim(&root.to_string_lossy()));
        assert!(resolve_under(&root, "notes/secret.txt").is_err());
        assert!(resolve_under(&root, "ok.txt").is_ok());
        fs::remove_dir_all(&base).unwrap();
    }
}
