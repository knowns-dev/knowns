use crate::commands::RecentProject;
use crate::settings;
use crate::update;
use crate::{show_and_focus_main_window, AppState};
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_opener::OpenerExt;

pub const TRAY_ID: &str = "knowns-tray";
pub const MAX_RECENT_PROJECTS: usize = 5;
pub const SWITCH_PROJECT_EVENT: &str = "knowns:switch-project";
pub const TRAY_NAVIGATE_EVENT: &str = "knowns:tray-navigate";
pub const OPEN_UPDATE_DIALOG_EVENT: &str = "knowns:open-update-dialog";
pub const UPDATE_CHECK_RESULT_EVENT: &str = "knowns:update-check-result";
pub const DESKTOP_SETTINGS_CHANGED_EVENT: &str = "knowns:desktop-settings-changed";

const MENU_STATUS_ID: &str = "tray_status";
const MENU_ATTENTION_ID: &str = "tray_attention";
const MENU_OPEN_ID: &str = "tray_open";
const MENU_INSTALL_UPDATE_ID: &str = "tray_install_update";
const MENU_CHECK_UPDATES_ID: &str = "tray_check_updates";
const MENU_OPEN_AT_LOGIN_ID: &str = "tray_open_at_login";
const MENU_HELP_LOGS_ID: &str = "tray_help_logs";
const MENU_HELP_DOCS_ID: &str = "tray_help_docs";
const MENU_HELP_GITHUB_ID: &str = "tray_help_github";
const MENU_VERSION_ID: &str = "tray_version";
const MENU_QUIT_ID: &str = "tray_quit";
const MENU_EMPTY_RECENT_ID: &str = "tray_recent_empty";
const MENU_RECENT_PREFIX: &str = "tray_recent:";

