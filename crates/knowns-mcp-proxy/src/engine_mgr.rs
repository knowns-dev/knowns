use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::paths;
use crate::protocol::EndpointDescriptor;

#[cfg(unix)]
use crate::server_unix::is_process_alive;
#[cfg(windows)]
use crate::server_windows::is_process_alive;

const DEFAULT_ENGINE_IDLE_MS: u64 = 120_000;
const ENGINE_START_TIMEOUT: Duration = Duration::from_secs(15);
const ENGINE_STOP_GRACE: Duration = Duration::from_secs(3);
pub const BACKEND_PREFIX: &str = "backend";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn resolve_engine_idle_timeout() -> Duration {
    match env::var("KNOWNS_ENGINE_IDLE_MS") {
        Ok(raw) if !raw.trim().is_empty() => match raw.trim().parse::<u64>() {
            Ok(0) => Duration::ZERO,
            Ok(ms) => Duration::from_millis(ms),
            Err(_) => Duration::from_millis(DEFAULT_ENGINE_IDLE_MS),
        },
        _ => Duration::from_millis(DEFAULT_ENGINE_IDLE_MS),
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct RunningEngine {
    child: Child,
    stdin_guard: Option<ChildStdin>,
    descriptor: EndpointDescriptor,
    generation: u64,
}

enum EngineState {
    Sleeping,
    Starting,
    Running(Box<RunningEngine>),
    Stopping,
}

/// Manages the single on-demand Bun `knowns-engine __runtime run` child behind the Rust Hub.
///
/// Guarantees:
/// - Single-flight startup: N concurrent waking sessions spawn at most 1 Bun process.
/// - Clean idle auto-sleep: after `idle_timeout` with 0 in-flight MCP calls, 0 active UI
///   listeners, and 0 pending queue jobs, drops Bun's piped stdin (`KNOWNS_HUB_MANAGED=1`)
///   so Bun flushes audit logs, stops worker threads, removes `backend-<ver>.json`, and exits 0.
pub struct EngineManager {
    runtime_root: PathBuf,
    version: String,
    engine_bin: PathBuf,
    idle_timeout: Duration,
    state: (Mutex<EngineState>, Condvar),
    next_gen: AtomicU64,
    inflight_calls: AtomicUsize,
    last_activity_ms: AtomicU64,
}

impl EngineManager {
    pub fn new(
        runtime_root: PathBuf,
        version: String,
        engine_bin: PathBuf,
        idle_timeout: Duration,
    ) -> Self {
        Self {
            runtime_root,
            version,
            engine_bin,
            idle_timeout,
            state: (Mutex::new(EngineState::Sleeping), Condvar::new()),
            next_gen: AtomicU64::new(1),
            inflight_calls: AtomicUsize::new(0),
            last_activity_ms: AtomicU64::new(now_epoch_ms()),
        }
    }

    pub fn touch_activity(&self) {
        self.last_activity_ms
            .store(now_epoch_ms(), Ordering::SeqCst);
    }

    pub fn inc_inflight(&self) {
        self.inflight_calls.fetch_add(1, Ordering::SeqCst);
        self.touch_activity();
    }

    pub fn dec_inflight(&self) {
        let mut cur = self.inflight_calls.load(Ordering::SeqCst);
        while cur > 0 {
            match self.inflight_calls.compare_exchange(
                cur,
                cur - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(next) => cur = next,
            }
        }
        self.touch_activity();
    }

    pub fn inflight(&self) -> usize {
        self.inflight_calls.load(Ordering::SeqCst)
    }

    pub fn is_awake(&self) -> bool {
        let (lock, _) = &self.state;
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        matches!(*guard, EngineState::Running { .. })
    }

    /// Returns a running backend descriptor and generation, spawning Bun single-flight if asleep.
    pub fn ensure_awake(&self) -> Result<(EndpointDescriptor, u64), String> {
        self.touch_activity();
        let (lock, cvar) = &self.state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        loop {
            match &mut *guard {
                EngineState::Running(run) => {
                    // Verify child has not exited unexpectedly.
                    if matches!(run.child.try_wait(), Ok(None)) {
                        return Ok((run.descriptor.clone(), run.generation));
                    }
                    // Child died; clean stale backend descriptor and restart.
                    let stale_tok = run.descriptor.token.clone();
                    let stale_ver = run.descriptor.version.clone();
                    *guard = EngineState::Sleeping;
                    paths::remove_descriptor_if_owned(
                        &self.runtime_root.join("mcp"),
                        BACKEND_PREFIX,
                        &stale_ver,
                        &stale_tok,
                    );
                }
                EngineState::Starting | EngineState::Stopping => {
                    guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                EngineState::Sleeping => {
                    *guard = EngineState::Starting;
                    drop(guard);
                    break;
                }
            }
        }

        // Single-flight startup outside the lock.
        let started = self.spawn_and_wait_backend();

        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        match started {
            Ok((child, stdin_guard, descriptor)) => {
                let gen = self.next_gen.fetch_add(1, Ordering::SeqCst);
                *guard = EngineState::Running(Box::new(RunningEngine {
                    child,
                    stdin_guard,
                    descriptor: descriptor.clone(),
                    generation: gen,
                }));
                self.touch_activity();
                cvar.notify_all();
                Ok((descriptor, gen))
            }
            Err(err) => {
                *guard = EngineState::Sleeping;
                cvar.notify_all();
                Err(err)
            }
        }
    }

    fn spawn_and_wait_backend(&self) -> Result<(Child, Option<ChildStdin>, EndpointDescriptor), String> {
        let mcp_dir = self.runtime_root.join("mcp");
        let _ = fs::create_dir_all(&mcp_dir);

        // Remove any stale backend descriptor for our version before starting.
        let stale_path = paths::descriptor_path_with_prefix(&mcp_dir, BACKEND_PREFIX, &self.version);
        if let Some(old) = paths::read_descriptor_file(&stale_path) {
            if !is_process_alive(old.pid) {
                let _ = fs::remove_file(&stale_path);
            }
        }

        let mut cmd = Command::new(&self.engine_bin);
        cmd.args(["__runtime", "run"])
            .current_dir(env::temp_dir())
            .env("KNOWNS_RUNTIME_ROOT", &self.runtime_root)
            .env("KNOWNS_MCP_ENDPOINT_PREFIX", BACKEND_PREFIX)
            .env("KNOWNS_HUB_MANAGED", "1")
            .env("NO_UPDATE_CHECK", "1")
            .env_remove("KNOWNS_MCP_PROXY")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn Bun engine {}: {e}", self.engine_bin.display()))?;
        let child_pid = child.id();
        let stdin_guard = child.stdin.take();

        let deadline = Instant::now() + ENGINE_START_TIMEOUT;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!("Bun engine exited early with {status}"));
            }
            // Prefer exact version match, then any backend descriptor owned by `child_pid`.
            if let Some(desc) = paths::read_descriptor_file(&stale_path) {
                if desc.pid == child_pid {
                    return Ok((child, stdin_guard, desc));
                }
            }
            for (_, desc) in paths::discover_descriptors_with_prefix(&mcp_dir, BACKEND_PREFIX, None) {
                if desc.pid == child_pid {
                    return Ok((child, stdin_guard, desc));
                }
            }
            thread::sleep(Duration::from_millis(50));
        }

        // Startup timed out: clean up child.
        drop(stdin_guard);
        let _ = child.kill();
        let _ = child.wait();
        Err("timed out waiting for Bun backend descriptor".to_string())
    }

    /// Marks the specified engine generation as crashed and ensures the process is reaped.
    pub fn mark_crashed(&self, generation: u64) {
        let (lock, cvar) = &self.state;
        let taken = {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            match &*guard {
                EngineState::Running(run) if run.generation == generation => {
                    let prev = std::mem::replace(&mut *guard, EngineState::Stopping);
                    Some(prev)
                }
                _ => None,
            }
        };

        if let Some(EngineState::Running(run)) = taken {
            stop_child_gracefully(run.child, run.stdin_guard, &self.runtime_root, &run.descriptor);
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            *guard = EngineState::Sleeping;
            cvar.notify_all();
        }
    }

    /// Checks whether the Bun engine has been idle past `idle_timeout` with zero in-flight calls,
    /// zero active UI listeners, and zero pending queue jobs. If so, invokes `on_before_sleep(gen)`
    /// (allowing the Hub to detach session backend pipes cleanly) and sleeps Bun to 0 MB.
    pub fn sleep_if_idle<F>(&self, on_before_sleep: F) -> bool
    where
        F: FnOnce(u64),
    {
        let debug = env::var("KNOWNS_HUB_DEBUG").map(|v| v == "1").unwrap_or(false);
        if self.idle_timeout.is_zero() {
            return false;
        }
        if !self.is_awake() {
            return false;
        }
        let inf = self.inflight();
        if inf > 0 {
            if debug {
                eprintln!("[hub-debug] sleep deferred: inflight={inf}");
            }
            return false;
        }
        let elapsed = now_epoch_ms().saturating_sub(self.last_activity_ms.load(Ordering::SeqCst));
        if Duration::from_millis(elapsed) < self.idle_timeout {
            return false;
        }
        if has_active_ui_listeners(&self.runtime_root) {
            if debug {
                eprintln!("[hub-debug] sleep deferred: active ui listeners");
            }
            return false;
        }
        if has_pending_queue_jobs(&self.runtime_root) {
            if debug {
                eprintln!("[hub-debug] sleep deferred: pending queue jobs");
            }
            return false;
        }

        let (lock, cvar) = &self.state;
        let taken = {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            // Re-check activity under lock so a request that just arrived never races with sleep.
            if self.inflight() > 0 {
                return false;
            }
            let elapsed2 =
                now_epoch_ms().saturating_sub(self.last_activity_ms.load(Ordering::SeqCst));
            if Duration::from_millis(elapsed2) < self.idle_timeout {
                return false;
            }
            match &*guard {
                EngineState::Running(_) => {
                    Some(std::mem::replace(&mut *guard, EngineState::Stopping))
                }
                _ => None,
            }
        };

        let Some(EngineState::Running(run)) = taken else {
            return false;
        };

        on_before_sleep(run.generation);
        stop_child_gracefully(run.child, run.stdin_guard, &self.runtime_root, &run.descriptor);

        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard = EngineState::Sleeping;
        cvar.notify_all();
        true
    }

    /// Unconditionally shuts down Bun on Hub exit.
    pub fn shutdown(&self) {
        let (lock, cvar) = &self.state;
        let taken = {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            match &*guard {
                EngineState::Running(_) => {
                    Some(std::mem::replace(&mut *guard, EngineState::Stopping))
                }
                _ => None,
            }
        };

        if let Some(EngineState::Running(run)) = taken {
            stop_child_gracefully(run.child, run.stdin_guard, &self.runtime_root, &run.descriptor);
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            *guard = EngineState::Sleeping;
            cvar.notify_all();
        }
    }
}

