pub mod commands;
pub mod settings;
pub mod sidecar;
pub mod sync;
pub mod tray;
pub mod update;

use commands::RecentProject;
use settings::DesktopSettings;
use sidecar::SidecarManager;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tray::TrayRuntimeStatus;
use update::UpdateCheckResult;

pub const UPDATER_WINDOW_LABEL: &str = "updater";
const BACKGROUND_UPDATE_INITIAL_DELAY: Duration = Duration::from_secs(3);
const BACKGROUND_UPDATE_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);

pub struct AppState {
    pub sidecar: Mutex<Option<SidecarManager>>,
    pub server_url: Mutex<String>,
    pub synced_binary_path: Mutex<String>,
    pub cli_sync_status: Mutex<String>,
    pub herdr_core_available: AtomicBool,
    pub app_version: String,
    pub is_quitting: AtomicBool,
    pub recent_projects: Mutex<Vec<RecentProject>>,
    pub tray_status: Mutex<TrayRuntimeStatus>,
    pub desktop_settings: Mutex<DesktopSettings>,
    pub latest_update: Mutex<Option<UpdateCheckResult>>,
    pub last_prompted_update_version: Mutex<Option<String>>,
    pub update_in_progress: AtomicBool,
    pub update_cancel_flag: Arc<AtomicBool>,
}

