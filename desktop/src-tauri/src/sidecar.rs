use crate::sync;
use std::fmt;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const HERDR_CORE_VERSION: &str = "0.1.20";
pub const HERDR_CORE_SESSION: &str = "knowns-v0.1.20";

const HERDR_CORE_MIN_BINARY_BYTES: u64 = 1024;
const HERDR_CORE_STUB_MARKER: &[u8] = b"KNOWNS_HERDR_CORE_PLACEHOLDER_STUB";
const HERDR_CORE_STUB_PROBE_BYTES: usize = 512;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);
const SHUTDOWN_HTTP_TIMEOUT: Duration = Duration::from_secs(1);
const SHUTDOWN_GRACE_WAIT: Duration = Duration::from_millis(800);
const SERVER_URL_PREFIX: &str = "KNOWNS_SERVER_URL=";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug)]
pub enum SidecarError {
    BinaryNotFound(Vec<PathBuf>),
    SyncFailed(sync::SyncError),
    SpawnFailed(std::io::Error),
    StartupTimeout(Duration),
    ExitedEarly(Option<i32>),
    HealthCheckFailed(String),
}

impl fmt::Display for SidecarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BinaryNotFound(checked) => {
                let paths = checked
                    .iter()
                    .map(|p| p.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ");
                write!(
                    f,
                    "could not locate bundled `knowns` sidecar binary (checked: {paths})"
                )
            }
            Self::SyncFailed(err) => write!(f, "failed to sync bundled binary: {err}"),
            Self::SpawnFailed(err) => write!(f, "failed to spawn sidecar process: {err}"),
            Self::StartupTimeout(d) => write!(
                f,
                "timed out after {}s waiting for sidecar KNOWNS_SERVER_URL",
                d.as_secs()
            ),
            Self::ExitedEarly(code) => write!(
                f,
                "sidecar process exited before reporting server URL (exit code: {:?})",
                code
            ),
            Self::HealthCheckFailed(msg) => write!(f, "sidecar health check failed: {msg}"),
        }
    }
}

impl std::error::Error for SidecarError {}

struct RunningSidecar {
    child: Child,
    server_url: String,
}

/// Owns the spawned `knowns` sidecar child process and guarantees clean termination on shutdown or drop.
pub struct SidecarManager {
    inner: Mutex<Option<RunningSidecar>>,
    server_url: String,
    synced_binary_path: PathBuf,
    cli_sync_status: String,
    herdr_core_bin: Option<PathBuf>,
}

fn format_sync_status(status: &sync::SyncStatus) -> String {
    match status {
        sync::SyncStatus::Synced => "synced".to_string(),
        sync::SyncStatus::UpToDate => "up_to_date".to_string(),
        sync::SyncStatus::SkippedNewerInstalled { installed, .. } => {
            format!("newer_installed:{installed}")
        }
        sync::SyncStatus::SkippedLocked { .. } => "locked".to_string(),
    }
}

impl SidecarManager {
    /// Resolves the sidecar binary, syncs it to the stable per-user bin directory, spawns
    /// `<sidecar> browser --desktop-sidecar`, waits for `KNOWNS_SERVER_URL=http://127.0.0.1:<port>`,
    /// and verifies `GET <url>/api/health` returns HTTP 200.
    ///
    /// Note: `herdr-core` is NEVER spawned here — its bundled path (when present and valid) is
    /// passed to the `knowns` sidecar via environment variables so workers start lazily on demand.
    pub fn start(
        exe_dir: Option<&Path>,
        resource_dir: Option<&Path>,
        app_version: &str,
    ) -> Result<Self, SidecarError> {
        let sidecar_bin = locate_sidecar_binary(exe_dir, resource_dir)?;
        let sync_outcome =
            sync::sync_binary(&sidecar_bin, app_version).map_err(SidecarError::SyncFailed)?;
        let cli_sync_status = format_sync_status(&sync_outcome.status);
        let herdr_core_bin = resolve_herdr_core_binary(exe_dir, resource_dir);
        let mut mgr = Self::spawn_and_wait_with_herdr_core(
            &sidecar_bin,
            sync_outcome.path,
            herdr_core_bin,
            STARTUP_TIMEOUT,
        )?;
        mgr.cli_sync_status = cli_sync_status;
        Ok(mgr)
    }

