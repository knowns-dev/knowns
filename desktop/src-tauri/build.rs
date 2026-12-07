use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=binaries");
    println!("cargo:rerun-if-env-changed=KNOWNS_REQUIRE_SIDECAR");

    ensure_sidecar_binary();
    tauri_build::build();
}

/// Tauri validates `bundle.externalBin` paths at compile time (`binaries/knowns-<target-triple>[.exe]`).
/// During release packaging, CI places the compiled `knowns` binary here before running `tauri build`.
/// For local `cargo check` / `cargo test` / `cargo clippy` before a binary is compiled, create a tiny
/// gitignored stub unless `KNOWNS_REQUIRE_SIDECAR=1` is set.
fn ensure_sidecar_binary() {
    let target = match std::env::var("TARGET") {
        Ok(t) if !t.is_empty() => t,
        _ => return,
    };
    println!("cargo:rustc-env=KNOWNS_TARGET_TRIPLE={target}");

    let ext = if target.contains("windows") { ".exe" } else { "" };
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string()),
    );
    let bin_dir = manifest_dir.join("binaries");
    let sidecar_path = bin_dir.join(format!("knowns-{target}{ext}"));

    if sidecar_path.exists() {
        return;
    }

    if std::env::var("KNOWNS_REQUIRE_SIDECAR").ok().as_deref() == Some("1") {
        panic!(
            "Missing required sidecar binary at {}. Build and copy the `knowns` binary before running `tauri build`.",
            sidecar_path.display()
        );
    }

    if let Err(err) = fs::create_dir_all(&bin_dir) {
        panic!("Failed to create {}: {err}", bin_dir.display());
    }

    let stub: &[u8] = if target.contains("windows") {
        b""
    } else {
        b"#!/bin/sh\necho \"knowns sidecar placeholder; set KNOWNS_SIDECAR_BIN or copy the compiled binary\" >&2\nexit 1\n"
    };

    if let Err(err) = fs::write(&sidecar_path, stub) {
        panic!(
            "Failed to write placeholder sidecar {}: {err}",
            sidecar_path.display()
        );
    }

    #[cfg(unix)]
    if !target.contains("windows") {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(mut perms) = fs::metadata(&sidecar_path).map(|m| m.permissions()) {
            perms.set_mode(0o755);
            let _ = fs::set_permissions(&sidecar_path, perms);
        }
    }

    println!(
        "cargo:warning=Created gitignored dev placeholder sidecar at {}. Set KNOWNS_SIDECAR_BIN or copy the compiled `knowns` binary for packaging.",
        sidecar_path.display()
    );
}
