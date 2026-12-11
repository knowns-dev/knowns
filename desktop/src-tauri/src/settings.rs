use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

const PREFS_FILENAME: &str = "desktop-prefs.json";
#[cfg(target_os = "macos")]
const LAUNCH_AGENT_LABEL: &str = "dev.knowns.desktop";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub start_minimized: bool,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub skipped_version: Option<String>,
    #[serde(default)]
    pub open_at_login: bool,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            close_to_tray: true,
            start_minimized: false,
            auto_check_updates: true,
            skipped_version: None,
            open_at_login: false,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsPatch {
    pub close_to_tray: Option<bool>,
    pub start_minimized: Option<bool>,
    pub auto_check_updates: Option<bool>,
    /// `Some(None)` clears the skipped version; `Some(Some("0.38.0"))` sets it; `None` leaves untouched.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub skipped_version: Option<Option<String>>,
    pub open_at_login: Option<bool>,
}

fn default_true() -> bool {
    true
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

pub fn knowns_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()))
            .map(|h| PathBuf::from(h).join(".knowns"))
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(|h| PathBuf::from(h).join(".knowns"))
    }
}

pub fn prefs_file_path() -> Option<PathBuf> {
    knowns_home_dir().map(|dir| dir.join(PREFS_FILENAME))
}

pub fn logs_dir() -> Option<PathBuf> {
    knowns_home_dir().map(|dir| dir.join("logs"))
}

pub fn load_settings_from(path: &Path) -> DesktopSettings {
    let Ok(raw) = fs::read_to_string(path) else {
        return DesktopSettings::default();
    };
    serde_json::from_str::<DesktopSettings>(&raw).unwrap_or_default()
}

pub fn save_settings_to(path: &Path, settings: &DesktopSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create desktop prefs dir: {err}"))?;
    }
    let payload = serde_json::to_vec_pretty(settings)
        .map_err(|err| format!("failed to serialize desktop prefs: {err}"))?;
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&tmp, payload).map_err(|err| format!("failed to write temp desktop prefs: {err}"))?;
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to commit desktop prefs: {err}"));
    }
    Ok(())
}

pub fn load_settings() -> DesktopSettings {
    let mut settings = prefs_file_path()
        .map(|p| load_settings_from(&p))
        .unwrap_or_default();
    settings.open_at_login = is_open_at_login_enabled();
    settings
}

pub fn apply_patch(current: &DesktopSettings, patch: DesktopSettingsPatch) -> DesktopSettings {
    let mut next = current.clone();
    if let Some(v) = patch.close_to_tray {
        next.close_to_tray = v;
    }
    if let Some(v) = patch.start_minimized {
        next.start_minimized = v;
    }
    if let Some(v) = patch.auto_check_updates {
        next.auto_check_updates = v;
    }
    if let Some(skipped) = patch.skipped_version {
        next.skipped_version = skipped
            .map(|s| s.trim().trim_start_matches(['v', 'V']).to_string())
            .filter(|s| !s.is_empty());
    }
    if let Some(v) = patch.open_at_login {
        next.open_at_login = v;
    }
    next
}

pub fn save_and_apply_settings(
    current: &DesktopSettings,
    patch: DesktopSettingsPatch,
) -> Result<DesktopSettings, String> {
    let want_login = patch.open_at_login;
    let mut next = apply_patch(current, patch);

    if let Some(enable_login) = want_login {
        set_open_at_login(enable_login)?;
        next.open_at_login = enable_login;
    }

    if let Some(path) = prefs_file_path() {
        save_settings_to(&path, &next)?;
    }
    Ok(next)
}

/* ── Cross-platform Open at Login ── */

#[cfg(target_os = "macos")]
fn launch_agent_path() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|h| {
            PathBuf::from(h)
                .join("Library")
                .join("LaunchAgents")
                .join(format!("{LAUNCH_AGENT_LABEL}.plist"))
        })
}

#[cfg(target_os = "macos")]
fn build_macos_plist(executable: &str) -> String {
    let escaped = executable
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{escaped}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
"#
    )
}