    /// Lower-level startup entry point used by tests (without bundled `herdr-core`).
    pub fn spawn_and_wait(
        sidecar_bin: &Path,
        synced_binary_path: PathBuf,
        timeout: Duration,
    ) -> Result<Self, SidecarError> {
        Self::spawn_and_wait_with_herdr_core(sidecar_bin, synced_binary_path, None, timeout)
    }

    /// Lower-level startup entry point injecting optional bundled `herdr-core` environment metadata
    /// into the `knowns` server sidecar without eagerly spawning `herdr-core`.
    pub fn spawn_and_wait_with_herdr_core(
        sidecar_bin: &Path,
        synced_binary_path: PathBuf,
        herdr_core_bin: Option<PathBuf>,
        timeout: Duration,
    ) -> Result<Self, SidecarError> {
        let mut cmd = Command::new(sidecar_bin);
        cmd.args(["browser", "--desktop-sidecar"])
            .env("KNOWNS_DESKTOP_MODE", "1")
            .env("KNOWNS_SYNCED_BIN", &synced_binary_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        apply_herdr_core_env(&mut cmd, herdr_core_bin.as_deref());

        if let Ok(dev_url) = std::env::var("KNOWNS_DEV_UI_URL") {
            let trimmed = dev_url.trim();
            if !trimmed.is_empty() {
                let merged = match std::env::var("KNOWNS_ALLOWED_ORIGINS") {
                    Ok(existing) if !existing.trim().is_empty() => format!("{existing},{trimmed}"),
                    _ => trimmed.to_string(),
                };
                cmd.env("KNOWNS_ALLOWED_ORIGINS", merged);
            }
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(SidecarError::SpawnFailed)?;

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        if let Some(stderr_pipe) = stderr {
            thread::spawn(move || {
                let reader = BufReader::new(stderr_pipe);
                for line in reader.lines().map_while(Result::ok) {
                    eprintln!("[knowns-sidecar] {line}");
                }
            });
        }

        let (tx, rx) = mpsc::channel::<String>();
        if let Some(stdout_pipe) = stdout {
            thread::spawn(move || {
                let reader = BufReader::new(stdout_pipe);
                let mut sent = false;
                for line in reader.lines().map_while(Result::ok) {
                    if !sent {
                        if let Some(url) = parse_server_url_line(&line) {
                            let _ = tx.send(url);
                            sent = true;
                            continue;
                        }
                    }
                    // Continue draining stdout so the sidecar never blocks on a full pipe.
                    eprintln!("[knowns-sidecar] {line}");
                }
            });
        }

        let server_url = match rx.recv_timeout(timeout) {
            Ok(url) => url,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                terminate_child(&mut child);
                return Err(SidecarError::StartupTimeout(timeout));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let code = child.wait().ok().and_then(|s| s.code());
                return Err(SidecarError::ExitedEarly(code));
            }
        };

        if let Err(err) = verify_health(&server_url, HEALTH_TIMEOUT) {
            terminate_child(&mut child);
            return Err(err);
        }

        Ok(Self {
            inner: Mutex::new(Some(RunningSidecar {
                child,
                server_url: server_url.clone(),
            })),
            server_url,
            synced_binary_path,
            cli_sync_status: "synced".to_string(),
            herdr_core_bin,
        })
    }

    pub fn server_url(&self) -> &str {
        &self.server_url
    }

    pub fn synced_binary_path(&self) -> &Path {
        &self.synced_binary_path
    }

    pub fn cli_sync_status(&self) -> &str {
        &self.cli_sync_status
    }

    pub fn herdr_core_bin(&self) -> Option<&Path> {
        self.herdr_core_bin.as_deref()
    }

    /// Idempotent clean shutdown: attempts graceful `POST /api/shutdown`, waits briefly for clean
    /// exit, then kills and reaps the child process so zero orphaned processes survive.
    pub fn shutdown(&self) {
        let running = match self.inner.lock() {
            Ok(mut guard) => guard.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };

        let Some(mut running) = running else {
            return;
        };

        let _ = send_loopback_http(
            &running.server_url,
            "POST",
            "/api/shutdown",
            SHUTDOWN_HTTP_TIMEOUT,
        );

        let deadline = Instant::now() + SHUTDOWN_GRACE_WAIT;
        while Instant::now() < deadline {
            match running.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(40)),
                Err(_) => break,
            }
        }