fn stop_child_gracefully(
    mut child: Child,
    stdin_guard: Option<ChildStdin>,
    runtime_root: &Path,
    descriptor: &EndpointDescriptor,
) {
    // Dropping stdin triggers `process.stdin.once("end", stop)` inside `runtime-daemon.ts`.
    drop(stdin_guard);

    let deadline = Instant::now() + ENGINE_STOP_GRACE;
    let mut exited = false;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => {
                exited = true;
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => break,
        }
    }
    if !exited {
        let _ = child.kill();
        let _ = child.wait();
    }

    paths::remove_descriptor_if_owned(
        &runtime_root.join("mcp"),
        BACKEND_PREFIX,
        &descriptor.version,
        &descriptor.token,
    );
}

/// Checks `<runtimeRoot>/live/daemon-*.json` for any active `uiListeners` owned by a live PID.
pub fn has_active_ui_listeners(runtime_root: &Path) -> bool {
    let dir = runtime_root.join("live");
    let Ok(entries) = fs::read_dir(&dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.starts_with("daemon-") || !name.ends_with(".json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let pid = val.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
        if pid > 0 && !is_process_alive(pid) {
            continue;
        }
        if let Some(arr) = val.get("uiListeners").and_then(Value::as_array) {
            if !arr.is_empty() {
                return true;
            }
        }
    }
    false
}

/// Checks `<runtimeRoot>/queues/*.json` for any currently actionable (due now or running)
/// runtime queue job. Ignores dead-lettered, completed, and future retry-backoff (`runAfter > now`) jobs.
pub fn has_pending_queue_jobs(runtime_root: &Path) -> bool {
    let dir = runtime_root.join("queues");
    let Ok(entries) = fs::read_dir(&dir) else {
        return false;
    };
    let now_utc = paths::now_iso8601_utc();
    let now_prefix = &now_utc[..now_utc.len().min(19)];

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if let Some(jobs) = val.get("jobs").and_then(Value::as_array) {
            for job in jobs {
                if job.get("deadLetter").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                if job
                    .get("completedAt")
                    .and_then(Value::as_str)
                    .map(|s| !s.is_empty())
                    == Some(true)
                {
                    continue;
                }
                let state = job
                    .get("state")
                    .or_else(|| job.get("status"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if matches!(state, "done" | "completed" | "failed" | "cancelled") {
                    continue;
                }
                // A job currently running (has startedAt) is always active.
                let is_running = job
                    .get("startedAt")
                    .and_then(Value::as_str)
                    .map(|s| !s.is_empty())
                    == Some(true);
                if !is_running {
                    if let Some(run_after) = job.get("runAfter").and_then(Value::as_str) {
                        if run_after.ends_with('Z') && run_after.len() >= 19 && &run_after[..19] > now_prefix {
                            continue;
                        }
                    }
                }
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ui_listener_and_queue_job_sleep_guards_detect_active_work() {
        let root = env::temp_dir().join(format!("kn-hub-guards-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("live")).unwrap();
        fs::create_dir_all(root.join("queues")).unwrap();

        assert!(!has_active_ui_listeners(&root));
        assert!(!has_pending_queue_jobs(&root));

        let live_json = format!(
            r#"{{"version":"0.36.2","pid":{},"uiListeners":[{{"id":"u1","port":6420,"projectRoot":"D:\\repo","startedAt":"2026-12-08T00:00:00Z"}}]}}"#,
            std::process::id()
        );
        fs::write(root.join("live").join("daemon-0.36.2.json"), live_json).unwrap();
        assert!(has_active_ui_listeners(&root));

        fs::write(
            root.join("queues").join("proj.json"),
            r#"{"jobs":[{"id":"j1","state":"pending"}]}"#,
        )
        .unwrap();
        assert!(has_pending_queue_jobs(&root));

        fs::write(
            root.join("queues").join("proj.json"),
            r#"{"jobs":[{"id":"j1","deadLetter":true}]}"#,
        )
        .unwrap();
        assert!(!has_pending_queue_jobs(&root));

        fs::write(
            root.join("queues").join("proj.json"),
            r#"{"jobs":[{"id":"j1","runAfter":"2099-01-01T00:00:00Z"}]}"#,
        )
        .unwrap();
        assert!(!has_pending_queue_jobs(&root));

        fs::write(
            root.join("queues").join("proj.json"),
            r#"{"jobs":[{"id":"j1","state":"done"}]}"#,
        )
        .unwrap();
        assert!(!has_pending_queue_jobs(&root));

        let _ = fs::remove_dir_all(&root);
    }
}
