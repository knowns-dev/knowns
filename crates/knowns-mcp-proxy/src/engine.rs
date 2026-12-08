use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::paths::global_root;

#[cfg(windows)]
const ENGINE_NAMES: &[&str] = &["knowns-engine.exe", "knowns.exe"];
#[cfg(not(windows))]
const ENGINE_NAMES: &[&str] = &["knowns-engine", "knowns"];

#[cfg(windows)]
mod win_flags {
    pub const DETACHED_PROCESS: u32 = 0x0000_0008;
    pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    pub const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
}

fn is_same_executable(candidate: &Path, self_exe: Option<&Path>) -> bool {
    let Some(self_path) = self_exe else {
        return false;
    };
    match (fs::canonicalize(candidate), fs::canonicalize(self_path)) {
        (Ok(a), Ok(b)) => a == b,
        _ => candidate == self_path,
    }
}

fn is_usable_file(p: &Path, self_exe: Option<&Path>) -> bool {
    p.is_file() && !is_same_executable(p, self_exe)
}

/// Locates the `knowns` engine binary used for spawning `__runtime run`, fallback `mcp --stdio`,
/// or D10 launcher handoff.
pub fn find_engine(explicit: Option<&str>) -> Option<PathBuf> {
    let self_exe = env::current_exe().ok();

    if let Some(p) = explicit.filter(|s| !s.trim().is_empty()) {
        let pb = PathBuf::from(p.trim());
        if is_usable_file(&pb, self_exe.as_deref()) {
            return Some(pb);
        }
    }

    if let Ok(env_bin) = env::var("KNOWNS_ENGINE_BIN") {
        let trimmed = env_bin.trim();
        if !trimmed.is_empty() {
            let pb = PathBuf::from(trimmed);
            if is_usable_file(&pb, self_exe.as_deref()) {
                return Some(pb);
            }
        }
    }

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(ref exe) = self_exe {
        if let Some(parent) = exe.parent() {
            search_dirs.push(parent.to_path_buf());
        }
    }
    search_dirs.push(global_root().join("bin"));
    if let Some(path_os) = env::var_os("PATH") {
        search_dirs.extend(env::split_paths(&path_os));
    }

    for dir in search_dirs {
        for name in ENGINE_NAMES {
            let candidate = dir.join(name);
            if is_usable_file(&candidate, self_exe.as_deref()) {
                return Some(candidate);
            }
        }
    }

    None
}