        terminate_child(&mut running.child);
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn terminate_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Injects pinned `herdr-core` metadata into the `knowns` server sidecar environment.
/// Never spawns `herdr-core`; the `knowns` server starts it lazily only on worker use.
pub fn apply_herdr_core_env(cmd: &mut Command, herdr_core_bin: Option<&Path>) {
    cmd.env("KNOWNS_HERDR_CORE_VERSION", HERDR_CORE_VERSION)
        .env("KNOWNS_HERDR_CORE_SESSION", HERDR_CORE_SESSION);
    if let Some(bin) = herdr_core_bin {
        cmd.env("KNOWNS_HERDR_CORE_BIN", bin);
    } else {
        cmd.env_remove("KNOWNS_HERDR_CORE_BIN");
    }
}

fn herdr_core_plain_filename() -> &'static str {
    if cfg!(windows) {
        "herdr-core.exe"
    } else {
        "herdr-core"
    }
}

fn herdr_core_triple_filename() -> Option<String> {
    let target_triple = option_env!("KNOWNS_TARGET_TRIPLE").unwrap_or("");
    if target_triple.is_empty() {
        return None;
    }
    if cfg!(windows) {
        Some(format!("herdr-core-{target_triple}.exe"))
    } else {
        Some(format!("herdr-core-{target_triple}"))
    }
}

/// Returns true iff `path` is a real `herdr-core` executable rather than a dev/CI placeholder stub.
/// Rejects files smaller than `HERDR_CORE_MIN_BINARY_BYTES` (1024 bytes) or containing the stub marker.
pub fn is_valid_herdr_core_binary(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() < HERDR_CORE_MIN_BINARY_BYTES {
        return false;
    }

    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; HERDR_CORE_STUB_PROBE_BYTES];
    let Ok(n) = file.read(&mut header) else {
        return false;
    };
    !header[..n]
        .windows(HERDR_CORE_STUB_MARKER.len())
        .any(|w| w == HERDR_CORE_STUB_MARKER)
}

/// Pure helper resolving a bundled `herdr-core` binary relative to `exe_dir`:
/// - macOS bundle: `<exe_dir>/herdr-core` (`Contents/MacOS/herdr-core`)
/// - Windows bundle: `<exe_dir>/herdr-core.exe`
/// - Dev/triple layouts: `<exe_dir>/herdr-core-<triple>[.exe]`, `<exe_dir>/binaries/herdr-core[.exe]`,
///   and `<exe_dir>/binaries/herdr-core-<triple>[.exe]`
///
/// Rejects tiny placeholder stubs so dev stubs are never passed to the `knowns` sidecar.
pub fn resolve_bundled_herdr_core_path(exe_dir: &Path) -> Option<PathBuf> {
    let plain = herdr_core_plain_filename();
    let triple = herdr_core_triple_filename();

    let mut candidates = Vec::with_capacity(4);
    candidates.push(exe_dir.join(plain));
    if let Some(ref tname) = triple {
        candidates.push(exe_dir.join(tname));
    }
    let binaries_dir = exe_dir.join("binaries");
    candidates.push(binaries_dir.join(plain));
    if let Some(ref tname) = triple {
        candidates.push(binaries_dir.join(tname));
    }

    candidates
        .into_iter()
        .find(|candidate| is_valid_herdr_core_binary(candidate))
}

/// Resolves the `herdr-core` executable path across explicit override, app bundle, resources,
/// and local dev manifest `binaries/`, rejecting placeholder stubs.
pub fn resolve_herdr_core_binary(
    exe_dir: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(env_bin) = std::env::var_os("KNOWNS_HERDR_CORE_BIN") {
        if !env_bin.is_empty() {
            let p = PathBuf::from(env_bin);
            if is_valid_herdr_core_binary(&p) {
                return Some(p);
            }
        }
    }

    if let Some(dir) = exe_dir {
        if let Some(found) = resolve_bundled_herdr_core_path(dir) {
            return Some(found);
        }
    }

    if let Some(dir) = resource_dir {
        if let Some(found) = resolve_bundled_herdr_core_path(dir) {
            return Some(found);
        }
    }

    if let Some(manifest_dir) = option_env!("CARGO_MANIFEST_DIR") {
        if let Some(found) = resolve_bundled_herdr_core_path(Path::new(manifest_dir)) {
            return Some(found);
        }
    }

    None
}