impl AppState {
    pub fn new(app_version: String) -> Self {
        Self {
            sidecar: Mutex::new(None),
            server_url: Mutex::new(String::new()),
            synced_binary_path: Mutex::new(String::new()),
            cli_sync_status: Mutex::new(String::new()),
            herdr_core_available: AtomicBool::new(false),
            app_version,
            is_quitting: AtomicBool::new(false),
            recent_projects: Mutex::new(Vec::new()),
            tray_status: Mutex::new(TrayRuntimeStatus::default()),
            desktop_settings: Mutex::new(settings::load_settings()),
            latest_update: Mutex::new(None),
            last_prompted_update_version: Mutex::new(None),
            update_in_progress: AtomicBool::new(false),
            update_cancel_flag: Arc::new(AtomicBool::new(false)),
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

fn resolve_updater_url(app: &AppHandle) -> Result<Url, String> {
    let base = app
        .state::<AppState>()
        .server_url
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let mut url = resolve_navigation_url(&base)?;
    url.set_path("/updater");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// Opens (or focuses) the standalone compact `updater` window without revealing the `main` window.
pub fn open_updater_window(app: &AppHandle) {
    let cached = app
        .state::<AppState>()
        .latest_update
        .lock()
        .ok()
        .and_then(|g| g.clone());

    if let Some(window) = app.get_webview_window(UPDATER_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit_to(UPDATER_WINDOW_LABEL, tray::OPEN_UPDATE_DIALOG_EVENT, cached);
        return;
    }

    let url = match resolve_updater_url(app) {
        Ok(u) => u,
        Err(err) => {
            eprintln!("[knowns-desktop] cannot open standalone updater window: {err}");
            return;
        }
    };

    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut builder =
        WebviewWindowBuilder::new(app, UPDATER_WINDOW_LABEL, WebviewUrl::External(url))
            .title("Knowns Update")
            .inner_size(520.0, 440.0)
            .min_inner_size(460.0, 320.0)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .center()
            .visible(true);

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }

    match builder.build() {
        Ok(window) => {
            let _ = window.show();
            let _ = window.set_focus();
        }
        Err(err) => {
            eprintln!("[knowns-desktop] failed to create updater window: {err}");
        }
    }
}

/// Closes the standalone `updater` window unless an install is actively running.
pub fn close_updater_window(app: &AppHandle) {
    if app.state::<AppState>().update_in_progress.load(Ordering::SeqCst) {
        return;
    }
    if let Some(window) = app.get_webview_window(UPDATER_WINDOW_LABEL) {
        let _ = window.close();
    }
}

/// Periodically checks GitHub Releases in the background (even while `main` is hidden in tray)
/// and pops ONLY the standalone `updater` window once per new release version per session.
fn spawn_background_update_checker(app: AppHandle) {
    thread::spawn(move || {
        thread::sleep(BACKGROUND_UPDATE_INITIAL_DELAY);
        loop {
            let state = app.state::<AppState>();
            if state.is_quitting.load(Ordering::SeqCst) {
                break;
            }
            let (auto_check, skipped_clean, app_version) = {
                let prefs = state
                    .desktop_settings
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                let skipped = prefs
                    .skipped_version
                    .as_deref()
                    .map(|v| v.trim_start_matches(['v', 'V']).to_string())
                    .filter(|v| !v.is_empty());
                (prefs.auto_check_updates, skipped, state.app_version.clone())
            };

            if auto_check && !state.update_in_progress.load(Ordering::SeqCst) {
                let result = tauri::async_runtime::block_on(update::check_latest_release(&app_version));
                if let Ok(mut guard) = state.latest_update.lock() {
                    *guard = Some(result.clone());
                }
                let _ = tray::rebuild_tray_menu(&app);

                if result.has_update {
                    if result.has_update {
                    let _ = app.emit(tray::UPDATE_CHECK_RESULT_EVENT, &result);
                }
                    let latest_clean = result
                        .latest_version
                        .as_deref()
                        .map(|v| v.trim_start_matches(['v', 'V']).to_string())
                        .unwrap_or_default();
                    let is_skipped = !latest_clean.is_empty()
                        && skipped_clean.as_deref() == Some(latest_clean.as_str());
                    if !is_skipped && !latest_clean.is_empty() {
                        let should_prompt = state
                            .last_prompted_update_version
                            .lock()
                            .map(|mut guard| {
                                if guard.as_deref() == Some(latest_clean.as_str()) {
                                    false
                                } else {
                                    *guard = Some(latest_clean.clone());
                                    true
                                }
                            })
                            .unwrap_or(false);
                        if should_prompt {
                            open_updater_window(&app);
                        }
                    }
                }
            }

            thread::sleep(BACKGROUND_UPDATE_INTERVAL);
        }
    });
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
                let cli_sync_status = manager.cli_sync_status().to_string();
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
                if let Ok(mut guard) = state.cli_sync_status.lock() {
                    *guard = cli_sync_status;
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
                        spawn_background_update_checker(app.clone());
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
            commands::get_desktop_settings,
            commands::update_desktop_settings,
            commands::pick_project_folder,
            commands::update_recent_projects,
            commands::update_tray_status,
            commands::check_for_updates,
            commands::get_latest_update,
            commands::open_updater_window,
            commands::close_updater_window,
            commands::install_app_update,
            commands::cancel_app_update,
            commands::open_logs_folder,
            commands::restart_mcp_sessions,
            commands::open_external_url,
        ])
        .on_window_event(|window, event| {
            if window.label() == UPDATER_WINDOW_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<AppState>();
                    if state.update_in_progress.load(Ordering::SeqCst) {
                        api.prevent_close();
                    }
                }
                return;
            }
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<AppState>();
                    let close_to_tray = state
                        .desktop_settings
                        .lock()
                        .map(|g| g.close_to_tray)
                        .unwrap_or(true);
                    if !state.is_quitting.load(Ordering::SeqCst) && close_to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                    } else if !state.is_quitting.load(Ordering::SeqCst) {
                        state.is_quitting.store(true, Ordering::SeqCst);
                        state.shutdown_sidecar();
                    }
                }
            }
        })
        .setup(|app| {
            let version = app.package_info().version.to_string();
            let state = AppState::new(version);
            let start_minimized = state
                .desktop_settings
                .lock()
                .map(|g| g.start_minimized)
                .unwrap_or(false);
            app.manage(state);
            tray::setup_tray(app.handle())?;
            if start_minimized {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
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
