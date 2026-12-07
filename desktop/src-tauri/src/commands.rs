use crate::sidecar;
use crate::tray;
use crate::update::{self, UpdateCheckResult};
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use tauri::{AppHandle, Manager, State, Url};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    pub server_url: String,
    pub synced_binary_path: String,
    pub app_version: String,
    pub platform: String,
    pub herdr_core_available: bool,
    pub herdr_core_version: String,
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

    let herdr_core_available = state.herdr_core_available.load(Ordering::SeqCst);

    DesktopInfo {
        server_url,
        synced_binary_path,
        app_version: state.app_version.clone(),
        platform: std::env::consts::OS.to_string(),
        herdr_core_available,
        herdr_core_version: sidecar::HERDR_CORE_VERSION.to_string(),
    }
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
pub async fn check_for_updates(app: AppHandle) -> UpdateCheckResult {
    let app_version = app.state::<AppState>().app_version.clone();
    update::check_latest_release(&app_version).await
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
        };
        let value = serde_json::to_value(&info).unwrap();
        assert_eq!(value["serverUrl"], "http://127.0.0.1:54321");
        assert_eq!(value["syncedBinaryPath"], "/Users/alice/.knowns/bin/knowns");
        assert_eq!(value["appVersion"], "0.1.0");
        assert_eq!(value["platform"], "macos");
        assert_eq!(value["herdrCoreAvailable"], true);
        assert_eq!(value["herdrCoreVersion"], sidecar::HERDR_CORE_VERSION);

        let roundtrip: DesktopInfo = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, info);
    }
}