/// Resolves the sidecar executable path:
/// 1. `KNOWNS_SIDECAR_BIN` environment variable (dev/test override)
/// 2. Bundled Tauri `externalBin` adjacent to the executable (`knowns[.exe]` or `knowns-<triple>[.exe]`)
/// 3. Resource directory `binaries/` fallbacks
/// 4. Dev cargo manifest `binaries/` fallback
pub fn locate_sidecar_binary(
    exe_dir: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Result<PathBuf, SidecarError> {
    let mut checked = Vec::new();

    if let Some(env_bin) = std::env::var_os("KNOWNS_SIDECAR_BIN") {
        if !env_bin.is_empty() {
            let p = PathBuf::from(env_bin);
            if p.is_file() {
                return Ok(p);
            }
            checked.push(p);
        }
    }

    let plain_name = sync::binary_filename();
    let target_triple = option_env!("KNOWNS_TARGET_TRIPLE").unwrap_or("");
    let triple_name = if target_triple.is_empty() {
        None
    } else if cfg!(windows) {
        Some(format!("knowns-{target_triple}.exe"))
    } else {
        Some(format!("knowns-{target_triple}"))
    };

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = exe_dir {
        search_dirs.push(dir.to_path_buf());
        search_dirs.push(dir.join("binaries"));
    }
    if let Some(dir) = resource_dir {
        search_dirs.push(dir.to_path_buf());
        search_dirs.push(dir.join("binaries"));
    }
    if let Some(manifest_dir) = option_env!("CARGO_MANIFEST_DIR") {
        search_dirs.push(PathBuf::from(manifest_dir).join("binaries"));
    }

    for dir in search_dirs {
        let plain = dir.join(plain_name);
        if plain.is_file() {
            return Ok(plain);
        }
        checked.push(plain);

        if let Some(ref tname) = triple_name {
            let suffixed = dir.join(tname);
            if suffixed.is_file() {
                return Ok(suffixed);
            }
            checked.push(suffixed);
        }
    }

    Err(SidecarError::BinaryNotFound(checked))
}

/// Extracts and strictly validates `KNOWNS_SERVER_URL=http://127.0.0.1:<port>` from a stdout line.
/// Rejects non-loopback hosts, invalid ports, paths, queries, or non-HTTP schemes.
pub fn parse_server_url_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    let raw_url = trimmed.strip_prefix(SERVER_URL_PREFIX)?.trim();
    let port = parse_loopback_port(raw_url)?;
    Some(format!("http://127.0.0.1:{port}"))
}

/// Parses an exact `http://127.0.0.1:<port>` URL and returns its non-zero TCP port.
pub fn parse_loopback_port(url: &str) -> Option<u16> {
    let rest = url.strip_prefix("http://127.0.0.1:")?;
    let port_str = rest.strip_suffix('/').unwrap_or(rest);
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = port_str.parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    Some(port)
}

/// Polls `GET <server_url>/api/health` until HTTP 200 is returned or `timeout` elapses.
pub fn verify_health(server_url: &str, timeout: Duration) -> Result<(), SidecarError> {
    let deadline = Instant::now() + timeout;
    let mut last_error = String::from("no response");

    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let attempt_timeout = remaining.min(Duration::from_millis(500));
        match send_loopback_http(server_url, "GET", "/api/health", attempt_timeout) {
            Ok(200) => return Ok(()),
            Ok(status) => {
                last_error = format!("unexpected HTTP status {status}");
            }
            Err(err) => {
                last_error = err;
            }
        }
        thread::sleep(Duration::from_millis(80));
    }

    Err(SidecarError::HealthCheckFailed(last_error))
}

