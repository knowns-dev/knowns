use crate::settings::{self, DesktopSettings, DesktopSettingsPatch};
use crate::sidecar;
use crate::tray::{self, TrayRuntimeStatus};
use crate::update::{self, InstallUpdateRequest, UpdateCheckResult, UpdateProgressEvent};
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use tauri::{AppHandle, Emitter, Manager, State, Url};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

pub const UPDATE_PROGRESS_EVENT: &str = "knowns:update-progress";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub server_url: String,
    pub synced_binary_path: String,
    pub app_version: String,
    pub platform: String,
    pub herdr_core_available: bool,
    pub herdr_core_version: String,
    #[serde(default)]
    pub cli_sync_status: String,
    #[serde(default)]
    pub logs_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub active: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestartMcpResult {
    pub stopped: Vec<u32>,
    pub still_running: Vec<u32>,
}

/// Validates that an external URL uses strictly `http://` or `https://` with a non-empty host.
/// Rejects `file://`, `javascript:`, `data:`, `mailto:`, etc.
pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty".to_string());
    }

    let parsed = Url::parse(trimmed).map_err(|err| format!("invalid URL: {err}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(format!(
                "unsupported URL scheme '{scheme}': only http:// and https:// are allowed"
            ));
        }
    }

    if parsed.host_str().is_none() {
        return Err("URL must include a valid host".to_string());
    }

    Ok(parsed.to_string())
}

#[tauri::command]
pub fn get_desktop_info(state: State<'_, AppState>) -> DesktopInfo {
    let server_url = state
        .server_url
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let synced_binary_path = state
        .synced_binary_path
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let cli_sync_status = state
        .cli_sync_status
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let herdr_core_available = state.herdr_core_available.load(Ordering::SeqCst);
    let logs_dir = settings::logs_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    DesktopInfo {
        server_url,
        synced_binary_path,
        app_version: state.app_version.clone(),
        platform: std::env::consts::OS.to_string(),
        herdr_core_available,
        herdr_core_version: sidecar::HERDR_CORE_VERSION.to_string(),
        cli_sync_status,
        logs_dir,
    }
}

#[tauri::command]
pub fn get_desktop_settings(state: State<'_, AppState>) -> DesktopSettings {
    let mut current = state
        .desktop_settings
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    current.open_at_login = settings::is_open_at_login_enabled();
    if let Ok(mut guard) = state.desktop_settings.lock() {
        *guard = current.clone();
    }
    current
}

#[tauri::command]
pub fn update_desktop_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: DesktopSettingsPatch,
) -> Result<DesktopSettings, String> {
    let current = state
        .desktop_settings
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let updated = settings::save_and_apply_settings(&current, patch)?;
    if let Ok(mut guard) = state.desktop_settings.lock() {
        *guard = updated.clone();
    }
    let _ = tray::rebuild_tray_menu(&app);
    let _ = app.emit(tray::DESKTOP_SETTINGS_CHANGED_EVENT, &updated);
    Ok(updated)
}

#[tauri::command]
pub async fn pick_project_folder(app: AppHandle) -> Option<String> {
    let (tx, rx) = mpsc::channel();
    app.dialog()
        .file()
        .set_title("Choose Project Folder")
        .pick_folder(move |folder| {
            let path = folder
                .and_then(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().into_owned());
            let _ = tx.send(path);
        });

    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub fn update_recent_projects(
    app: AppHandle,
    projects: Vec<RecentProject>,
) -> Result<(), String> {
    tray::update_recent_projects_menu(&app, &projects)
}

#[tauri::command]
pub fn update_tray_status(app: AppHandle, status: TrayRuntimeStatus) -> Result<(), String> {
    tray::update_tray_runtime_status(&app, status)
}

#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> UpdateCheckResult {
    let app_version = app.state::<AppState>().app_version.clone();
    let result = update::check_latest_release(&app_version).await;
    if let Ok(mut guard) = app.state::<AppState>().latest_update.lock() {
        *guard = Some(result.clone());
    }
    let _ = tray::rebuild_tray_menu(&app);
    result
}

#[tauri::command]
pub fn get_latest_update(state: State<'_, AppState>) -> Option<UpdateCheckResult> {
    state.latest_update.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
pub async fn open_updater_window(app: AppHandle) {
    crate::open_updater_window(&app);
}

#[tauri::command]
pub fn close_updater_window(app: AppHandle) {
    crate::close_updater_window(&app);
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    request: InstallUpdateRequest,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    if state
        .update_in_progress
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("An update is already in progress.".to_string());
    }
    state.update_cancel_flag.store(false, Ordering::SeqCst);

    let app_version = state.app_version.clone();
    let cancel_flag = state.update_cancel_flag.clone();
    let emit_handle = app.clone();

    let result = update::download_and_prepare_update(
        &request,
        &app_version,
        &cancel_flag,
        move |event| {
            let _ = emit_handle.emit(UPDATE_PROGRESS_EVENT, event);
        },
    )
    .await;

    state.update_in_progress.store(false, Ordering::SeqCst);

    match result {
        Ok(()) => {
            // Handed off to the swap script / silent installer; shut down cleanly so replacement succeeds.
            let app_exit = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(200));
                let st = app_exit.state::<AppState>();
                st.is_quitting.store(true, Ordering::SeqCst);
                st.shutdown_sidecar();
                app_exit.exit(0);
            });
            Ok(())
        }
        Err(msg) => {
            let cancelled = cancel_flag.load(Ordering::SeqCst);
            let _ = app.emit(
                UPDATE_PROGRESS_EVENT,
                UpdateProgressEvent {
                    stage: if cancelled {
                        "cancelled".to_string()
                    } else {
                        "failed".to_string()
                    },
                    received: 0,
                    total: 0,
                    message: Some(msg.clone()),
                },
            );
            Err(msg)
        }
    }
}

