use super::*;
use serde_json::json;
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::Path;

fn reserve() -> TcpListener {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap()
}

fn free_port() -> u16 {
    reserve().local_addr().unwrap().port()
}

fn restore(path: &Path, port: u16, fallback: bool) -> Controller {
    Controller::restore(
        Some(path.to_owned()),
        Some(port),
        fallback,
        PendingRequests::default(),
    )
}

#[test]
fn defaults_off_and_restores_both_choices_over_environment() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("data/mcp-settings.json");
    let port = free_port();
    let mut state = restore(&path, port, false);
    let off = state.settings();
    assert_eq!(
        serde_json::to_value(off).unwrap(),
        json!({
            "enabled":false, "running":false, "port":port, "error":null
        })
    );
    assert!(!path.exists());
    let on = state.set(true);
    assert_eq!(
        on,
        Settings {
            enabled: true,
            running: true,
            ..off
        }
    );
    assert_eq!(state.set(true), on);
    drop(state);

    let mut state = restore(&path, port, false);
    assert_eq!(state.settings(), on);
    assert_eq!(state.set(false), off);
    drop(state);
    assert_eq!(restore(&path, port, true).settings(), off);
}

#[test]
fn fallback_is_not_saved_until_explicitly_selected() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings");
    let mut state = restore(&path, free_port(), true);
    assert!(state.running());
    assert!(!path.exists());
    assert!(state.set(true).running);
    assert!(path.is_file());
}

#[test]
fn busy_port_does_not_persist_new_opt_in_and_existing_choice_can_retry() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings");
    let busy = reserve();
    let port = busy.local_addr().unwrap().port();
    let mut state = restore(&path, port, false);
    let failed = state.set(true);
    assert_eq!(
        serde_json::to_value(failed).unwrap(),
        json!({
            "enabled":false, "running":false, "port":port, "error":"portUnavailable"
        })
    );
    assert_eq!(state.settings(), failed);
    assert!(!path.exists());

    fs::write(&path, r#"{"enabled":true}"#).unwrap();
    let mut restored = restore(&path, port, false);
    assert_eq!(
        restored.settings(),
        Settings {
            enabled: true,
            ..failed
        }
    );
    drop(busy);
    let retry = restored.set(true);
    assert!(retry.running);
    assert_eq!(retry.error, None);
}

#[test]
fn invalid_or_unreadable_settings_never_fall_back_to_enabled() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings");
    for bytes in [
        "",
        "{}",
        "[true]",
        "true",
        r#"{"enabled":"true"}"#,
        r#"{"enabled":1}"#,
        "not json",
    ] {
        fs::write(&path, bytes).unwrap();
        let status = restore(&path, free_port(), true).settings();
        assert!(!status.running && !status.enabled);
        assert_eq!(status.error, Some(SettingsError::ReadFailed));
    }
    let state = Controller::restore(None, Some(free_port()), true, PendingRequests::default());
    assert_eq!(state.settings().error, Some(SettingsError::ReadFailed));
    assert!(!state.running());
}

#[test]
fn failed_save_never_starts_or_leaves_a_listener() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings");
    let port = free_port();
    let mut state = restore(&path, port, false);
    fs::create_dir(&path).unwrap();
    let failed = state.set(true);
    assert_eq!(failed.error, Some(SettingsError::SaveFailed));
    assert!(!failed.running && !failed.enabled);
    assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port)).is_err());

    fs::remove_dir(&path).unwrap();
    assert!(state.set(true).running);
    fs::rename(&path, dir.path().join("saved")).unwrap();
    fs::create_dir(&path).unwrap();
    let failed = state.set(false);
    assert_eq!(failed.error, Some(SettingsError::SaveFailed));
    assert!(failed.enabled && !failed.running);
    assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port)).is_err());
    fs::remove_dir(&path).unwrap();
    assert_eq!(state.set(false).error, None);
    assert!(!restore(&path, port, true).settings().enabled);
}

#[test]
fn only_valid_decimal_ports_are_accepted() {
    assert_eq!(configured_port(Err(env::VarError::NotPresent)), Some(32145));
    assert_eq!(configured_port(Ok("65535".into())), Some(65535));
    for invalid in ["", "0", "65536", " 123", "+123", "123x"] {
        assert_eq!(configured_port(Ok(invalid.into())), None);
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings");
    let mut state =
        Controller::restore(Some(path.clone()), None, false, PendingRequests::default());
    let failed = state.set(true);
    assert_eq!(
        serde_json::to_value(failed).unwrap(),
        json!({
            "enabled":false, "running":false, "port":null, "error":"invalidPort"
        })
    );
    assert!(!path.exists());
}

#[tokio::test]
async fn blocking_command_workers_publish_consistent_status_after_each_toggle() {
    use std::sync::Arc;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings");
    let state = Arc::new(Mutex::new(restore(&path, free_port(), false)));
    for enabled in [true, false, true, false] {
        let worker = Arc::clone(&state);
        let result = tokio::task::spawn_blocking(move || worker.blocking_lock().set(enabled))
            .await
            .unwrap();
        assert_eq!(result.running, enabled);
        assert_eq!(result.error, None);
        assert_eq!(state.lock().await.settings(), result);
    }
}