const KNOWNS_DOCS_URL: &str = "https://knowns.sh/docs";
const KNOWNS_GITHUB_URL: &str = "https://github.com/knowns-dev/knowns";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrayRuntimeStatus {
    #[serde(default)]
    pub running_workers: usize,
    #[serde(default)]
    pub attention_workers: usize,
    #[serde(default)]
    pub active_project: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchProjectPayload {
    pub id: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayNavigatePayload {
    pub path: String,
}

/// Clamps and sanitizes the recent projects list to at most `MAX_RECENT_PROJECTS` entries.
pub fn clamp_recent_projects(projects: &[RecentProject]) -> Vec<RecentProject> {
    projects
        .iter()
        .filter(|p| !p.path.trim().is_empty())
        .take(MAX_RECENT_PROJECTS)
        .cloned()
        .collect()
}

pub fn recent_project_menu_id(index: usize) -> String {
    format!("{MENU_RECENT_PREFIX}{index}")
}

pub fn parse_recent_project_menu_id(id: &str) -> Option<usize> {
    id.strip_prefix(MENU_RECENT_PREFIX)?.parse::<usize>().ok()
}

pub fn format_status_label(status: &TrayRuntimeStatus) -> String {
    if status.attention_workers > 0 {
        let noun = if status.attention_workers == 1 {
            "worker needs attention"
        } else {
            "workers need attention"
        };
        if status.running_workers > 0 {
            return format!(
                "● {} running · {} {noun}",
                status.running_workers, status.attention_workers
            );
        }
        return format!("● {} {noun}", status.attention_workers);
    }
    if status.running_workers > 0 {
        let noun = if status.running_workers == 1 {
            "worker running"
        } else {
            "workers running"
        };
        return format!("● {} {noun}", status.running_workers);
    }
    match status.active_project.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => format!("● Running · {name}"),
        _ => "● Knowns Running".to_string(),
    }
}

pub fn format_tooltip(status: &TrayRuntimeStatus) -> String {
    if status.attention_workers > 0 {
        let noun = if status.attention_workers == 1 {
            "worker needs attention"
        } else {
            "workers need attention"
        };
        return format!("Knowns · {} {noun}", status.attention_workers);
    }
    if status.running_workers > 0 {
        let noun = if status.running_workers == 1 {
            "worker running"
        } else {
            "workers running"
        };
        return format!("Knowns · {} {noun}", status.running_workers);
    }
    "Knowns".to_string()
}

fn build_tray_menu(
    app: &AppHandle,
    projects: &[RecentProject],
    runtime_status: &TrayRuntimeStatus,
    app_version: &str,
    available_update: Option<&str>,
    open_at_login: bool,
) -> tauri::Result<Menu<Wry>> {
    let status_item = MenuItem::with_id(
        app,
        MENU_STATUS_ID,
        format_status_label(runtime_status),
        false,
        None::<&str>,
    )?;
    let open_item = MenuItem::with_id(app, MENU_OPEN_ID, "Open Knowns", true, None::<&str>)?;

    let recent_submenu = Submenu::new(app, "Recent Projects", true)?;
    if projects.is_empty() {
        let empty = MenuItem::with_id(
            app,
            MENU_EMPTY_RECENT_ID,
            "(No recent projects)",
            false,
            None::<&str>,
        )?;
        recent_submenu.append(&empty)?;
    } else {
        for (idx, project) in projects.iter().take(MAX_RECENT_PROJECTS).enumerate() {
            let label = if project.name.trim().is_empty() {
                project.path.as_str()
            } else {
                project.name.as_str()
            };
            let checked = project.active.unwrap_or(false);
            let item = CheckMenuItem::with_id(
                app,
                recent_project_menu_id(idx),
                label,
                true,
                checked,
                None::<&str>,
            )?;
            recent_submenu.append(&item)?;
        }
    }

    let check_updates_item = MenuItem::with_id(
        app,
        MENU_CHECK_UPDATES_ID,
        "Check for Updates…",
        true,
        None::<&str>,
    )?;
    let open_at_login_item = CheckMenuItem::with_id(
        app,
        MENU_OPEN_AT_LOGIN_ID,
        "Open at Login",
        true,
        open_at_login,
        None::<&str>,
    )?;

    let help_submenu = Submenu::new(app, "Help", true)?;
    let logs_item = MenuItem::with_id(app, MENU_HELP_LOGS_ID, "Open Logs Folder", true, None::<&str>)?;
    let docs_item = MenuItem::with_id(app, MENU_HELP_DOCS_ID, "Documentation", true, None::<&str>)?;
    let github_item =
        MenuItem::with_id(app, MENU_HELP_GITHUB_ID, "GitHub Repository", true, None::<&str>)?;
    help_submenu.append(&logs_item)?;
    help_submenu.append(&docs_item)?;
    help_submenu.append(&github_item)?;

    let clean_ver = app_version.trim_start_matches(['v', 'V']);
    let version_item = MenuItem::with_id(
        app,
        MENU_VERSION_ID,
        format!("Version v{clean_ver}"),
        false,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "Quit Knowns", true, None::<&str>)?;

    let menu = Menu::new(app)?;
    menu.append(&status_item)?;
    if runtime_status.attention_workers > 0 {
        let label = if runtime_status.attention_workers == 1 {
            "Review 1 Worker Waiting for Reply…".to_string()
        } else {
            format!(
                "Review {} Workers Waiting for Reply…",
                runtime_status.attention_workers
            )
        };
        let attention_item = MenuItem::with_id(app, MENU_ATTENTION_ID, label, true, None::<&str>)?;
        menu.append(&attention_item)?;
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&open_item)?;
    menu.append(&recent_submenu)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    if let Some(latest) = available_update {
        let clean_latest = latest.trim_start_matches(['v', 'V']);
        let install_item = MenuItem::with_id(
            app,
            MENU_INSTALL_UPDATE_ID,
            format!("Update Available (v{clean_latest})…"),
            true,
            None::<&str>,
        )?;
        menu.append(&install_item)?;
    }
    menu.append(&check_updates_item)?;
    menu.append(&open_at_login_item)?;
    menu.append(&help_submenu)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&version_item)?;
    menu.append(&quit_item)?;
    Ok(menu)
}

