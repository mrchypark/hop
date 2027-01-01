mod bridge;
mod server;
pub(crate) mod settings;

pub(crate) use bridge::PendingRequests;
use serde_json::Value;
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};
use uuid::Uuid;

// Same limit as the WebView: UTF-8 JSON bytes of the result, not the RPC envelope.
const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
const TOO_LARGE: &str = "Editor response exceeds 16 MiB.";

pub(crate) fn start(app: &AppHandle) {
    settings::start(app);
}

pub(crate) fn window_closed(app: &AppHandle, label: &str) {
    if let Some(pending) = app.try_state::<PendingRequests>() {
        pending.window_closed(label);
    }
}

#[tauri::command]
pub(crate) fn register_mcp_editor(
    window: WebviewWindow,
    channel: Channel<Value>,
) -> Result<(), String> {
    window
        .state::<PendingRequests>()
        .connect(window.label(), channel)
}

#[tauri::command]
pub(crate) fn is_mcp_request_active(window: WebviewWindow, request_id: Uuid) -> bool {
    window
        .state::<PendingRequests>()
        .is_active(window.label(), request_id)
}

#[tauri::command]
pub(crate) fn complete_mcp_request(
    window: WebviewWindow,
    request_id: Uuid,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    // The invoking WebView, never a label supplied in the payload, identifies the sender.
    window
        .state::<PendingRequests>()
        .complete(window.label(), request_id, result, error)
}
