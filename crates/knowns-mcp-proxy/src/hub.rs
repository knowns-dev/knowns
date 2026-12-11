use std::collections::HashMap;
use std::env;
use std::io::{self, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::bridge::{handshake_with_descriptor, ConnectedSession};
use crate::engine;
use crate::engine_mgr::{resolve_engine_idle_timeout, EngineManager};
use crate::fast_path::{try_handle_request, FastPathOutcome, ToolsManifestCache};
use crate::paths;
use crate::protocol::{
    build_pong_frame, classify_daemon_control, read_line_capped, ControlAction, EndpointDescriptor,
    ReadLineError, CLOSE_FRAME, MAX_FRAME_BYTES, PROXY_PROTOCOL,
};
use crate::rpc::{
    build_lost_error_response, classify_request, dispatch_request, parse_response_meta,
    DispatchDecision,
};
use crate::store::{locate_project_from, resolve_cache_ttl, KnowledgeCache};
use crate::transport::DaemonStream;

#[cfg(unix)]
use crate::server_unix as platform_srv;
#[cfg(windows)]
use crate::server_windows as platform_srv;

const MAX_SESSIONS: usize = 64;
const MAX_UNAUTHENTICATED: usize = 8;
const MAX_HELLO_BYTES: usize = 64 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const REPLAY_TIMEOUT: Duration = Duration::from_secs(30);
const OWNER_CHECK_INTERVAL: Duration = Duration::from_secs(15);
const DEFAULT_HUB_IDLE_MS: u64 = 600_000; // 10 minutes with 0 sessions & sleeping Bun
const BUF_SIZE: usize = 64 * 1024;
const WORKER_STACK_BYTES: usize = 256 * 1024;

const REPLAY_INIT_RAW_ID: &str = "\"kn-hub-replay-init\"";
const REPLAY_INIT_KEY: &str = "s:kn-hub-replay-init";
const REPLAY_PROJECT_RAW_ID: &str = "\"kn-hub-replay-project\"";
const REPLAY_PROJECT_KEY: &str = "s:kn-hub-replay-project";

pub struct HubConfig {
    pub explicit_engine: Option<String>,
    pub pinned_version: Option<String>,
}

struct InflightReq {
    raw_id: String,
    line: Vec<u8>,
    read_only: bool,
    is_project: bool,
    is_tools_list: bool,
    params_json: Option<String>,
    retried: bool,
}

struct BackendHandle {
    writer: DaemonStream,
    generation: u64,
    sleep_closing: Arc<AtomicBool>,
}

struct SessionInner {
    init_params: Option<String>,
    initialized_seen: bool,
    last_project_params: Option<String>,
    active_project_root: Option<PathBuf>,
    inflight: HashMap<String, InflightReq>,
    order: Vec<String>,
    backend: Option<BackendHandle>,
    eof_received: bool,
    closed: bool,
}

struct SessionRecord {
    id: String,
    owner_pid: Option<u32>,
    cwd: String,
    project: String,
    front_writer: Mutex<DaemonStream>,
    inner: Mutex<SessionInner>,
}

impl SessionRecord {
    fn write_front(&self, data: &[u8]) -> io::Result<()> {
        let mut guard = self.front_writer.lock().unwrap_or_else(|e| e.into_inner());
        guard.write_all(data)
    }

    fn close_front(&self) {
        let guard = self.front_writer.lock().unwrap_or_else(|e| e.into_inner());
        guard.close();
    }

    fn detach_backend_for_sleep(&self, target_gen: u64) {
        let taken = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            match inner.backend.as_ref() {
                Some(b) if b.generation == target_gen => inner.backend.take(),
                _ => None,
            }
        };
        if let Some(mut b) = taken {
            b.sleep_closing.store(true, Ordering::SeqCst);
            let _ = b.writer.write_all(CLOSE_FRAME);
            b.writer.close();
        }
    }

    fn send_bye_and_close(&self, reason: &str, engine_mgr: &EngineManager) {
        let bye = serde_json::json!({
            "knowns_mcp": PROXY_PROTOCOL,
            "type": "bye",
            "reason": reason
        });
        if let Ok(mut bytes) = serde_json::to_vec(&bye) {
            bytes.push(b'\n');
            let _ = self.write_front(&bytes);
        }
        self.cleanup(engine_mgr);
        self.close_front();
    }

    fn cleanup(&self, engine_mgr: &EngineManager) {
        let (pending_count, backend) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.closed {
                return;
            }
            inner.closed = true;
            let count = inner.inflight.len();
            inner.inflight.clear();
            inner.order.clear();
            (count, inner.backend.take())
        };
        for _ in 0..pending_count {
            engine_mgr.dec_inflight();
        }
        if let Some(mut b) = backend {
            b.sleep_closing.store(true, Ordering::SeqCst);
            let _ = b.writer.write_all(CLOSE_FRAME);
            b.writer.close();
        }
    }
}

