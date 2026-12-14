use std::fs;
use std::path::PathBuf;

const HERDR_CORE_STUB_MARKER: &str = "KNOWNS_HERDR_CORE_PLACEHOLDER_STUB";

fn main() {
    println!("cargo:rerun-if-changed=binaries");
    println!("cargo:rerun-if-changed=resources");
    println!("cargo:rerun-if-env-changed=KNOWNS_REQUIRE_SIDECAR");
    println!("cargo:rerun-if-env-changed=KNOWNS_REQUIRE_HERDR_CORE");

    ensure_sidecar_binaries();
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_desktop_info",
                "get_desktop_settings",
                "update_desktop_settings",
                "pick_project_folder",
                "update_recent_projects",
                "update_tray_status",
                "check_for_updates",
                "get_latest_update",
                "open_updater_window",
                "close_updater_window",
                "install_app_update",
                "cancel_app_update",
                "open_logs_folder",
                "restart_mcp_sessions",
                "open_external_url",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}

/// Tauri validates `bundle.externalBin` paths at compile time (`binaries/<name>-<target-triple>[.exe]`).
/// During release packaging, CI stages compiled binaries here before running `tauri build`.
/// For local `cargo check` / `cargo test` / `cargo clippy` before binaries are staged, create tiny
/// gitignored placeholders unless the corresponding `KNOWNS_REQUIRE_*` env var is set to `1`.
fn ensure_sidecar_binaries() {
    let target = match std::env::var("TARGET") {
        Ok(t) if !t.is_empty() => t,
        _ => return,
    };
    println!("cargo:rustc-env=KNOWNS_TARGET_TRIPLE={target}");

    let is_windows = target.contains("windows");
    let ext = if is_windows { ".exe" } else { "" };
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string()),
    );
    let bin_dir = manifest_dir.join("binaries");

    let require_knowns = std::env::var("KNOWNS_REQUIRE_SIDECAR").ok().as_deref() == Some("1");
    ensure_single_sidecar(
        &bin_dir,
        &format!("knowns-{target}{ext}"),
        "knowns",
        require_knowns,
        is_windows,
        b"#!/bin/sh\necho \"knowns sidecar placeholder; set KNOWNS_SIDECAR_BIN or copy the compiled binary\" >&2\nexit 1\n",
    );

    let require_herdr = std::env::var("KNOWNS_REQUIRE_HERDR_CORE").ok().as_deref() == Some("1");
    let herdr_unix_stub = format!(
        "#!/bin/sh\n# {HERDR_CORE_STUB_MARKER}\necho \"herdr-core sidecar placeholder; stage a real binary or set KNOWNS_HERDR_CORE_SOURCE\" >&2\nexit 1\n"
    );
    ensure_single_sidecar(
        &bin_dir,
        &format!("herdr-core-{target}{ext}"),
        "herdr-core",
        require_herdr,
        is_windows,
        herdr_unix_stub.as_bytes(),
    );
}

fn ensure_single_sidecar(
    bin_dir: &std::path::Path,
    filename: &str,
    label: &str,
    required: bool,
    is_windows: bool,
    unix_stub: &[u8],
) {
    let sidecar_path = bin_dir.join(filename);
    if sidecar_path.exists() {
        return;
    }

    if required {
        panic!(
            "Missing required {label} sidecar binary at {}. Stage the `{label}` binary before running `tauri build`.",
            sidecar_path.display()
        );
    }

    if let Err(err) = fs::create_dir_all(bin_dir) {
        panic!("Failed to create {}: {err}", bin_dir.display());
    }

    let stub: &[u8] = if is_windows { b"" } else { unix_stub };

    if let Err(err) = fs::write(&sidecar_path, stub) {
        panic!(
            "Failed to write placeholder {label} sidecar {}: {err}",
            sidecar_path.display()
        );
    }

    #[cfg(unix)]
    if !is_windows {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(mut perms) = fs::metadata(&sidecar_path).map(|m| m.permissions()) {
            perms.set_mode(0o755);
            let _ = fs::set_permissions(&sidecar_path, perms);
        }
    }

    println!(
        "cargo:warning=Created gitignored dev placeholder {label} sidecar at {}.",
        sidecar_path.display()
    );
}