/// Rebuilds the tray menu and tooltip from current `AppState`.
pub fn rebuild_tray_menu(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let projects = state
        .recent_projects
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let runtime_status = state
        .tray_status
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let open_at_login = state
        .desktop_settings
        .lock()
        .map(|g| g.open_at_login)
        .unwrap_or(false);
    let available_update = state
        .latest_update
        .lock()
        .ok()
        .and_then(|g| g.as_ref().filter(|u| u.has_update).and_then(|u| u.latest_version.clone()));

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let menu = build_tray_menu(
            app,
            &projects,
            &runtime_status,
            &state.app_version,
            available_update.as_deref(),
            open_at_login,
        )
        .map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        let _ = tray.set_tooltip(Some(format_tooltip(&runtime_status)));
    }

    Ok(())
}

/// Registers the macOS menu bar / Windows system tray icon and event handlers.
pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppState>();
    let initial_projects = state
        .recent_projects
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let initial_status = state
        .tray_status
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let open_at_login = state
        .desktop_settings
        .lock()
        .map(|g| g.open_at_login)
        .unwrap_or(false);

    let menu = build_tray_menu(
        app,
        &initial_projects,
        &initial_status,
        &state.app_version,
        None,
        open_at_login,
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Knowns")
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| {
            handle_tray_menu_event(app, event.id().as_ref());
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if !cfg!(target_os = "macos") {
                    show_and_focus_main_window(tray.app_handle());
                }
            }
        });

    #[cfg(target_os = "macos")]
    let tray_icon = Image::from_bytes(include_bytes!("../icons/tray-template.png"))
        .ok()
        .or_else(|| app.default_window_icon().cloned());
    #[cfg(not(target_os = "macos"))]
    let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))
        .ok()
        .or_else(|| app.default_window_icon().cloned());
    if let Some(icon) = tray_icon {
        #[cfg(target_os = "macos")]
        {
            builder = builder.icon_templated(icon);
        }
        #[cfg(not(target_os = "macos"))]
        {
            builder = builder.icon(icon);
        }
    }

    builder.build(app)?;
    Ok(())
}

/// Replaces the Recent Projects tray submenu with up to 5 entries from the frontend.
pub fn update_recent_projects_menu(
    app: &AppHandle,
    projects: &[RecentProject],
) -> Result<(), String> {
    let clamped = clamp_recent_projects(projects);

    {
        let state = app.state::<AppState>();
        let mut guard = state
            .recent_projects
            .lock()
            .map_err(|_| "recent projects lock poisoned".to_string())?;
        *guard = clamped;
    }

    rebuild_tray_menu(app)
}

/// Updates the tray status row & tooltip from live worker / active project counts.
pub fn update_tray_runtime_status(
    app: &AppHandle,
    status: TrayRuntimeStatus,
) -> Result<(), String> {
    {
        let state = app.state::<AppState>();
        let mut guard = state
            .tray_status
            .lock()
            .map_err(|_| "tray status lock poisoned".to_string())?;
        if *guard == status {
            return Ok(());
        }
        *guard = status;
    }

    rebuild_tray_menu(app)
}

