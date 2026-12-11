//! Wire shapes shared with the renderer.
//!
//! These are the serde contracts: field names here are what the frontend sees,
//! so renaming one is a breaking change even though nothing in Rust complains.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Node {
    File {
        path: String,
        name: String,
        basename: String,
        extension: String,
        /// ms epoch — birthtime (falls back to mtime where the FS has no created()).
        ctime: f64,
        /// ms epoch — last modified.
        mtime: f64,
        /// bytes on disk.
        size: f64,
    },
    Folder {
        path: String,
        name: String,
        children: Vec<Node>,
    },
}

#[derive(Serialize)]
pub(crate) struct PluginFile {
    pub(crate) name: String,
    pub(crate) content: String,
}

/// An installed Obsidian community plugin under `<vault>/.obsidian/plugins/<dir>/`.
/// Mirrors `ObsidianPluginSource` in src/core/vault.ts (serde camelCase).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ObsidianPluginSource {
    pub(crate) dir: String,
    pub(crate) manifest_json: String,
    pub(crate) main_js: String,
    pub(crate) styles_css: Option<String>,
    pub(crate) data_json: Option<String>,
}

/// A directory entry under `<vault>/.obsidian/<path>`.
/// Mirrors `ConfigDirEntry` in src/core/vault.ts (serde camelCase).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfigDirEntry {
    pub(crate) name: String,
    pub(crate) is_dir: bool,
}

/// Max bytes accepted from an `http_request` response body (anti-abuse cap).
pub(crate) const HTTP_BODY_LIMIT: u64 = 10 * 1024 * 1024;

/// HTTP request from the frontend transport (src/core/net.ts, serde camelCase).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HttpRequest {
    pub(crate) url: String,
    pub(crate) method: Option<String>,
    pub(crate) headers: Option<HashMap<String, String>>,
    pub(crate) body_base64: Option<String>,
}

/// HTTP response back to the frontend (serde camelCase).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HttpResponse {
    pub(crate) status: u16,
    pub(crate) headers: HashMap<String, String>,
    pub(crate) body_base64: String,
}

/// Frontend `llm_stream` payload (serde camelCase).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LlmStreamRequest {
    pub(crate) request_id: String,
    pub(crate) url: String,
    pub(crate) headers: HashMap<String, String>,
    pub(crate) body_text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LlmChunkPayload {
    pub(crate) request_id: String,
    /// Raw `data:` payload from the SSE frame (JSON for OpenAI-compatible APIs).
    pub(crate) data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LlmDonePayload {
    pub(crate) request_id: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LlmErrorPayload {
    pub(crate) request_id: String,
    pub(crate) message: String,
}

/// Cap on a single streamed response body (anti-abuse, mirrors HTTP_BODY_LIMIT).
pub(crate) const LLM_STREAM_LIMIT: usize = 4 * 1024 * 1024;
