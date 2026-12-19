//! OpenAI-compatible streaming: one SSE read loop per request, deltas emitted as
//! events, cancellation polled per line.

use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{Emitter, Manager};
use ureq::RequestExt;

use super::*;

/// Start an SSE request and return immediately. Deltas are pushed as
/// `llm:chunk` events; termination is exactly one `llm:done` or `llm:error`,
/// all keyed by `requestId` so concurrent panels cannot cross-talk.
#[tauri::command(async)]
pub(crate) fn llm_stream(
    app: tauri::AppHandle,
    state: tauri::State<'_, LlmCancels>,
    req: LlmStreamRequest,
) -> CmdResult<()> {
    let (scheme, host, port) =
        validate_url(&req.url, UrlPolicy::LlmApproved).map_err(|e| format!("llm_stream: {e}"))?;
    if scheme != "http" && scheme != "https" {
        return Err(format!("llm_stream: unsupported scheme '{scheme}'"));
    }
    // The approval key is host *and* port: approving `host:8080` must not
    // silently grant a different port on the same host. A persisted bare host
    // (granted before this change) still matches every port, for compatibility.
    let approval_key = format!("{host}:{port}");
    // A private/local LLM endpoint is fine only after the user approves this
    // exact host in a native dialog (#42). The approval is persisted in app
    // data, never in localStorage where renderer script could forge it.
    //
    // Read a snapshot here and write the approval back through the single
    // writer after the dialog returns: the dialog can stay open for seconds and
    // the trusted-vault lock must never be held across it.
    let approved = load_security_state(&app)?
        .llm_hosts
        .iter()
        .any(|h| h == &approval_key || h == &host);
    let blocked = security::host_has_blocked_address(&host)?;
    // A public host is still pinned to public DNS answers at connect time:
    // without this, a rebinding to 127.0.0.1 would bypass the approval gate.
    let policy = if blocked {
        if !approved {
            let message = format!(
                "ADKM wants to send an AI request to {scheme}://{host}:{port}, which is on localhost or a private network. Allow this endpoint?"
            );
            if !native_confirm(&app, "Approve LLM endpoint", &message) {
                return Err(format!(
                    "llm_stream: endpoint '{approval_key}' was not approved"
                ));
            }
            // Re-read and merge: another command may have written meanwhile, and
            // that grant must survive this one.
            let approved_key = approval_key.clone();
            update_security_state(&app, |saved| {
                if !saved
                    .llm_hosts
                    .iter()
                    .any(|h| h == &approved_key || h == &host)
                {
                    saved.llm_hosts.push(approved_key.clone());
                }
                Ok(())
            })?;
        }
        UrlPolicy::LlmApproved
    } else {
        UrlPolicy::Public
    };
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut map = state
            .0
            .lock()
            .map_err(|_| "llm_stream: cancel registry poisoned".to_string())?;
        map.insert(req.request_id.clone(), flag.clone());
    }
    std::thread::spawn(move || {
        let outcome = run_llm_stream(&app, &req, &flag, policy);
        let id = req.request_id.clone();
        match outcome {
            Ok(()) => {
                let _ = app.emit(
                    "llm:done",
                    LlmDonePayload {
                        request_id: id.clone(),
                    },
                );
            }
            Err(message) => {
                let _ = app.emit(
                    "llm:error",
                    LlmErrorPayload {
                        request_id: id.clone(),
                        message,
                    },
                );
            }
        }
        if let Some(state) = app.try_state::<LlmCancels>() {
            if let Ok(mut map) = state.0.lock() {
                map.remove(&id);
            }
        }
    });
    Ok(())
}

