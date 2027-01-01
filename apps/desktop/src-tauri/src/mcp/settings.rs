use super::server::{Server, DEFAULT_PORT};
use super::PendingRequests;
use serde::Serialize;
use serde_json::{json, Value};
use std::{env, fs, io, path::PathBuf};
use tauri::{AppHandle, Emitter, Manager};
use tempfile::NamedTempFile;
use tokio::sync::Mutex;

const SETTINGS_CHANGED: &str = "hop-mcp-settings-changed";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum SettingsError {
    InvalidPort,
    PortUnavailable,
    ReadFailed,
    SaveFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Settings {
    enabled: bool,
    running: bool,
    port: Option<u16>,
    error: Option<SettingsError>,
}

struct Controller {
    editors: PendingRequests,
    path: Option<PathBuf>,
    port: Option<u16>,
    enabled: bool,
    server: Option<Server>,
    error: Option<SettingsError>,
}

fn configured_port(value: Result<String, env::VarError>) -> Option<u16> {
    match value {
        Err(env::VarError::NotPresent) => Some(DEFAULT_PORT),
        Ok(value) if value.bytes().all(|byte| byte.is_ascii_digit()) => {
            value.parse().ok().filter(|port| *port > 0)
        }
        _ => None,
    }
}

impl Controller {
    fn restore(
        path: Option<PathBuf>,
        port: Option<u16>,
        fallback: bool,
        editors: PendingRequests,
    ) -> Self {
        let mut state = Self {
            editors,
            path,
            port,
            enabled: false,
            server: None,
            error: None,
        };
        // Never opt in from the environment if the saved choice is unreadable.
        match state.read(fallback) {
            Ok(true) => {
                state.enabled = true;
                state.error = state.enable(false).err();
            }
            Ok(false) => {}
            Err(_) => state.error = Some(SettingsError::ReadFailed),
        }
        state
    }

    fn read(&self, fallback: bool) -> io::Result<bool> {
        let path = self.path.as_ref().ok_or(io::ErrorKind::NotFound)?;
        match fs::read(path) {
            // A derived struct deserializer would also accept a tuple like [true].
            Ok(bytes) => serde_json::from_slice::<Value>(&bytes)?
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or_else(|| io::ErrorKind::InvalidData.into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(fallback),
            Err(e) => Err(e),
        }
    }

    fn write(&self, enabled: bool) -> io::Result<()> {
        let path = self.path.as_ref().ok_or(io::ErrorKind::NotFound)?;
        let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
        fs::create_dir_all(dir)?;
        let file = NamedTempFile::new_in(dir)?;
        serde_json::to_writer(&file, &json!({ "enabled": enabled }))?;
        file.as_file().sync_all()?;
        file.persist(path)?;
        Ok(())
    }

    fn save(&mut self, enabled: bool) -> Result<(), SettingsError> {
        self.write(enabled).map_err(|_| SettingsError::SaveFailed)?;
        self.enabled = enabled;
        Ok(())
    }

    fn enable(&mut self, persist: bool) -> Result<(), SettingsError> {
        let port = self.port.ok_or(SettingsError::InvalidPort)?;
        if self.running() {
            return self.save(true);
        }
        self.server = None;
        let (server, activate) =
            Server::bind(port, self.editors.clone()).map_err(|_| SettingsError::PortUnavailable)?;
        if persist {
            self.save(true)?;
        }
        activate
            .send(())
            .map_err(|_| SettingsError::PortUnavailable)?;
        self.server = Some(server);
        Ok(())
    }

    fn set(&mut self, enabled: bool) -> Settings {
        self.error = if enabled {
            self.enable(true)
        } else {
            // Stop even if the durable preference cannot be changed.
            self.server = None;
            self.save(false)
        }
        .err();
        self.settings()
    }

    fn running(&self) -> bool {
        self.server.as_ref().is_some_and(Server::running)
    }

    fn settings(&self) -> Settings {
        let running = self.running();
        Settings {
            enabled: self.enabled,
            running,
            port: self.port,
            error: if self.server.is_some() && !running {
                Some(SettingsError::PortUnavailable)
            } else {
                self.error
            },
        }
    }
}

pub(super) fn start(app: &AppHandle) {
    let path = app
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join("mcp-settings.json"));
    let state = Controller::restore(
        path,
        configured_port(env::var("HOP_MCP_PORT")),
        env::var("HOP_MCP").as_deref() == Ok("1"),
        app.state::<PendingRequests>().inner().clone(),
    );
    app.manage(Mutex::new(state));
}

pub(crate) fn running(app: &AppHandle) -> bool {
    app.state::<Mutex<Controller>>().blocking_lock().running()
}

#[tauri::command]
pub(crate) async fn get_mcp_settings(app: AppHandle) -> Settings {
    app.state::<Mutex<Controller>>().lock().await.settings()
}

#[tauri::command]
pub(crate) async fn set_mcp_enabled(app: AppHandle, enabled: bool) -> Result<Settings, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Mutex<Controller>>();
        let mut controller = state.blocking_lock();
        let settings = controller.set(enabled);
        // Serialize broadcasts with changes from other windows.
        let _ = app.emit(SETTINGS_CHANGED, settings);
        settings
    })
    .await
    .map_err(|_| "Could not update MCP settings.".into())
}

#[cfg(test)]
mod tests;
