//! Outbound HTTP for the renderer transport, with the URL policy, the
//! connect-time DNS pin and the redirect re-validation that keep it honest.

use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;

use base64::Engine as _;
use ureq::RequestExt;

use super::*;

/// #42: pin DNS at connection time. ureq resolves again for every redirect /
/// retry, so checking only the initial URL would still allow DNS rebinding.
#[derive(Debug)]
pub(crate) struct GuardedResolver {
    policy: UrlPolicy,
}

impl ureq::unversioned::resolver::Resolver for GuardedResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        use ureq::unversioned::resolver::DefaultResolver;
        let addrs = DefaultResolver::default().resolve(uri, config, timeout)?;
        if self.policy == UrlPolicy::Public {
            for addr in addrs.iter() {
                if !security::is_public_ip(addr.ip()) {
                    return Err(ureq::Error::HostNotFound);
                }
            }
        }
        Ok(addrs)
    }
}

pub(crate) fn guarded_agent(policy: UrlPolicy, timeout_secs: u64) -> ureq::Agent {
    use ureq::unversioned::transport::{Connector, RustlsConnector, TcpConnector};
    let connector = ().chain(TcpConnector::default()).chain(RustlsConnector::default());
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .http_status_as_error(false)
        // Redirects are followed manually, validating EVERY hop (#42).
        .max_redirects(0)
        .build();
    ureq::Agent::with_parts(config, connector, GuardedResolver { policy })
}

pub(crate) const MAX_HTTP_REDIRECTS: usize = 4;

/// Send a request with the URL policy enforced on the initial URL and on every
/// redirect hop. Redirects are manual so a 302 to 127.0.0.1 is rejected.
pub(crate) fn send_guarded(
    url: &str,
    method: &str,
    headers: Option<&HashMap<String, String>>,
    body: Option<&[u8]>,
    policy: UrlPolicy,
) -> CmdResult<ureq::http::Response<ureq::Body>> {
    let agent = guarded_agent(policy, 30);
    let mut current = url::Url::parse(url).map_err(|e| format!("invalid URL: {e}"))?;
    validate_url(current.as_str(), policy)?;
    for _hop in 0..=MAX_HTTP_REDIRECTS {
        let mut request_headers = ureq::http::HeaderMap::new();
        if let Some(headers) = headers {
            for (name, value) in headers {
                let name = ureq::http::HeaderName::try_from(name.as_str())
                    .map_err(|e| format!("invalid header name: {e}"))?;
                let value = ureq::http::HeaderValue::try_from(value.as_str())
                    .map_err(|e| format!("invalid header value: {e}"))?;
                request_headers.insert(name, value);
            }
        }
        let response = match body {
            Some(bytes) => {
                let mut request = ureq::http::Request::builder()
                    .method(method)
                    .uri(current.as_str())
                    .body(bytes)
                    .map_err(|e| format!("invalid request: {e}"))?;
                *request.headers_mut() = request_headers;
                request.with_agent(&agent).run()
            }
            None => {
                let mut request = ureq::http::Request::builder()
                    .method(method)
                    .uri(current.as_str())
                    .body(())
                    .map_err(|e| format!("invalid request: {e}"))?;
                *request.headers_mut() = request_headers;
                request.with_agent(&agent).run()
            }
        }
        .map_err(|e| format!("transport: {e}"))?;

        let code = response.status().as_u16();
        if matches!(code, 301 | 302 | 303 | 307 | 308) {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "redirect without Location header".to_string())?
                .to_owned();
            current = next_redirect(&current, &location, policy)?;
            continue;
        }
        return Ok(response);
    }
    Err(format!("too many redirects (max {MAX_HTTP_REDIRECTS})"))
}

/// Follow one redirect: resolve `location` against the current URL and
/// re-validate the result, so a 302 into loopback or plain http is rejected
/// before it is ever fetched.
pub(crate) fn next_redirect(
    current: &url::Url,
    location: &str,
    policy: UrlPolicy,
) -> CmdResult<url::Url> {
    let next = current
        .join(location)
        .map_err(|e| format!("invalid redirect target: {e}"))?;
    validate_url(next.as_str(), policy)?;
    Ok(next)
}

/// CORS-free HTTP for the frontend, backing the compat layer's `requestUrl`.
/// GET by default, 30s timeout. Generic requests are https + public hosts
/// only; every redirect hop is revalidated (#42). HTTP error statuses (4xx/5xx)
/// are returned as normal responses, not command errors.
#[tauri::command(async)]
pub(crate) fn http_request(req: HttpRequest) -> CmdResult<HttpResponse> {
    let body = match &req.body_base64 {
        Some(b64) => Some(
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("http_request: invalid base64 body: {e}"))?,
        ),
        None => None,
    };
    let method = req.method.as_deref().unwrap_or("GET").to_uppercase();
    // ureq validates headers (no CR/LF) but writes the method into the request
    // line unchecked — reject anything that could smuggle CRLF
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(format!(
            "http_request: invalid HTTP method '{}'",
            method.escape_default()
        ));
    }
    let response = send_guarded(
        &req.url,
        &method,
        req.headers.as_ref(),
        body.as_deref(),
        UrlPolicy::Public,
    )
    .map_err(|e| format!("http_request: {e}"))?;

    // 4xx/5xx are a real response the caller decides what to do with.
    let status = response.status().as_u16();
    let mut headers = HashMap::new();
    let response_headers = response.headers();
    for name in response_headers.keys() {
        // duplicate response headers (e.g. Set-Cookie) join with ", "
        let joined = response_headers
            .get_all(name)
            .iter()
            .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned())
            .collect::<Vec<_>>()
            .join(", ");
        headers.insert(name.as_str().to_owned(), joined);
    }

    let mut bytes: Vec<u8> = Vec::new();
    response
        .into_body()
        .into_reader()
        .take(HTTP_BODY_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("http_request: read body: {e}"))?;
    if bytes.len() as u64 > HTTP_BODY_LIMIT {
        return Err(format!(
            "http_request: response body exceeds the {HTTP_BODY_LIMIT}-byte limit"
        ));
    }

    Ok(HttpResponse {
        status,
        headers,
        body_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
}

/// Redirect handling: a hop is a fresh URL and must pass the same policy as the
/// first one, otherwise a public page can bounce the app into loopback.
#[cfg(test)]
mod redirect_tests {
    use super::*;

    #[test]
    fn redirect_into_loopback_private_or_plain_http_is_rejected() {
        let base = url::Url::parse("https://93.184.216.34/a").unwrap();
        assert!(
            next_redirect(&base, "http://127.0.0.1/x", UrlPolicy::Public).is_err(),
            "plain http hop must be refused by the public policy"
        );
        assert!(
            next_redirect(&base, "https://127.0.0.1/x", UrlPolicy::Public).is_err(),
            "loopback hop"
        );
        assert!(
            next_redirect(&base, "https://10.0.0.5/x", UrlPolicy::Public).is_err(),
            "private hop"
        );
        let ok = next_redirect(&base, "https://93.184.216.34/b", UrlPolicy::Public).unwrap();
        assert_eq!(ok.as_str(), "https://93.184.216.34/b");
    }
}