/// Probes `<engine> --version` once (used at Hub startup when version is not pinned) to match
/// the exact version string reported by the Bun engine (e.g. `0.36.2`).
pub fn probe_engine_version(engine: &Path) -> Option<String> {
    let mut cmd = Command::new(engine);
    cmd.arg("--version")
        .env("NO_UPDATE_CHECK", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(win_flags::CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let first = text.lines().next()?.trim();
    if let Some(rest) = first.strip_prefix("knowns version ") {
        let v = rest.split_whitespace().next()?.trim();
        if !v.is_empty() {
            return Some(v.to_string());
        }
    }
    first.split_whitespace().last().map(String::from)
}

/// Spawns this binary in persistent Rust Hub daemon mode (`--daemon`), fully detached so it
/// survives the proxy process and never inherits agent stdio handles.
pub fn spawn_hub_detached(
    explicit_engine: Option<&str>,
    pinned_version: Option<&str>,
) -> Result<(), String> {
    let self_exe = env::current_exe().map_err(|e| format!("cannot locate current exe: {e}"))?;
    let mut args = vec!["--daemon".to_string()];
    if let Some(e) = explicit_engine.filter(|s| !s.trim().is_empty()) {
        args.push("--engine".to_string());
        args.push(e.to_string());
    }
    if let Some(v) = pinned_version.filter(|s| !s.trim().is_empty()) {
        args.push("--engine-version".to_string());
        args.push(v.to_string());
    }
    spawn_detached(&self_exe, &args)
}

/// Spawns any executable detached with ZERO inherited handles (`bInheritHandles = FALSE` on Windows)
/// so parent agent/shell stdout/stderr pipes are never held open by the background Hub daemon.
pub fn spawn_detached(bin: &Path, args: &[String]) -> Result<(), String> {
    #[cfg(windows)]
    {
        spawn_detached_windows_no_inherit(bin, args)
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            Command::new(bin)
                .args(args)
                .current_dir(env::temp_dir())
                .env_remove("KNOWNS_MCP_PROXY")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .pre_exec(|| {
                    if libc_setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                })
                .spawn()
                .map(|_| ())
                .map_err(|e| format!("failed to spawn detached {}: {e}", bin.display()))
        }
    }
}

#[cfg(windows)]
fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\x0b' | '"')) {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[cfg(windows)]
fn spawn_detached_windows_no_inherit(bin: &Path, args: &[String]) -> Result<(), String> {
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    type Handle = *mut c_void;
    type Bool = i32;

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: Handle,
        h_std_output: Handle,
        h_std_error: Handle,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: Handle,
        h_thread: Handle,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *const c_void,
            lp_thread_attributes: *const c_void,
            b_inherit_handles: Bool,
            dw_creation_flags: u32,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *const StartupInfoW,
            lp_process_information: *mut ProcessInformation,
        ) -> Bool;
        fn CloseHandle(h_object: Handle) -> Bool;
    }

    let app_str = bin.to_string_lossy();
    let mut cmd_str = quote_windows_arg(&app_str);
    for a in args {
        cmd_str.push(' ');
        cmd_str.push_str(&quote_windows_arg(a));
    }

    let app_wide: Vec<u16> = OsStr::new(&*app_str)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let cwd_wide: Vec<u16> = env::temp_dir()
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    // Build UTF-16 environment block omitting KNOWNS_MCP_PROXY.
    let mut env_wide: Vec<u16> = Vec::new();
    for (k, v) in env::vars_os() {
        if k.to_string_lossy().eq_ignore_ascii_case("KNOWNS_MCP_PROXY") {
            continue;
        }
        env_wide.extend(k.encode_wide());
        env_wide.push(b'=' as u16);
        env_wide.extend(v.encode_wide());
        env_wide.push(0);
    }
    env_wide.push(0);

    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;

    let try_create = |breakaway: bool| -> Result<(), std::io::Error> {
        let mut cmd_wide: Vec<u16> = OsStr::new(&cmd_str)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut flags = win_flags::DETACHED_PROCESS
            | win_flags::CREATE_NEW_PROCESS_GROUP
            | win_flags::CREATE_NO_WINDOW
            | CREATE_UNICODE_ENVIRONMENT;
        if breakaway {
            flags |= win_flags::CREATE_BREAKAWAY_FROM_JOB;
        }

        let si = StartupInfoW {
            cb: std::mem::size_of::<StartupInfoW>() as u32,
            lp_reserved: ptr::null_mut(),
            lp_desktop: ptr::null_mut(),
            lp_title: ptr::null_mut(),
            dw_x: 0,
            dw_y: 0,
            dw_x_size: 0,
            dw_y_size: 0,
            dw_x_count_chars: 0,
            dw_y_count_chars: 0,
            dw_fill_attribute: 0,
            dw_flags: 0,
            w_show_window: 0,
            cb_reserved2: 0,
            lp_reserved2: ptr::null_mut(),
            h_std_input: ptr::null_mut(),
            h_std_output: ptr::null_mut(),
            h_std_error: ptr::null_mut(),
        };

        let mut pi = ProcessInformation {
            h_process: ptr::null_mut(),
            h_thread: ptr::null_mut(),
            dw_process_id: 0,
            dw_thread_id: 0,
        };

        // bInheritHandles = 0 guarantees zero leaked stdout/stderr/pipe handles from the caller.
        let ok = unsafe {
            CreateProcessW(
                app_wide.as_ptr(),
                cmd_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                flags,
                env_wide.as_ptr() as *const c_void,
                cwd_wide.as_ptr(),
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        unsafe {
            if !pi.h_thread.is_null() {
                CloseHandle(pi.h_thread);
            }
            if !pi.h_process.is_null() {
                CloseHandle(pi.h_process);
            }
        }
        Ok(())
    };

    try_create(true)
        .or_else(|_| try_create(false))
        .map_err(|e| format!("failed to spawn detached {}: {e}", bin.display()))
}

#[cfg(unix)]
extern "C" {
    #[link_name = "setsid"]
    fn libc_setsid() -> i32;
}

/// Runs `<engine> mcp --stdio [--project <p>]` with inherited stdio and `KNOWNS_MCP_PROXY=0`,
/// returning the child's exit code.
pub fn run_fallback_stdio(engine: &Path, project: &str, cwd: &str) -> i32 {
    let mut cmd = Command::new(engine);
    cmd.args(["mcp", "--stdio"]);
    if !project.is_empty() {
        cmd.args(["--project", project]);
    }
    if !cwd.is_empty() {
        cmd.current_dir(cwd);
    }
    cmd.env("KNOWNS_MCP_PROXY", "0")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(win_flags::CREATE_NO_WINDOW);
    }

    match cmd.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(e) => {
            eprintln!(
                "knowns-mcp-proxy: failed to start fallback engine {}: {e}",
                engine.display()
            );
            1
        }
    }
}

/// D10 launcher handoff: forwards non-MCP CLI invocations to `<engine>` with `KNOWNS_LAUNCHER` set.
pub fn handoff_to_engine(engine: &Path, args: &[String]) -> i32 {
    let mut cmd = Command::new(engine);
    cmd.args(args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if let Ok(self_exe) = env::current_exe() {
        cmd.env("KNOWNS_LAUNCHER", self_exe);
    }
    match cmd.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(e) => {
            eprintln!(
                "knowns: failed to execute engine {}: {e}",
                engine.display()
            );
            127
        }
    }
}
