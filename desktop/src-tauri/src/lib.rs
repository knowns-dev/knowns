pub mod commands;
pub mod sidecar;
pub mod sync;
pub mod tray;
pub mod update;

use commands::RecentProject;
use sidecar::SidecarManager;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use tauri::{AppHandle, Manager, RunEvent, Url, WindowEvent};

pub struct AppState {
    pub sidecar: Mutex<Option<SidecarManager>>,
    pub server_url: Mutex<String>,
    pub synced_binary_path: Mutex<String>,
    pub herdr_core_available: AtomicBool,
    pub app_version: String,
    pub is_quitting: AtomicBool,
    pub recent_projects: Mutex<Vec<RecentProject>>,
}

impl AppState {
    pub fn new(app_version: String) -> Self {
        Self {
            sidecar: Mutex::new(None),
            server_url: Mutex::new(String::new()),
            synced_binary_path: Mutex::new(String::new()),
            herdr_core_available: AtomicBool::new(false),
            app_version,
            is_quitting: AtomicBool::new(false),
            recent_projects: Mutex::new(Vec::new()),
        }
    }

    pub fn shutdown_sidecar(&self) {
        let manager = match self.sidecar.lock() {
            Ok(mut guard) => guard.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(manager) = manager {
            manager.shutdown();
        }
    }
}

/// Brings the `main` window back from hidden/minimized state and focuses it.
pub fn show_and_focus_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.show();
    }

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn display_splash_error(app: &AppHandle, message: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let escaped = serde_json::to_string(message)
            .unwrap_or_else(|_| "\"Failed to start Knowns sidecar\"".to_string());
        let script = format!(
            "window.__knownsSetSplashError && window.__knownsSetSplashError({escaped});"
        );
        let _ = window.eval(&script);
    }
}

fn resolve_navigation_url(sidecar_url: &str) -> Result<Url, String> {
    let target = std::env::var("KNOWNS_DEV_UI_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| sidecar_url.to_string());

    Url::parse(&target).map_err(|err| format!("invalid navigation URL '{target}': {err}"))
}

fn spawn_sidecar_bootstrap(app: AppHandle) {
    let exe_dir: Option<PathBuf> = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from));
    let resource_dir: Option<PathBuf> = app.path().resource_dir().ok();
    let app_version = app.state::<AppState>().app_version.clone();

    thread::spawn(move || {
        match SidecarManager::start(
            exe_dir.as_deref(),
            resource_dir.as_deref(),
            &app_version,
        ) {
            Ok(manager) => {
                let server_url = manager.server_url().to_string();
                let synced_path = manager.synced_binary_path().to_string_lossy().into_owned();
                let herdr_core_available = manager.herdr_core_bin().is_some();

                let state = app.state::<AppState>();
                if state.is_quitting.load(Ordering::SeqCst) {
                    manager.shutdown();
                    return;
                }

                if let Ok(mut guard) = state.server_url.lock() {
                    *guard = server_url.clone();
                }
                if let Ok(mut guard) = state.synced_binary_path.lock() {
                    *guard = synced_path;
                }
                state
                    .herdr_core_available
                    .store(herdr_core_available, Ordering::SeqCst);
                if let Ok(mut guard) = state.sidecar.lock() {
                    *guard = Some(manager);
                }

                match resolve_navigation_url(&server_url) {
                    Ok(url) => {
                        if let Some(window) = app.get_webview_window("main") {
                            if let Err(err) = window.navigate(url) {
                                eprintln!(
                                    "[knowns-desktop] failed to navigate main window: {err}"
                                );
                                display_splash_error(&app, &err.to_string());
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("[knowns-desktop] {err}");
                        display_splash_error(&app, &err);
                    }
                }
            }
            Err(err) => {
                let msg = err.to_string();
                eprintln!("[knowns-desktop] sidecar startup error: {msg}");
                display_splash_error(&app, &msg);
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // Register single-instance first so secondary launches focus the running app immediately
        // without initializing plugins or spawning a second sidecar.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_and_focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            commands::get_desktop_info,
            commands::pick_project_folder,
            commands::update_recent_projects,
            commands::check_for_updates,
            commands::open_external_url,
        ])
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<AppState>();
                    if !state.is_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .setup(|app| {
            let version = app.package_info().version.to_string();
            app.manage(AppState::new(version));
            tray::setup_tray(app.handle())?;
            spawn_sidecar_bootstrap(app.handle().clone());
            Ok(())
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Knowns Desktop application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.is_quitting.store(true, Ordering::SeqCst);
            }
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.is_quitting.store(true, Ordering::SeqCst);
                state.shutdown_sidecar();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            show_and_focus_main_window(app_handle);
        }
        _ => {}
    });
}