#[tauri::command]
pub fn cancel_app_update(state: State<'_, AppState>) {
    state.update_cancel_flag.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub fn open_logs_folder(app: AppHandle) -> Result<String, String> {
    let dir = settings::logs_dir()
        .ok_or_else(|| "Could not determine Knowns logs directory.".to_string())?;
    std::fs::create_dir_all(&dir)
        .map_err(|err| format!("failed to create logs directory: {err}"))?;
    let path_str = dir.to_string_lossy().to_string();
    app.opener()
        .open_path(path_str.clone(), None::<&str>)
        .map_err(|err| format!("failed to open logs folder: {err}"))?;
    Ok(path_str)
}

#[tauri::command]
pub async fn restart_mcp_sessions(state: State<'_, AppState>) -> Result<RestartMcpResult, String> {
    let synced_bin = state
        .synced_binary_path
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if synced_bin.trim().is_empty() {
        return Err("Synced CLI binary is not available yet.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new(&synced_bin);
        cmd.args(["runtime", "stop", "--mcp", "--json"]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let output = cmd
            .output()
            .map_err(|err| format!("failed to invoke knowns runtime stop --mcp: {err}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("knowns runtime stop --mcp exited with {}", output.status)
            } else {
                stderr
            });
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        #[derive(Deserialize)]
        struct JsonPayload {
            mcp: Option<RestartMcpResult>,
        }
        let parsed: JsonPayload = serde_json::from_str(&stdout).unwrap_or(JsonPayload { mcp: None });
        Ok(parsed.mcp.unwrap_or(RestartMcpResult {
            stopped: vec![],
            still_running: vec![],
        }))
    })
    .await
    .map_err(|err| format!("failed to join MCP restart task: {err}"))?
}

#[tauri::command]
pub fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let validated = validate_external_url(&url)?;
    app.opener()
        .open_url(validated, None::<&str>)
        .map_err(|err| format!("failed to open external URL: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_valid_http_and_https_urls() {
        assert_eq!(
            validate_external_url("https://github.com/knowns-dev/knowns/releases").unwrap(),
            "https://github.com/knowns-dev/knowns/releases"
        );
        assert_eq!(
            validate_external_url("  http://example.com/docs?q=1  ").unwrap(),
            "http://example.com/docs?q=1"
        );
        assert_eq!(
            validate_external_url("HTTPS://KNOWNS.DEV").unwrap(),
            "https://knowns.dev/"
        );
    }

    #[test]
    fn rejects_non_http_and_malformed_urls() {
        assert!(validate_external_url("").is_err());
        assert!(validate_external_url("   ").is_err());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("data:text/html,<script>alert(1)</script>").is_err());
        assert!(validate_external_url("mailto:user@example.com").is_err());
        assert!(validate_external_url("smb://fileserver/share").is_err());
        assert!(validate_external_url("not a url").is_err());
    }

    #[test]
    fn desktop_info_serializes_with_camel_case_fields() {
        let info = DesktopInfo {
            server_url: "http://127.0.0.1:54321".into(),
            synced_binary_path: "/Users/alice/.knowns/bin/knowns".into(),
            app_version: "0.1.0".into(),
            platform: "macos".into(),
            herdr_core_available: true,
            herdr_core_version: sidecar::HERDR_CORE_VERSION.into(),
            cli_sync_status: "synced".into(),
            logs_dir: "/Users/alice/.knowns/logs".into(),
        };
        let value = serde_json::to_value(&info).unwrap();
        assert_eq!(value["serverUrl"], "http://127.0.0.1:54321");
        assert_eq!(value["syncedBinaryPath"], "/Users/alice/.knowns/bin/knowns");
        assert_eq!(value["appVersion"], "0.1.0");
        assert_eq!(value["platform"], "macos");
        assert_eq!(value["herdrCoreAvailable"], true);
        assert_eq!(value["herdrCoreVersion"], sidecar::HERDR_CORE_VERSION);
        assert_eq!(value["cliSyncStatus"], "synced");
        assert_eq!(value["logsDir"], "/Users/alice/.knowns/logs");

        let roundtrip: DesktopInfo = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, info);
    }
}
