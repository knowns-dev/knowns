use crate::commands::RecentProject;
use crate::{show_and_focus_main_window, AppState};
use serde::Serialize;
use std::sync::atomic::Ordering;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

pub const TRAY_ID: &str = "knowns-tray";
pub const MAX_RECENT_PROJECTS: usize = 5;
pub const SWITCH_PROJECT_EVENT: &str = "knowns:switch-project";

const MENU_OPEN_ID: &str = "tray_open";
const MENU_QUIT_ID: &str = "tray_quit";
const MENU_EMPTY_RECENT_ID: &str = "tray_recent_empty";
const MENU_RECENT_PREFIX: &str = "tray_recent:";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchProjectPayload {
    pub id: String,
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

fn build_tray_menu(
    app: &AppHandle,
    projects: &[RecentProject],
) -> tauri::Result<Menu<Wry>> {
    let open_item = MenuItem::with_id(app, MENU_OPEN_ID, "Open Knowns", true, None::<&str>)?;
    let sep_top = PredefinedMenuItem::separator(app)?;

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

    let sep_bottom = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT_ID, "Quit Knowns", true, None::<&str>)?;

    let menu = Menu::new(app)?;
    menu.append(&open_item)?;
    menu.append(&sep_top)?;
    menu.append(&recent_submenu)?;
    menu.append(&sep_bottom)?;
    menu.append(&quit_item)?;
    Ok(menu)
}

/// Registers the macOS menu bar / Windows system tray icon and event handlers.
pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let initial_projects = app
        .state::<AppState>()
        .recent_projects
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let menu = build_tray_menu(app, &initial_projects)?;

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

    if let Ok(icon) = Image::from_bytes(include_bytes!("../icons/32x32.png")) {
        builder = builder.icon(icon);
    } else if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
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
        *guard = clamped.clone();
    }

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let menu = build_tray_menu(app, &clamped).map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    }

    Ok(())
}

fn handle_tray_menu_event(app: &AppHandle, menu_id: &str) {
    match menu_id {
        MENU_OPEN_ID => {
            show_and_focus_main_window(app);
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
}
