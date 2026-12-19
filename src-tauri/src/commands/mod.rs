//! The command surface, split by domain.
//!
//! Every `#[tauri::command]` lives in exactly one of these modules; `main` only
//! assembles state and registers them. They are re-exported wholesale so the
//! handler list and the sibling modules can name each other without long paths.

mod desktop;
mod dialogs;
mod export;
mod git_backup;
mod llm;
mod net;
mod plugins;
mod restore;
mod secret;
mod vault;
mod vault_open;

pub(crate) use desktop::*;
pub(crate) use dialogs::*;
pub(crate) use export::*;
pub(crate) use git_backup::*;
pub(crate) use llm::*;
pub(crate) use net::*;
pub(crate) use plugins::*;
pub(crate) use restore::*;
pub(crate) use secret::*;
pub(crate) use vault::*;
pub(crate) use vault_open::*;

// Shared vocabulary: wire shapes, state stores, path rules, security helpers.
pub(crate) use crate::binary_export;
pub(crate) use crate::dto::*;
pub(crate) use crate::rules::*;
pub(crate) use crate::security;
pub(crate) use crate::security::*;
pub(crate) use crate::store::*;