/// Performs a lightweight loopback HTTP/1.1 request directly against `127.0.0.1:<port>`,
/// bypassing system HTTP proxies and working safely in both sync (`Drop`) and async contexts.
fn send_loopback_http(
    server_url: &str,
    method: &str,
    path: &str,
    timeout: Duration,
) -> Result<u16, String> {
    let port = parse_loopback_port(server_url)
        .ok_or_else(|| format!("invalid loopback server URL: {server_url}"))?;
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);

    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("connect {addr}: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("write {method} {path}: {e}"))?;
    let _ = stream.flush();

    let mut buf = [0u8; 256];
    let n = stream
        .read(&mut buf)
        .map_err(|e| format!("read {method} {path}: {e}"))?;
    if n == 0 {
        return Err("empty HTTP response".to_string());
    }

    let head = String::from_utf8_lossy(&buf[..n]);
    let status_line = head.lines().next().unwrap_or("");
    parse_http_status_code(status_line)
        .ok_or_else(|| format!("malformed HTTP status line: {status_line}"))
}

fn parse_http_status_code(status_line: &str) -> Option<u16> {
    let mut parts = status_line.split_whitespace();
    let proto = parts.next()?;
    if !proto.starts_with("HTTP/1.") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn parses_valid_server_url_lines() {
        assert_eq!(
            parse_server_url_line("KNOWNS_SERVER_URL=http://127.0.0.1:54321"),
            Some("http://127.0.0.1:54321".to_string())
        );
        assert_eq!(
            parse_server_url_line("  KNOWNS_SERVER_URL=http://127.0.0.1:8080/  \r\n"),
            Some("http://127.0.0.1:8080".to_string())
        );
    }

    #[test]
    fn rejects_invalid_or_non_loopback_server_urls() {
        assert_eq!(parse_server_url_line("Starting server..."), None);
        assert_eq!(
            parse_server_url_line("KNOWNS_SERVER_URL=http://0.0.0.0:6420"),
            None
        );
        assert_eq!(
            parse_server_url_line("KNOWNS_SERVER_URL=http://example.com:6420"),
            None
        );
        assert_eq!(
            parse_server_url_line("KNOWNS_SERVER_URL=https://127.0.0.1:6420"),
            None
        );
        assert_eq!(
            parse_server_url_line("KNOWNS_SERVER_URL=http://127.0.0.1:0"),
            None
        );
        assert_eq!(
            parse_server_url_line("KNOWNS_SERVER_URL=http://127.0.0.1:99999"),
            None
        );
        assert_eq!(
            parse_server_url_line("KNOWNS_SERVER_URL=http://127.0.0.1:6420/evil"),
            None
        );
    }

    #[test]
    fn verifies_health_endpoint_against_loopback_listener() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 512];
                let _ = stream.read(&mut req);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
                );
            }
        });

        let url = format!("http://127.0.0.1:{port}");
        verify_health(&url, Duration::from_secs(2)).expect("health check should pass");
        handle.join().unwrap();
    }

    #[test]
    fn health_check_fails_on_non_200_status() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            // Serve 503 a few times until test timeout expires
            let _ = listener.set_nonblocking(false);
            for _ in 0..5 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req = [0u8; 512];
                    let _ = stream.read(&mut req);
                    let _ = stream.write_all(
                        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
                    );
                }
            }
        });

        let url = format!("http://127.0.0.1:{port}");
        let err = verify_health(&url, Duration::from_millis(250)).unwrap_err();
        assert!(matches!(err, SidecarError::HealthCheckFailed(_)));
        drop(handle);
    }

    #[cfg(unix)]
    #[test]
    fn spawns_mock_sidecar_verifies_env_and_shuts_down_cleanly() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use tempfile::TempDir;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let shutdown_called = Arc::new(AtomicBool::new(false));
        let shutdown_flag = Arc::clone(&shutdown_called);

        let server_thread = thread::spawn(move || {
            for _ in 0..4 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 512];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("POST /api/shutdown") {
                        shutdown_flag.store(true, Ordering::SeqCst);
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
                        break;
                    } else if req.starts_with("GET /api/health") {
                        let _ = stream.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
                        );
                    }
                }
            }
        });

        let tmp = TempDir::new().unwrap();
        let env_dump = tmp.path().join("env.txt");
        let script = tmp.path().join("mock-knowns");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$KNOWNS_DESKTOP_MODE\" \"$KNOWNS_SYNCED_BIN\" \"$*\" > \"{}\"\necho \"KNOWNS_SERVER_URL=http://127.0.0.1:{port}\"\nsleep 30\n",
                env_dump.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let fake_synced = tmp.path().join("synced-knowns");
        let manager = SidecarManager::spawn_and_wait(&script, fake_synced.clone(), Duration::from_secs(5))
            .expect("mock sidecar should boot and pass health check");

        assert_eq!(manager.server_url(), format!("http://127.0.0.1:{port}"));
        assert_eq!(manager.synced_binary_path(), fake_synced.as_path());

        let captured = fs::read_to_string(&env_dump).unwrap();
        assert_eq!(
            captured.trim(),
            format!("1|{}|browser --desktop-sidecar", fake_synced.display())
        );

        manager.shutdown();
        // Calling shutdown a second time must be a safe no-op.
        manager.shutdown();
        server_thread.join().unwrap();
        assert!(shutdown_called.load(Ordering::SeqCst));
    }

    #[test]
    fn resolves_bundled_herdr_core_adjacent_and_in_dev_binaries_dir() {
        use tempfile::TempDir;

        let tmp = TempDir::new().unwrap();
        let real_bytes = vec![0x7fu8; 2048];

        // 1. Adjacent binary (`Contents/MacOS/herdr-core` on macOS, `herdr-core.exe` on Windows)
        let adjacent = tmp.path().join(herdr_core_plain_filename());
        fs::write(&adjacent, &real_bytes).unwrap();
        assert_eq!(
            resolve_bundled_herdr_core_path(tmp.path()),
            Some(adjacent.clone())
        );

        // 2. Dev `binaries/herdr-core-<triple>` layout when adjacent binary is absent
        fs::remove_file(&adjacent).unwrap();
        let binaries_dir = tmp.path().join("binaries");
        fs::create_dir_all(&binaries_dir).unwrap();
        let dev_name = herdr_core_triple_filename()
            .unwrap_or_else(|| herdr_core_plain_filename().to_string());
        let dev_bin = binaries_dir.join(dev_name);
        fs::write(&dev_bin, &real_bytes).unwrap();
        assert_eq!(
            resolve_bundled_herdr_core_path(tmp.path()),
            Some(dev_bin)
        );
    }

    #[test]
    fn rejects_tiny_and_marker_placeholder_herdr_core_stubs() {
        use tempfile::TempDir;

        let tmp = TempDir::new().unwrap();
        let adjacent = tmp.path().join(herdr_core_plain_filename());

        // Tiny shell stub (< 1024 bytes) must be rejected.
        fs::write(&adjacent, b"#!/bin/sh\necho stub\nexit 1\n").unwrap();
        assert!(!is_valid_herdr_core_binary(&adjacent));
        assert_eq!(resolve_bundled_herdr_core_path(tmp.path()), None);

        // Empty stub (Windows dev placeholder) must be rejected.
        fs::write(&adjacent, b"").unwrap();
        assert!(!is_valid_herdr_core_binary(&adjacent));
        assert_eq!(resolve_bundled_herdr_core_path(tmp.path()), None);

        // Even a padded >= 1024-byte stub carrying the placeholder marker must be rejected.
        let mut padded_stub = b"#!/bin/sh\n# KNOWNS_HERDR_CORE_PLACEHOLDER_STUB\n".to_vec();
        padded_stub.resize(2048, b' ');
        fs::write(&adjacent, &padded_stub).unwrap();
        assert!(!is_valid_herdr_core_binary(&adjacent));
        assert_eq!(resolve_bundled_herdr_core_path(tmp.path()), None);

        // A valid binary in `binaries/` is still discovered when adjacent file is a stub.
        let binaries_dir = tmp.path().join("binaries");
        fs::create_dir_all(&binaries_dir).unwrap();
        let real_bin = binaries_dir.join(herdr_core_plain_filename());
        fs::write(&real_bin, vec![0xabu8; 2048]).unwrap();
        assert_eq!(
            resolve_bundled_herdr_core_path(tmp.path()),
            Some(real_bin)
        );
    }

    #[cfg(unix)]
    #[test]
    fn injects_herdr_core_env_lazily_without_spawning_herdr_core() {
        use std::os::unix::fs::PermissionsExt;
        use tempfile::TempDir;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let server_thread = thread::spawn(move || {
            for _ in 0..4 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 512];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("POST /api/shutdown") {
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
                        break;
                    } else if req.starts_with("GET /api/health") {
                        let _ = stream.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
                        );
                    }
                }
            }
        });

        let tmp = TempDir::new().unwrap();
        let env_dump = tmp.path().join("herdr-env.txt");
        let herdr_invoked_marker = tmp.path().join("herdr-was-spawned");

        // Fake `herdr-core` binary >= 1024 bytes that would create a marker file if ever executed.
        let fake_herdr = tmp.path().join("herdr-core");
        let mut fake_herdr_script = format!(
            "#!/bin/sh\ntouch \"{}\"\n",
            herdr_invoked_marker.display()
        );
        while fake_herdr_script.len() < 1200 {
            fake_herdr_script.push_str("# padding\n");
        }
        fs::write(&fake_herdr, fake_herdr_script).unwrap();
        fs::set_permissions(&fake_herdr, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_valid_herdr_core_binary(&fake_herdr));

        let script = tmp.path().join("mock-knowns");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$KNOWNS_HERDR_CORE_BIN\" \"$KNOWNS_HERDR_CORE_VERSION\" \"$KNOWNS_HERDR_CORE_SESSION\" > \"{}\"\necho \"KNOWNS_SERVER_URL=http://127.0.0.1:{port}\"\nsleep 30\n",
                env_dump.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let fake_synced = tmp.path().join("synced-knowns");
        let manager = SidecarManager::spawn_and_wait_with_herdr_core(
            &script,
            fake_synced,
            Some(fake_herdr.clone()),
            Duration::from_secs(5),
        )
        .expect("mock sidecar should boot with herdr-core env");

        assert_eq!(manager.herdr_core_bin(), Some(fake_herdr.as_path()));
        let captured = fs::read_to_string(&env_dump).unwrap();
        assert_eq!(
            captured.trim(),
            format!(
                "{}|{}|{}",
                fake_herdr.display(),
                HERDR_CORE_VERSION,
                HERDR_CORE_SESSION
            )
        );
        // Critical D1 invariant: desktop shell must NEVER spawn herdr-core eagerly at startup.
        assert!(
            !herdr_invoked_marker.exists(),
            "herdr-core must never be spawned during desktop sidecar startup"
        );

        manager.shutdown();
        server_thread.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn omits_herdr_core_bin_env_when_unavailable() {
        use std::os::unix::fs::PermissionsExt;
        use tempfile::TempDir;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let server_thread = thread::spawn(move || {
            for _ in 0..4 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 512];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("POST /api/shutdown") {
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
                        break;
                    } else if req.starts_with("GET /api/health") {
                        let _ = stream.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
                        );
                    }
                }
            }
        });

        let tmp = TempDir::new().unwrap();
        let env_dump = tmp.path().join("herdr-env-none.txt");
        let script = tmp.path().join("mock-knowns");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\nprintf '%s|%s|%s\\n' \"${{KNOWNS_HERDR_CORE_BIN:-UNSET}}\" \"$KNOWNS_HERDR_CORE_VERSION\" \"$KNOWNS_HERDR_CORE_SESSION\" > \"{}\"\necho \"KNOWNS_SERVER_URL=http://127.0.0.1:{port}\"\nsleep 30\n",
                env_dump.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let manager = SidecarManager::spawn_and_wait_with_herdr_core(
            &script,
            tmp.path().join("synced-knowns"),
            None,
            Duration::from_secs(5),
        )
        .expect("mock sidecar should boot without herdr-core");

        assert_eq!(manager.herdr_core_bin(), None);
        let captured = fs::read_to_string(&env_dump).unwrap();
        assert_eq!(
            captured.trim(),
            format!("UNSET|{HERDR_CORE_VERSION}|{HERDR_CORE_SESSION}")
        );

        manager.shutdown();
        server_thread.join().unwrap();
    }
}
