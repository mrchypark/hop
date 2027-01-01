mod export;

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tokio::sync::oneshot;
use tokio::time::{timeout_at, Instant};
use uuid::Uuid;

const MAX_PENDING: usize = 32;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const WINDOW_UNAVAILABLE: &str = "Editor window unavailable.";
const EXPIRED: &str = "Editor request timed out. Check the document before retrying.";
const UNKNOWN_REQUEST: &str = "Unknown or expired editor request.";

type Reply = Result<Value, String>;

pub(super) async fn request_editor(
    pending: &PendingRequests,
    tool: &str,
    arguments: Value,
) -> Reply {
    match tool {
        "hop_list_windows" => return pending.windows(),
        "hop_get_document"
        | "hop_new_document"
        | "hop_save"
        | "hop_save_as"
        | "hop_read_text"
        | "hop_insert_text"
        | "hop_undo"
        | "hop_redo"
        | "hop_list_operations"
        | "hop_query"
        | "hop_edit"
        | "hop_batch"
        | "hop_import_document" => {}
        _ => return Err("Unknown editor tool.".into()),
    }

    let label = arguments
        .get("windowLabel")
        .and_then(Value::as_str)
        .filter(|label| is_editor_label(label))
        .ok_or(WINDOW_UNAVAILABLE)?;
    let export = export::Export::from_request(tool, &arguments)?;
    let request = pending.register(label, REQUEST_TIMEOUT)?;
    let deadline = request.deadline;
    request
        .channel
        .send(request.payload(tool, arguments))
        .map_err(|_| "Could not send editor request.")?;
    let reply = request.wait().await?;
    match export {
        Some(output) => timeout_at(deadline, output.repair(reply))
            .await
            .map_err(|_| EXPIRED)?,
        None => Ok(reply),
    }
}

// Mirrors the initial Tauri window and windows::new_editor_window_label.
fn is_editor_label(label: &str) -> bool {
    label == "main"
        || label
            .strip_prefix("main")
            .is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn list_windows(labels: impl Iterator<Item = String>) -> Value {
    let mut labels: Vec<_> = labels.filter(|label| is_editor_label(label)).collect();
    labels.sort_unstable();
    let windows: Vec<_> = labels
        .into_iter()
        .map(|label| json!({"windowLabel": label}))
        .collect();
    json!({ "windows": windows })
}

struct Pending {
    label: String,
    deadline: Instant,
    sender: oneshot::Sender<Reply>,
}

#[derive(Default)]
struct Registry {
    editors: HashMap<String, Channel<Value>>,
    requests: HashMap<Uuid, Pending>,
}

impl Registry {
    fn is_active(&self, label: &str, id: Uuid) -> bool {
        self.requests
            .get(&id)
            .is_some_and(|request| request.label == label && Instant::now() < request.deadline)
    }
}

#[derive(Clone, Default)]
pub(crate) struct PendingRequests(Arc<Mutex<Registry>>);

impl PendingRequests {
    pub(crate) fn is_active(&self, label: &str, id: Uuid) -> bool {
        self.0
            .lock()
            .is_ok_and(|registry| registry.is_active(label, id))
    }

    pub(super) fn connect(&self, label: &str, channel: Channel<Value>) -> Result<(), String> {
        if !is_editor_label(label) {
            return Err(WINDOW_UNAVAILABLE.into());
        }
        let mut registry = self.0.lock().map_err(|_| "Editor bridge unavailable.")?;
        registry
            .requests
            .retain(|_, request| request.label != label);
        let old = registry.editors.insert(label.into(), channel);
        drop(registry);
        drop(old);
        Ok(())
    }

    fn windows(&self) -> Reply {
        let registry = self.0.lock().map_err(|_| "Editor bridge unavailable.")?;
        Ok(list_windows(registry.editors.keys().cloned()))
    }

    fn register(&self, label: &str, timeout: Duration) -> Result<Request<'_>, String> {
        let mut registry = self.0.lock().map_err(|_| "Editor bridge unavailable.")?;
        let channel = registry
            .editors
            .get(label)
            .ok_or(WINDOW_UNAVAILABLE)?
            .clone();
        if registry.requests.len() >= MAX_PENDING {
            return Err("Too many pending editor requests.".into());
        }
        let id = Uuid::new_v4();
        let expires_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "Invalid system clock.")?
            + timeout;
        let deadline = Instant::now() + timeout;
        let (sender, receiver) = oneshot::channel();
        registry.requests.insert(
            id,
            Pending {
                label: label.into(),
                deadline,
                sender,
            },
        );
        Ok(Request {
            channel,
            pending: self,
            id,
            expires_at,
            deadline,
            receiver,
        })
    }

    pub(super) fn complete(
        &self,
        label: &str,
        id: Uuid,
        result: Option<Value>,
        error: Option<String>,
    ) -> Result<(), String> {
        let mut pending = self.0.lock().map_err(|_| "Editor bridge unavailable.")?;
        if !pending.is_active(label, id) {
            return Err(UNKNOWN_REQUEST.into());
        }
        let request = pending.requests.remove(&id).ok_or(UNKNOWN_REQUEST)?;
        drop(pending);
        let reply = match (result, error) {
            (Some(value @ Value::Object(_)), None) => Ok(value),
            (None, Some(message))
                if !message.is_empty()
                    && message.len() <= 256
                    && !message.chars().any(char::is_control) =>
            {
                Err(message)
            }
            _ => Err("Invalid editor response.".into()),
        };
        request
            .sender
            .send(reply)
            .map_err(|_| UNKNOWN_REQUEST.into())
    }

    pub(super) fn window_closed(&self, label: &str) {
        if let Ok(mut pending) = self.0.lock() {
            pending.requests.retain(|_, request| request.label != label);
            let channel = pending.editors.remove(label);
            drop(pending);
            drop(channel);
        }
    }
}

struct Request<'a> {
    channel: Channel<Value>,
    pending: &'a PendingRequests,
    id: Uuid,
    expires_at: Duration,
    deadline: Instant,
    receiver: oneshot::Receiver<Reply>,
}

impl Request<'_> {
    fn payload(&self, tool: &str, arguments: Value) -> Value {
        let mut payload = json!({
            "requestId": self.id,
            "tool": tool,
            "expiresAt": self.expires_at.as_millis(),
        });
        // Move large imports into the envelope instead of cloning their base64 data.
        payload["arguments"] = arguments;
        payload
    }

    async fn wait(mut self) -> Reply {
        timeout_at(self.deadline, &mut self.receiver)
            .await
            .map_err(|_| EXPIRED)?
            .map_err(|_| WINDOW_UNAVAILABLE)?
    }
}

// Also runs on failed emits, timeouts and cancellation by a disconnected client.
impl Drop for Request<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.pending.0.lock() {
            pending.requests.remove(&self.id);
        }
    }
}

#[cfg(test)]
mod tests;