pub(crate) fn run_llm_stream(
    app: &tauri::AppHandle,
    req: &LlmStreamRequest,
    flag: &AtomicBool,
    policy: UrlPolicy,
) -> CmdResult<()> {
    // Guarded resolver re-checks DNS on every connection; no automatic
    // redirects (an SSE stream must not be redirected into private networks).
    let agent = guarded_agent(policy, 180);
    let mut request = ureq::http::Request::builder()
        .method("POST")
        .uri(req.url.as_str())
        .body(req.body_text.as_str())
        .map_err(|e| format!("llm: invalid request: {e}"))?;
    for (key, value) in &req.headers {
        let name = ureq::http::HeaderName::try_from(key.as_str())
            .map_err(|e| format!("llm: invalid header name: {e}"))?;
        let value = ureq::http::HeaderValue::try_from(value.as_str())
            .map_err(|e| format!("llm: invalid header value: {e}"))?;
        request.headers_mut().insert(name, value);
    }
    let mut response = request
        .with_agent(&agent)
        .run()
        .map_err(|e| format!("transport: {e}"))?;
    let code = response.status().as_u16();
    if (400..600).contains(&code) {
        // Surface the provider's JSON error text: "401 invalid api key" is
        // what the user needs to see, not a bare status code.
        let body = response.body_mut().read_to_string().unwrap_or_default();
        let body: String = body.chars().take(800).collect();
        return Err(format!("HTTP {code}: {body}"));
    }
    let mut reader = BufReader::new(response.into_body().into_reader());
    let mut line = String::new();
    let mut total = 0usize;
    loop {
        if flag.load(Ordering::Relaxed) {
            return Ok(());
        }
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| format!("read: {e}"))?;
        if read == 0 {
            return Ok(());
        }
        total += read;
        if total > LLM_STREAM_LIMIT {
            return Err("response exceeded 4 MB".into());
        }
        // Only `data:` frames carry deltas; `event:` / `id:` / `retry:` /
        // comment lines are ignored. Parsing JSON stays on the TS side so the
        // Rust layer remains provider-agnostic.
        let Some(data) = sse_data_payload(&line) else {
            continue;
        };
        if data == "[DONE]" {
            return Ok(());
        }
        app.emit(
            "llm:chunk",
            LlmChunkPayload {
                request_id: req.request_id.clone(),
                data: data.to_string(),
            },
        )
        .map_err(|e| format!("emit: {e}"))?;
    }
}

/// Payload of one SSE `data:` line, or None for other frames / empty payloads.
/// Split out so the frame contract is unit-testable without a network.
pub(crate) fn sse_data_payload(line: &str) -> Option<&str> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    let data = trimmed.strip_prefix("data:")?;
    let data = data.trim_start();
    if data.is_empty() {
        return None;
    }
    Some(data)
}

/// Ask an in-flight stream to stop. Unknown ids are ignored (the stream may
/// have finished between the click and the IPC arrival).
#[tauri::command]
pub(crate) fn llm_cancel(state: tauri::State<'_, LlmCancels>, request_id: String) {
    if let Ok(map) = state.0.lock() {
        if let Some(flag) = map.get(&request_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod ai_tests {
    use super::*;

    #[test]
    fn sse_frames() {
        assert_eq!(sse_data_payload("data: {\"x\":1}\n"), Some("{\"x\":1}"));
        assert_eq!(sse_data_payload("data:{\"x\":1}\r\n"), Some("{\"x\":1}"));
        assert_eq!(sse_data_payload("data:[DONE]"), Some("[DONE]"));
        assert_eq!(sse_data_payload("event: message"), None);
        assert_eq!(sse_data_payload(": keep-alive"), None);
        assert_eq!(sse_data_payload("data:   "), None);
    }

    /// Writes to the real OS credential store, then removes what it created.
    /// Ignored by default (a headless CI runner may have no store); run with:
    ///   cargo test -- --ignored
    ///
    /// Talks to the keyring directly, not through the command gate: the
    /// unlock/name/confirm layer is covered in `secret::gate_tests`, and the
    /// command functions need a native AppHandle a unit test cannot build.
    #[test]
    #[ignore = "writes to the OS credential store"]
    fn credential_store_roundtrip() {
        unlock_secrets_for_test();
        // Second name mirrors the real `defaultSecretName()` shape (`llm:<id>`),
        // which contains a colon — prove the store accepts it.
        for name in [
            "adkm-selftest-roundtrip".to_string(),
            "llm:selftest".to_string(),
        ] {
            let entry = keyring::Entry::new(SECRET_SERVICE, &name).expect("entry");
            entry.set_password("value-1").expect("set");
            assert_eq!(entry.get_password().expect("get"), "value-1");
            entry.set_password("value-2").expect("overwrite");
            assert_eq!(entry.get_password().expect("get overwritten"), "value-2");
            entry.delete_credential().expect("delete");
            assert!(matches!(entry.get_password(), Err(keyring::Error::NoEntry)));
            entry.delete_credential().expect("delete is idempotent");
        }
    }
}