fn handle_tray_menu_event(app: &AppHandle, menu_id: &str) {
    match menu_id {
        MENU_OPEN_ID => {
            show_and_focus_main_window(app);
        }
        MENU_ATTENTION_ID => {
            show_and_focus_main_window(app);
            let _ = app.emit(
                TRAY_NAVIGATE_EVENT,
                TrayNavigatePayload {
                    path: "/agents".to_string(),
                },
            );
        }
        MENU_INSTALL_UPDATE_ID => {
            show_and_focus_main_window(app);
            let cached = app
                .state::<AppState>()
                .latest_update
                .lock()
                .ok()
                .and_then(|g| g.clone());
            let _ = app.emit(OPEN_UPDATE_DIALOG_EVENT, cached);
        }
        MENU_CHECK_UPDATES_ID => {
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let version = app_handle.state::<AppState>().app_version.clone();
                let result = update::check_latest_release(&version).await;
                if let Ok(mut guard) = app_handle.state::<AppState>().latest_update.lock() {
                    *guard = Some(result.clone());
                }
                let _ = rebuild_tray_menu(&app_handle);
                show_and_focus_main_window(&app_handle);
                let _ = app_handle.emit(UPDATE_CHECK_RESULT_EVENT, &result);
                if result.has_update {
                    let _ = app_handle.emit(OPEN_UPDATE_DIALOG_EVENT, Some(result));
                }
            });
        }
        MENU_OPEN_AT_LOGIN_ID => {
            let state = app.state::<AppState>();
            let current = state
                .desktop_settings
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            let next_enabled = !current.open_at_login;
            if let Ok(updated) = settings::save_and_apply_settings(
                &current,
                settings::DesktopSettingsPatch {
                    open_at_login: Some(next_enabled),
                    ..Default::default()
                },
            ) {
                if let Ok(mut guard) = state.desktop_settings.lock() {
                    *guard = updated.clone();
                }
                let _ = rebuild_tray_menu(app);
                let _ = app.emit(DESKTOP_SETTINGS_CHANGED_EVENT, updated);
            }
        }
        MENU_HELP_LOGS_ID => {
            if let Some(dir) = settings::logs_dir() {
                let _ = std::fs::create_dir_all(&dir);
                let _ = app
                    .opener()
                    .open_path(dir.to_string_lossy().to_string(), None::<&str>);
            }
        }
        MENU_HELP_DOCS_ID => {
            let _ = app.opener().open_url(KNOWNS_DOCS_URL, None::<&str>);
        }
        MENU_HELP_GITHUB_ID => {
            let _ = app.opener().open_url(KNOWNS_GITHUB_URL, None::<&str>);
        }
        MENU_QUIT_ID => {
            let state = app.state::<AppState>();
            state.is_quitting.store(true, Ordering::SeqCst);
            state.shutdown_sidecar();
            app.exit(0);
        }
        other => {
            if let Some(index) = parse_recent_project_menu_id(other) {
                let selected = app
                    .state::<AppState>()
                    .recent_projects
                    .lock()
                    .ok()
                    .and_then(|list| list.get(index).cloned());

                if let Some(project) = selected {
                    show_and_focus_main_window(app);
                    let payload = SwitchProjectPayload {
                        id: project.id,
                        path: project.path,
                    };
                    let _ = app.emit(SWITCH_PROJECT_EVENT, payload);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_project(i: usize) -> RecentProject {
        RecentProject {
            id: format!("proj-{i}"),
            name: format!("Project {i}"),
            path: format!("/tmp/project-{i}"),
            active: Some(i == 0),
        }
    }

    #[test]
    fn clamps_recent_projects_to_five_and_skips_empty_paths() {
        let mut list: Vec<RecentProject> = (0..8).map(sample_project).collect();
        list.insert(
            0,
            RecentProject {
                id: "empty".into(),
                name: "Empty".into(),
                path: "   ".into(),
                active: None,
            },
        );

        let clamped = clamp_recent_projects(&list);
        assert_eq!(clamped.len(), MAX_RECENT_PROJECTS);
        assert_eq!(clamped[0].id, "proj-0");
        assert_eq!(clamped[4].id, "proj-4");
    }

    #[test]
    fn roundtrips_recent_project_menu_ids() {
        for idx in 0..MAX_RECENT_PROJECTS {
            let id = recent_project_menu_id(idx);
            assert_eq!(parse_recent_project_menu_id(&id), Some(idx));
        }
        assert_eq!(parse_recent_project_menu_id("tray_open"), None);
        assert_eq!(parse_recent_project_menu_id("tray_recent:abc"), None);
    }

    #[test]
    fn formats_status_and_tooltip_for_worker_states() {
        let idle = TrayRuntimeStatus {
            running_workers: 0,
            attention_workers: 0,
            active_project: Some("Knowns".into()),
        };
        assert_eq!(format_status_label(&idle), "● Running · Knowns");
        assert_eq!(format_tooltip(&idle), "Knowns");

        let running = TrayRuntimeStatus {
            running_workers: 2,
            attention_workers: 0,
            active_project: None,
        };
        assert_eq!(format_status_label(&running), "● 2 workers running");
        assert_eq!(format_tooltip(&running), "Knowns · 2 workers running");

        let attention = TrayRuntimeStatus {
            running_workers: 1,
            attention_workers: 1,
            active_project: None,
        };
        assert_eq!(
            format_status_label(&attention),
            "● 1 running · 1 worker needs attention"
        );
        assert_eq!(
            format_tooltip(&attention),
            "Knowns · 1 worker needs attention"
        );
    }
}