struct HubState {
    version: String,
    token: String,
    engine_mgr: EngineManager,
    knowledge_cache: KnowledgeCache,
    tools_manifest: ToolsManifestCache,
    sessions: Mutex<HashMap<String, Arc<SessionRecord>>>,
    unauthenticated: AtomicUsize,
    stopping: AtomicBool,
    next_session_seq: AtomicUsize,
}

impl HubState {
    fn detach_all_backends_for_sleep(&self, target_gen: u64) {
        let list: Vec<Arc<SessionRecord>> = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.values().cloned().collect()
        };
        for s in list {
            s.detach_backend_for_sleep(target_gen);
        }
    }

    fn session_count(&self) -> usize {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    fn remove_session(&self, id: &str) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }

    fn evict_dead_owners(&self) {
        let list: Vec<Arc<SessionRecord>> = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.values().cloned().collect()
        };
        for s in list {
            if let Some(pid) = s.owner_pid {
                if !platform_srv::is_process_alive(pid) {
                    s.send_bye_and_close("owner_gone", &self.engine_mgr);
                    self.remove_session(&s.id);
                }
            }
        }
    }

    fn close_all_sessions(&self, reason: &str) {
        let list: Vec<Arc<SessionRecord>> = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, v)| v).collect()
        };
        for s in list {
            s.send_bye_and_close(reason, &self.engine_mgr);
        }
    }
}

fn resolve_hub_idle_timeout() -> Duration {
    match env::var("KNOWNS_HUB_IDLE_MS") {
        Ok(raw) if !raw.trim().is_empty() => match raw.trim().parse::<u64>() {
            Ok(0) => Duration::ZERO,
            Ok(ms) => Duration::from_millis(ms),
            Err(_) => Duration::from_millis(DEFAULT_HUB_IDLE_MS),
        },
        _ => Duration::from_millis(DEFAULT_HUB_IDLE_MS),
    }
}