#[cfg(target_os = "linux")]
fn linux_autostart_path() -> Option<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(|h| PathBuf::from(h).join(".config"))
        })
        .map(|cfg| cfg.join("autostart").join("knowns.desktop"))
}

pub fn is_open_at_login_enabled() -> bool {
    #[cfg(target_os = "macos")]
    {
        launch_agent_path().is_some_and(|p| p.is_file())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "Knowns",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .is_ok_and(|out| out.status.success())
    }
    #[cfg(target_os = "linux")]
    {
        linux_autostart_path().is_some_and(|p| p.is_file())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        false
    }
}

pub fn set_open_at_login(enabled: bool) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|err| format!("cannot resolve current executable: {err}"))?;
    let exe_str = exe.to_string_lossy().to_string();

    #[cfg(target_os = "macos")]
    {
        let path = launch_agent_path()
            .ok_or_else(|| "cannot resolve ~/Library/LaunchAgents directory".to_string())?;
        if enabled {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("failed to create LaunchAgents dir: {err}"))?;
            }
            fs::write(&path, build_macos_plist(&exe_str))
                .map_err(|err| format!("failed to write LaunchAgent plist: {err}"))?;
        } else if path.exists() {
            fs::remove_file(&path)
                .map_err(|err| format!("failed to remove LaunchAgent plist: {err}"))?;
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let quoted = format!("\"{exe_str}\"");
        let args: Vec<&str> = if enabled {
            vec![
                "add",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "Knowns",
                "/t",
                "REG_SZ",
                "/d",
                &quoted,
                "/f",
            ]
        } else {
            vec![
                "delete",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "Knowns",
                "/f",
            ]
        };
        let output = std::process::Command::new("reg")
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|err| format!("failed to run reg.exe: {err}"))?;
        if enabled && !output.status.success() {
            return Err(format!(
                "failed to enable launch at login: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let path = linux_autostart_path()
            .ok_or_else(|| "cannot resolve ~/.config/autostart directory".to_string())?;
        if enabled {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("failed to create autostart dir: {err}"))?;
            }
            let entry = format!(
                "[Desktop Entry]\nType=Application\nName=Knowns\nExec=\"{exe_str}\"\nX-GNOME-Autostart-enabled=true\n"
            );
            fs::write(&path, entry)
                .map_err(|err| format!("failed to write desktop autostart entry: {err}"))?;
        } else if path.exists() {
            fs::remove_file(&path)
                .map_err(|err| format!("failed to remove desktop autostart entry: {err}"))?;
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        let _ = (enabled, exe_str);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn defaults_and_persistence_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let file = tmp.path().join("desktop-prefs.json");

        // Missing file yields defaults.
        let initial = load_settings_from(&file);
        assert!(initial.close_to_tray);
        assert!(!initial.start_minimized);
        assert!(initial.auto_check_updates);
        assert_eq!(initial.skipped_version, None);

        let updated = apply_patch(
            &initial,
            DesktopSettingsPatch {
                close_to_tray: Some(false),
                start_minimized: Some(true),
                auto_check_updates: Some(false),
                skipped_version: Some(Some("v0.38.0".into())),
                open_at_login: Some(true),
            },
        );
        save_settings_to(&file, &updated).unwrap();

        let reloaded = load_settings_from(&file);
        assert!(!reloaded.close_to_tray);
        assert!(reloaded.start_minimized);
        assert!(!reloaded.auto_check_updates);
        assert_eq!(reloaded.skipped_version.as_deref(), Some("0.38.0"));
        assert!(reloaded.open_at_login);

        // Explicit null clears skippedVersion while preserving other fields.
        let cleared_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"skippedVersion": null}"#).unwrap();
        let cleared = apply_patch(&reloaded, cleared_patch);
        assert_eq!(cleared.skipped_version, None);
        assert!(!cleared.close_to_tray);
        assert!(cleared.start_minimized);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_plist_escapes_xml_characters() {
        let plist = build_macos_plist("/Applications/Knowns & Dev.app/Contents/MacOS/knowns");
        assert!(plist.contains("<string>dev.knowns.desktop</string>"));
        assert!(plist.contains("Knowns &amp; Dev.app"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
    }
}
