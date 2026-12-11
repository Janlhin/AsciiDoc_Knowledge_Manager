//! Native dialogs used as trust anchors: the user answers in the OS window, not
//! in renderer script.

use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// Native yes/no confirmation. Renderer script can request it, but cannot
/// answer it — used to gate secret reads and private LLM endpoints (#39/#42).
pub(crate) fn native_confirm(app: &tauri::AppHandle, title: &str, message: &str) -> bool {
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNo)
        .blocking_show()
}