/// Runs the persistent Rust Hub daemon (`--daemon` / `__hub`).
pub fn run_hub(cfg: HubConfig) -> i32 {
    let Some(engine_bin) = engine::find_engine(cfg.explicit_engine.as_deref()) else {
        eprintln!("knowns-hub: cannot locate knowns engine binary");
        return 127;
    };

    let version = cfg
        .pinned_version
        .filter(|s| !s.trim().is_empty())
        .or_else(|| engine::probe_engine_version(&engine_bin))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());

    let rt_root = paths::runtime_root();
    let mcp_dir = rt_root.join("mcp");
    let address = paths::hub_endpoint_address(&rt_root, &version);

    let mut listener = match platform_srv::PlatformListener::bind(&address) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("knowns-hub: cannot bind {address}: {e}");
            return 1;
        }
    };

    let token = match platform_srv::random_hex_token(32) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("knowns-hub: cannot generate token: {e}");
            return 1;
        }
    };

    let descriptor = EndpointDescriptor {
        proxy_protocol: PROXY_PROTOCOL,
        version: version.clone(),
        kind: platform_srv::endpoint_kind().to_string(),
        address: address.clone(),
        token: token.clone(),
        pid: std::process::id(),
        started_at: paths::now_iso8601_utc(),
    };

    if let Err(e) = paths::write_descriptor_atomic(&mcp_dir, "endpoint", &descriptor) {
        eprintln!("knowns-hub: cannot write endpoint descriptor: {e}");
        return 1;
    }

    let engine_idle = resolve_engine_idle_timeout();
    let hub_idle = resolve_hub_idle_timeout();
    let cache_ttl = resolve_cache_ttl();
    let hub = Arc::new(HubState {
        version: version.clone(),
        token: token.clone(),
        engine_mgr: EngineManager::new(rt_root.clone(), version.clone(), engine_bin, engine_idle),
        knowledge_cache: KnowledgeCache::new(),
        tools_manifest: ToolsManifestCache::new(&mcp_dir, &version),
        sessions: Mutex::new(HashMap::new()),
        unauthenticated: AtomicUsize::new(0),
        stopping: AtomicBool::new(false),
        next_session_seq: AtomicUsize::new(1),
    });

    // Background monitor: engine idle-sleep, cache TTL eviction, owner PID check, hub idle exit.
    let stop_handle = listener.stop_handle();
    let mon_hub = Arc::clone(&hub);
    let mon_stop = stop_handle.clone();
    let _ = thread::Builder::new()
        .name("hub-monitor".to_string())
        .stack_size(WORKER_STACK_BYTES)
        .spawn(move || {
            let mut last_owner_check = Instant::now();
            let mut last_cache_sweep = Instant::now();
            let mut hub_empty_since: Option<Instant> = None;

            while !mon_hub.stopping.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(500));
                if mon_hub.stopping.load(Ordering::SeqCst) {
                    break;
                }

                // 1. Put Bun engine to sleep cleanly when idle (D3 / AC-3 / AC-7).
                let h_ref = Arc::clone(&mon_hub);
                let _ = mon_hub.engine_mgr.sleep_if_idle(|gen| {
                    h_ref.detach_all_backends_for_sleep(gen);
                });

                // 2. Evict expired stat-validated project cache entries (Phase 2B D2 / NFR-2).
                if !cache_ttl.is_zero() && last_cache_sweep.elapsed() >= Duration::from_secs(2) {
                    last_cache_sweep = Instant::now();
                    let _ = mon_hub.knowledge_cache.evict_expired(cache_ttl);
                }

                // 2. Evict sessions whose proxy PID died (FR-7).
                if last_owner_check.elapsed() >= OWNER_CHECK_INTERVAL {
                    last_owner_check = Instant::now();
                    mon_hub.evict_dead_owners();
                }

                // 3. Optional Hub self-exit when completely empty for `hub_idle`.
                if !hub_idle.is_zero() {
                    if mon_hub.session_count() == 0 && !mon_hub.engine_mgr.is_awake() {
                        let since = *hub_empty_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= hub_idle {
                            mon_hub.stopping.store(true, Ordering::SeqCst);
                            mon_stop.stop();
                            break;
                        }
                    } else {
                        hub_empty_since = None;
                    }
                }
            }
        });

    // Main accept loop
    loop {
        match listener.accept() {
            Ok(Some(stream)) => {
                if hub.stopping.load(Ordering::SeqCst) {
                    stream.close();
                    break;
                }
                let prev = hub.unauthenticated.fetch_add(1, Ordering::SeqCst);
                if prev >= MAX_UNAUTHENTICATED {
                    hub.unauthenticated.fetch_sub(1, Ordering::SeqCst);
                    stream.close();
                    continue;
                }
                let h = Arc::clone(&hub);
                let spawned = thread::Builder::new()
                    .name("hub-session".to_string())
                    .stack_size(WORKER_STACK_BYTES)
                    .spawn(move || handle_connection(h, stream));
                if spawned.is_err() {
                    hub.unauthenticated.fetch_sub(1, Ordering::SeqCst);
                }
            }
            Ok(None) => break,
            Err(_) => {
                if hub.stopping.load(Ordering::SeqCst) {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    }

    hub.stopping.store(true, Ordering::SeqCst);
    paths::remove_descriptor_if_owned(&mcp_dir, "endpoint", &version, &token);
    hub.close_all_sessions("shutdown");
    hub.engine_mgr.shutdown();
    0
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

struct ParsedHello {
    cwd: String,
    project: String,
    pid: Option<u32>,
}

fn refuse_and_close(stream: &mut DaemonStream, code: &str, message: &str, retry_ms: Option<u64>) {
    let mut obj = serde_json::json!({
        "knowns_mcp": PROXY_PROTOCOL,
        "type": "error",
        "code": code,
        "message": message,
    });
    if let Some(ms) = retry_ms {
        obj["retry_after_ms"] = Value::from(ms);
    }
    if let Ok(mut bytes) = serde_json::to_vec(&obj) {
        bytes.push(b'\n');
        let _ = stream.write_all(&bytes);
    }
    stream.close();
}

fn parse_and_validate_hello(
    line: &[u8],
    hub: &HubState,
) -> Result<ParsedHello, (&'static str, String, Option<u64>)> {
    if hub.stopping.load(Ordering::SeqCst) {
        return Err(("shutting_down", "hub is shutting down".into(), Some(1000)));
    }
    let val: Value = serde_json::from_slice(line)
        .map_err(|_| ("bad_hello", "first frame is not JSON".into(), None))?;
    let obj = val.as_object().ok_or((
        "bad_hello",
        "first frame must be a hello control frame".into(),
        None,
    ))?;
    if obj.get("type").and_then(Value::as_str) != Some("hello") {
        return Err((
            "bad_hello",
            "first frame must be a hello control frame".into(),
            None,
        ));
    }
    let proto = obj
        .get("knowns_mcp")
        .and_then(Value::as_u64)
        .ok_or(("bad_hello", "hello.knowns_mcp is required".into(), None))?;
    if proto != u64::from(PROXY_PROTOCOL) {
        return Err((
            "unsupported_protocol",
            format!("proxy protocol {proto} is not supported"),
            None,
        ));
    }
    let token = obj.get("token").and_then(Value::as_str).unwrap_or("");
    if token.is_empty() || !constant_time_eq(hub.token.as_bytes(), token.as_bytes()) {
        return Err(("unauthorized", "invalid token".into(), None));
    }
    let version = obj.get("version").and_then(Value::as_str).unwrap_or("");
    if version.is_empty() {
        return Err(("bad_hello", "hello.version is required".into(), None));
    }
    if version != hub.version {
        return Err((
            "version_mismatch",
            format!("hub is {}, client is {version}", hub.version),
            None,
        ));
    }
    let cwd = obj.get("cwd").and_then(Value::as_str).unwrap_or("");
    if cwd.is_empty() {
        return Err(("bad_hello", "hello.cwd is required".into(), None));
    }
    if !Path::new(cwd).is_absolute() {
        return Err(("bad_hello", "hello.cwd must be absolute".into(), None));
    }
    let raw_proj = obj.get("project").and_then(Value::as_str).unwrap_or("");
    let project = if raw_proj.is_empty() || Path::new(raw_proj).is_absolute() {
        raw_proj.to_string()
    } else {
        PathBuf::from(cwd)
            .join(raw_proj)
            .to_string_lossy()
            .into_owned()
    };
    let pid = obj
        .get("pid")
        .and_then(Value::as_u64)
        .filter(|&p| p > 0 && p <= u64::from(u32::MAX))
        .map(|p| p as u32);

    if hub.session_count() >= MAX_SESSIONS {
        return Err(("busy", "session limit reached".into(), Some(500)));
    }

    Ok(ParsedHello { cwd: cwd.to_string(), project, pid })
}

fn handle_connection(hub: Arc<HubState>, stream: DaemonStream) {
    let mut writer = match stream.try_clone() {
        Ok(w) => w,
        Err(_) => {
            hub.unauthenticated.fetch_sub(1, Ordering::SeqCst);
            stream.close();
            return;
        }
    };

    let _ = stream.set_read_timeout(Some(HELLO_TIMEOUT));
    let mut reader = BufReader::with_capacity(BUF_SIZE, stream);
    let mut line = Vec::with_capacity(1024);

    let hello_res = read_line_capped(&mut reader, &mut line, MAX_HELLO_BYTES);
    hub.unauthenticated.fetch_sub(1, Ordering::SeqCst);

    match hello_res {
        Ok(0) => {
            refuse_and_close(&mut writer, "bad_hello", "closed before hello", None);
            return;
        }
        Ok(_) => {}
        Err(ReadLineError::TooLarge) => {
            refuse_and_close(&mut writer, "frame_too_large", "hello frame too large", None);
            return;
        }
        Err(ReadLineError::Io(_)) => {
            refuse_and_close(
                &mut writer,
                "bad_hello",
                "no hello within the handshake window",
                None,
            );
            return;
        }
    }

    let _ = reader.get_ref().set_read_timeout(None);

    let hello = match parse_and_validate_hello(&line, &hub) {
        Ok(h) => h,
        Err((code, msg, retry)) => {
            refuse_and_close(&mut writer, code, &msg, retry);
            return;
        }
    };

    let seq = hub.next_session_seq.fetch_add(1, Ordering::SeqCst);
    let session_id = format!("h-{seq:08x}");

    let welcome = serde_json::json!({
        "knowns_mcp": PROXY_PROTOCOL,
        "type": "welcome",
        "version": hub.version,
        "session": session_id,
        "daemon_pid": std::process::id(),
        "max_frame_bytes": MAX_FRAME_BYTES,
    });
    if let Ok(mut bytes) = serde_json::to_vec(&welcome) {
        bytes.push(b'\n');
        if writer.write_all(&bytes).is_err() {
            writer.close();
            return;
        }
    }

    let initial_project_root =
        locate_project_from(&hello.project).or_else(|| locate_project_from(&hello.cwd));
    let session = Arc::new(SessionRecord {
        id: session_id.clone(),
        owner_pid: hello.pid,
        cwd: hello.cwd,
        project: hello.project,
        front_writer: Mutex::new(writer),
        inner: Mutex::new(SessionInner {
            init_params: None,
            initialized_seen: false,
            last_project_params: None,
            active_project_root: initial_project_root,
            inflight: HashMap::new(),
            order: Vec::new(),
            backend: None,
            eof_received: false,
            closed: false,
        }),
    });

    {
        let mut map = hub.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(session_id.clone(), Arc::clone(&session));
    }

    // Front read loop: proxy -> Hub -> (lazy Bun backend)
    loop {
        match read_line_capped(&mut reader, &mut line, MAX_FRAME_BYTES) {
            Ok(0) => break,
            Ok(_) => {
                if line.last() != Some(&b'\n') {
                    break;
                }
                if line.iter().all(|b| b.is_ascii_whitespace()) {
                    continue;
                }
                match classify_daemon_control(&line) {
                    ControlAction::Ping(n) => {
                        let pong = build_pong_frame(n.as_ref());
                        if session.write_front(&pong).is_err() {
                            break;
                        }
                        continue;
                    }
                    ControlAction::Ignore | ControlAction::Bye(_) => {
                        // Proxy sends `{"knowns_mcp":1,"type":"close"}` on stdin EOF.
                        if is_close_frame(&line) {
                            handle_client_close(&hub, &session);
                            break;
                        }
                        continue;
                    }
                    ControlAction::NotControl => {}
                }

                if handle_client_jsonrpc(&hub, &session, &line).is_err() {
                    break;
                }
            }
            Err(ReadLineError::TooLarge) => {
                let mut fw = session
                    .front_writer
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                refuse_and_close(&mut fw, "frame_too_large", "frame exceeds the limit", None);
                break;
            }
            Err(ReadLineError::Io(_)) => break,
        }
    }

    session.cleanup(&hub.engine_mgr);
    session.close_front();
    hub.remove_session(&session.id);
}

fn is_close_frame(line: &[u8]) -> bool {
    let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(line) else {
        return false;
    };
    map.get("type").and_then(Value::as_str) == Some("close")
}

fn handle_client_close(hub: &Arc<HubState>, session: &Arc<SessionRecord>) {
    let has_backend = {
        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.eof_received = true;
        if let Some(ref mut b) = inner.backend {
            let _ = b.writer.write_all(CLOSE_FRAME);
            true
        } else {
            false
        }
    };

    if !has_backend {
        return;
    }

    // Drain any in-flight responses up to 30s before closing the front pipe.
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        let done = {
            let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.backend.is_none() || inner.inflight.is_empty() || inner.closed
        };
        if done {
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    let _ = hub;
}

fn handle_client_jsonrpc(
    hub: &Arc<HubState>,
    session: &Arc<SessionRecord>,
    line: &[u8],
) -> Result<(), ()> {
    let parsed = classify_request(line);
    let is_init_call = parsed.method.as_deref() == Some("initialize");
    let is_initialized_notif = parsed.method.as_deref() == Some("notifications/initialized");
    let is_tools_list = parsed.method.as_deref() == Some("tools/list");

    // Phase 2B native fast-path: answer lifecycle + core read-only calls directly in Rust
    // without waking the Bun engine, while keeping replay state in sync for future writes.
    if dispatch_request(&parsed) == DispatchDecision::TryFastPath {
        let (closed, has_backend, current_project_root) = {
            let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            (
                inner.closed,
                inner.backend.is_some(),
                inner.active_project_root.clone(),
            )
        };
        if closed {
            return Err(());
        }

        // If a Bun backend is already attached and the client changes project or re-initializes,
        // forward to Bun so backend session state never diverges from Hub state.
        let allow_fast_path =
            !(has_backend && (parsed.is_project || is_init_call || is_initialized_notif));
        if allow_fast_path {
            match try_handle_request(
                line,
                &hub.version,
                current_project_root.as_deref(),
                &hub.knowledge_cache,
                &hub.tools_manifest,
            ) {
                FastPathOutcome::HandledNoResponse => {
                    if is_initialized_notif {
                        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                        inner.initialized_seen = true;
                    }
                    return Ok(());
                }
                FastPathOutcome::Responded {
                    frame,
                    updated_project_root,
                } => {
                    {
                        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                        if is_init_call {
                            if let Some(ref params) = parsed.params_json {
                                inner.init_params = Some(params.clone());
                            }
                        }
                        if let Some(new_root) = updated_project_root {
                            inner.active_project_root = Some(new_root);
                            if parsed.is_project {
                                inner.last_project_params = parsed.params_json.clone();
                            }
                        }
                    }
                    if session.write_front(&frame).is_err() {
                        return Err(());
                    }
                    return Ok(());
                }
                FastPathOutcome::ForwardToEngine => {}
            }
        }
    }

    {
        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.closed {
            return Err(());
        }
        if is_init_call {
            if let Some(ref params) = parsed.params_json {
                inner.init_params = Some(params.clone());
            }
        } else if is_initialized_notif {
            inner.initialized_seen = true;
        }

        if let (Some(key), Some(raw_id), Some(_)) = (&parsed.id_key, &parsed.raw_id, &parsed.method)
        {
            let already = inner.inflight.contains_key(key);
            if already {
                inner.order.retain(|k| k != key);
            } else {
                hub.engine_mgr.inc_inflight();
            }
            inner.inflight.insert(
                key.clone(),
                InflightReq {
                    raw_id: raw_id.clone(),
                    line: line.to_vec(),
                    read_only: parsed.read_only,
                    is_project: parsed.is_project,
                    is_tools_list,
                    params_json: parsed.params_json.clone(),
                    retried: false,
                },
            );
            inner.order.push(key.clone());
        } else {
            hub.engine_mgr.touch_activity();
        }
    }

    // Ensure a live backend connection (waking Bun & replaying session state if asleep).
    let mut writer = match ensure_backend_writer(hub, session, is_init_call) {
        Ok(w) => w,
        Err(_err) => {
            if let (Some(key), Some(raw_id)) = (&parsed.id_key, &parsed.raw_id) {
                let removed = {
                    let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                    inner.order.retain(|k| k != key);
                    inner.inflight.remove(key).is_some()
                };
                if removed {
                    hub.engine_mgr.dec_inflight();
                }
                let _ = session.write_front(&build_lost_error_response(raw_id));
            }
            return Ok(());
        }
    };

    if writer.write_all(line).is_err() {
        // Backend reader thread will handle crash recovery / -32603 reporting.
        writer.close();
    }
    Ok(())
}

/// Ensures `session` has a live backend connection to Bun, waking Bun and replaying
/// `initialize` / `notifications/initialized` / last `project` selection transparently if needed.
fn ensure_backend_writer(
    hub: &Arc<HubState>,
    session: &Arc<SessionRecord>,
    current_is_init: bool,
) -> Result<DaemonStream, String> {
    // Fast path: backend already connected.
    {
        let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref b) = inner.backend {
            if let Ok(cloned) = b.writer.try_clone() {
                return Ok(cloned);
            }
        }
    }

    // Wake Bun single-flight (or return already-running descriptor).
    let (desc, generation) = hub.engine_mgr.ensure_awake()?;

    let ConnectedSession {
        mut reader,
        mut writer,
        max_frame_bytes,
    } = handshake_with_descriptor(&desc, &session.cwd, &session.project)
        .map_err(|e| format!("backend handshake failed: {}", e.detail()))?;

    // Snapshot session replay context.
    let (replay_init, replay_initialized, replay_project) = {
        let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        (
            if current_is_init {
                None
            } else {
                inner.init_params.clone()
            },
            inner.initialized_seen,
            inner.last_project_params.clone(),
        )
    };

    // Transparently replay session state on the fresh backend without emitting to the agent.
    if let Some(init_params) = replay_init {
        if !replay_call(
            &mut writer,
            &mut reader,
            REPLAY_INIT_RAW_ID,
            REPLAY_INIT_KEY,
            "initialize",
            &init_params,
            max_frame_bytes,
        ) {
            writer.close();
            return Err("backend initialize replay failed".to_string());
        }
        if replay_initialized {
            let notif = b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n";
            if writer.write_all(notif).is_err() {
                writer.close();
                return Err("backend initialized replay failed".to_string());
            }
        }
        if let Some(proj_params) = replay_project {
            let _ = replay_call(
                &mut writer,
                &mut reader,
                REPLAY_PROJECT_RAW_ID,
                REPLAY_PROJECT_KEY,
                "tools/call",
                &proj_params,
                max_frame_bytes,
            );
        }
    }

    let sleep_closing = Arc::new(AtomicBool::new(false));
    let return_writer = writer
        .try_clone()
        .map_err(|e| format!("clone backend writer: {e}"))?;

    {
        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.closed {
            writer.close();
            return Err("session closed".to_string());
        }
        inner.backend = Some(BackendHandle {
            writer,
            generation,
            sleep_closing: Arc::clone(&sleep_closing),
        });
    }

    // Spawn backend -> front reader thread for this session.
    let h = Arc::clone(hub);
    let s = Arc::clone(session);
    let _ = thread::Builder::new()
        .name(format!("hub-be-{}", s.id))
        .stack_size(WORKER_STACK_BYTES)
        .spawn(move || {
            backend_read_loop(h, s, reader, generation, max_frame_bytes, sleep_closing);
        });

    Ok(return_writer)
}

fn replay_call(
    writer: &mut DaemonStream,
    reader: &mut BufReader<DaemonStream>,
    raw_id: &str,
    want_key: &str,
    method: &str,
    params_json: &str,
    max_frame_bytes: usize,
) -> bool {
    let msg = format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{raw_id},\"method\":\"{method}\",\"params\":{params_json}}}\n"
    );
    if writer.write_all(msg.as_bytes()).is_err() {
        return false;
    }

    let _ = reader.get_ref().set_read_timeout(Some(REPLAY_TIMEOUT));
    let mut line = Vec::with_capacity(4096);
    let ok = loop {
        match read_line_capped(reader, &mut line, max_frame_bytes) {
            Ok(0) | Err(_) => break false,
            Ok(_) => {
                if !matches!(classify_daemon_control(&line), ControlAction::NotControl) {
                    continue;
                }
                if let Some((key, is_err)) = parse_response_meta(&line) {
                    if key == want_key {
                        break !is_err;
                    }
                }
            }
        }
    };
    let _ = reader.get_ref().set_read_timeout(None);
    ok
}

fn backend_read_loop(
    hub: Arc<HubState>,
    session: Arc<SessionRecord>,
    mut reader: BufReader<DaemonStream>,
    generation: u64,
    max_frame_bytes: usize,
    sleep_closing: Arc<AtomicBool>,
) {
    let mut line = Vec::with_capacity(4096);

    loop {
        match read_line_capped(&mut reader, &mut line, max_frame_bytes) {
            Ok(0) => break,
            Ok(_) => {
                if line.last() != Some(&b'\n') {
                    line.push(b'\n');
                }
                match classify_daemon_control(&line) {
                    ControlAction::Ping(n) => {
                        let pong = build_pong_frame(n.as_ref());
                        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(ref mut b) = inner.backend {
                            let _ = b.writer.write_all(&pong);
                        }
                        continue;
                    }
                    ControlAction::Bye(_) => break,
                    ControlAction::Ignore => continue,
                    ControlAction::NotControl => {}
                }

                if line.iter().all(|b| b.is_ascii_whitespace()) {
                    continue;
                }

                // Match response against in-flight requests, capture successful project switch,
                // and cache `tools/list` manifest for future zero-Bun-wake cold starts.
                if let Some((key, is_err)) = parse_response_meta(&line) {
                    let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(req) = inner.inflight.remove(&key) {
                        inner.order.retain(|k| k != &key);
                        let cache_manifest = req.is_tools_list && !is_err;
                        if req.is_project && !is_err {
                            if let Some(ref pjson) = req.params_json {
                                if let Ok(pval) = serde_json::from_str::<Value>(pjson) {
                                    if let Some(root_str) = pval
                                        .get("arguments")
                                        .and_then(|a| a.get("projectRoot"))
                                        .and_then(Value::as_str)
                                    {
                                        if let Some(located) = locate_project_from(root_str) {
                                            inner.active_project_root = Some(located);
                                        }
                                    }
                                }
                            }
                            inner.last_project_params = req.params_json;
                        }
                        drop(inner);
                        if cache_manifest {
                            if let Ok(resp_val) = serde_json::from_slice::<Value>(&line) {
                                if let Some(res) = resp_val.get("result") {
                                    hub.tools_manifest.save(res);
                                }
                            }
                        }
                        hub.engine_mgr.dec_inflight();
                    } else {
                        drop(inner);
                        hub.engine_mgr.touch_activity();
                    }
                } else {
                    hub.engine_mgr.touch_activity();
                }

                if session.write_front(&line).is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    reader.get_ref().close();

    // Remove this backend handle if it is still the active one for `session`.
    let (was_sleep, eof_or_closed, pending_writes, pending_reads) = {
        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        let is_current = inner
            .backend
            .as_ref()
            .map(|b| b.generation == generation)
            .unwrap_or(false);
        if is_current {
            inner.backend = None;
        }

        let sleeping = sleep_closing.load(Ordering::SeqCst);
        if sleeping || inner.closed {
            (true, inner.eof_received || inner.closed, Vec::new(), Vec::new())
        } else {
            // Unexpected Bun crash mid-session: fail writes with -32603 (NEVER replay writes),
            // and collect read-only requests eligible for a single transparent retry.
            let mut writes: Vec<String> = Vec::new();
            let mut reads: Vec<(String, Vec<u8>)> = Vec::new();
            let eof_received = inner.eof_received;
            let order = std::mem::take(&mut inner.order);
            let mut kept_order = Vec::new();

            for key in order {
                let is_retryable_read = inner
                    .inflight
                    .get(&key)
                    .map(|r| r.read_only && !r.retried && !eof_received)
                    .unwrap_or(false);
                if is_retryable_read {
                    if let Some(req) = inner.inflight.get_mut(&key) {
                        req.retried = true;
                        reads.push((key.clone(), req.line.clone()));
                        kept_order.push(key);
                    }
                } else if let Some(removed) = inner.inflight.remove(&key) {
                    writes.push(removed.raw_id);
                }
            }
            inner.order = kept_order;
            (false, inner.eof_received, writes, reads)
        }
    };

    if was_sleep {
        return;
    }

    // Notify EngineManager that this generation died unexpectedly.
    hub.engine_mgr.mark_crashed(generation);

    // Emit JSON-RPC -32603 errors for every lost mutating call (AC-6).
    for raw_id in pending_writes {
        hub.engine_mgr.dec_inflight();
        let _ = session.write_front(&build_lost_error_response(&raw_id));
    }

    // Retry safe read-only in-flight requests once on a fresh Bun engine.
    if !pending_reads.is_empty() && !eof_or_closed {
        match ensure_backend_writer(&hub, &session, false) {
            Ok(mut fresh_writer) => {
                for (key, req_line) in pending_reads {
                    if fresh_writer.write_all(&req_line).is_err() {
                        fail_inflight_key(&hub, &session, &key);
                    }
                }
            }
            Err(_) => {
                for (key, _) in pending_reads {
                    fail_inflight_key(&hub, &session, &key);
                }
            }
        }
    }
}

fn fail_inflight_key(hub: &HubState, session: &SessionRecord, key: &str) {
    let removed = {
        let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.order.retain(|k| k != key);
        inner.inflight.remove(key)
    };
    if let Some(req) = removed {
        hub.engine_mgr.dec_inflight();
        let _ = session.write_front(&build_lost_error_response(&req.raw_id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_checks_exact_bytes() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abcdef", b"abcde"));
    }
}
