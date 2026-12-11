use std::io::{self, BufReader, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::engine;
use crate::paths;
use crate::protocol::{
    build_pong_frame, classify_daemon_control, read_line_capped, ControlAction, EndpointDescriptor,
    HandshakeReply, HelloClient, HelloFrame, ReadLineError, CLOSE_FRAME, MAX_FRAME_BYTES,
    PROXY_PROTOCOL,
};
use crate::transport::{DaemonStream, DialError};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const DAEMON_START_TIMEOUT: Duration = Duration::from_secs(10);
const DRAIN_TIMEOUT: Duration = Duration::from_secs(30);
const BUF_SIZE: usize = 64 * 1024;

pub struct ProxyConfig {
    pub cwd: String,
    pub project: String,
    pub pinned_version: Option<String>,
    pub explicit_engine: Option<String>,
}

pub struct ConnectedSession {
    pub reader: BufReader<DaemonStream>,
    pub writer: DaemonStream,
    pub max_frame_bytes: usize,
}

#[derive(Debug)]
pub enum HandshakeFailure {
    NoDaemon(String),
    Refused {
        code: String,
        message: String,
        retry_after_ms: u64,
    },
    Protocol(String),
}

impl HandshakeFailure {
    pub fn retry_delay(&self) -> Option<Duration> {
        match self {
            Self::Refused {
                code,
                retry_after_ms,
                ..
            } if *retry_after_ms > 0 || matches!(code.as_str(), "busy" | "shutting_down") => {
                Some(Duration::from_millis((*retry_after_ms).max(200)))
            }
            _ => None,
        }
    }

    pub fn detail(&self) -> String {
        match self {
            Self::NoDaemon(msg) | Self::Protocol(msg) => msg.clone(),
            Self::Refused { code, message, .. } => {
                if message.is_empty() {
                    code.clone()
                } else {
                    format!("{code}: {message}")
                }
            }
        }
    }
}

/// Performs the `proxy_protocol: 1` `hello` -> `welcome` handshake on a freshly dialed stream.
pub fn handshake_with_descriptor(
    desc: &EndpointDescriptor,
    cwd: &str,
    project: &str,
) -> Result<ConnectedSession, HandshakeFailure> {
    if desc.proxy_protocol != PROXY_PROTOCOL {
        return Err(HandshakeFailure::Refused {
            code: "unsupported_protocol".to_string(),
            message: format!("unsupported proxy_protocol {}", desc.proxy_protocol),
            retry_after_ms: 0,
        });
    }

    let mut stream = DaemonStream::dial(&desc.kind, &desc.address, desc.pid).map_err(|e| {
        match e {
            DialError::BadServerPid { .. } => HandshakeFailure::NoDaemon(e.to_string()),
            DialError::UnsupportedKind(_) => HandshakeFailure::Protocol(e.to_string()),
            DialError::Io(io_err) => HandshakeFailure::NoDaemon(io_err.to_string()),
        }
    })?;

    let writer = stream
        .try_clone()
        .map_err(|e| HandshakeFailure::NoDaemon(e.to_string()))?;

    let hello = HelloFrame {
        knowns_mcp: PROXY_PROTOCOL,
        frame_type: "hello",
        version: &desc.version,
        token: &desc.token,
        pid: std::process::id(),
        cwd,
        project,
        client: HelloClient {
            name: "knowns-mcp-proxy",
            version: env!("CARGO_PKG_VERSION"),
        },
    };

    let mut payload = serde_json::to_vec(&hello)
        .map_err(|e| HandshakeFailure::Protocol(format!("serialize hello: {e}")))?;
    payload.push(b'\n');

    if let Err(e) = stream.write_all(&payload) {
        stream.close();
        return Err(HandshakeFailure::NoDaemon(format!("write hello: {e}")));
    }

    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let mut reader = BufReader::with_capacity(BUF_SIZE, stream);
    let mut line = Vec::with_capacity(512);

    match read_line_capped(&mut reader, &mut line, 64 * 1024) {
        Ok(0) => {
            reader.get_ref().close();
            return Err(HandshakeFailure::NoDaemon("closed before welcome".to_string()));
        }
        Ok(_) => {}
        Err(ReadLineError::TooLarge) => {
            reader.get_ref().close();
            return Err(HandshakeFailure::Protocol("welcome frame too large".to_string()));
        }
        Err(ReadLineError::Io(e)) => {
            reader.get_ref().close();
            if e.kind() == io::ErrorKind::TimedOut {
                return Err(HandshakeFailure::Refused {
                    code: "hello_timeout".to_string(),
                    message: "daemon did not reply to hello in time".to_string(),
                    retry_after_ms: 200,
                });
            }
            return Err(HandshakeFailure::NoDaemon(format!("read welcome: {e}")));
        }
    }

    // Clear timeout for long-lived MCP streaming.
    let _ = reader.get_ref().set_read_timeout(None);

    let reply: HandshakeReply = serde_json::from_slice(&line).map_err(|e| {
        reader.get_ref().close();
        HandshakeFailure::Protocol(format!("invalid handshake reply: {e}"))
    })?;

    if reply.knowns_mcp == PROXY_PROTOCOL && reply.frame_type == "welcome" {
        let max_frame_bytes = if reply.max_frame_bytes > 0 {
            reply.max_frame_bytes
        } else {
            MAX_FRAME_BYTES
        };
        return Ok(ConnectedSession {
            reader,
            writer,
            max_frame_bytes,
        });
    }

    reader.get_ref().close();
    Err(HandshakeFailure::Refused {
        code: if reply.code.is_empty() {
            "bad_welcome".to_string()
        } else {
            reply.code
        },
        message: reply.message,
        retry_after_ms: reply.retry_after_ms,
    })
}

fn try_connect_any(dir: &Path, cfg: &ProxyConfig) -> Result<ConnectedSession, HandshakeFailure> {
    let candidates = paths::discover_descriptors(dir, cfg.pinned_version.as_deref());
    let mut last_err = HandshakeFailure::NoDaemon("no endpoint descriptor found".to_string());

    for (_, desc) in candidates {
        match handshake_with_descriptor(&desc, &cfg.cwd, &cfg.project) {
            Ok(session) => return Ok(session),
            Err(e) => {
                // Keep non-NoDaemon refusal if a live daemon actively refused us;
                // otherwise continue trying older descriptors in case the newest was stale.
                let keep = !matches!(e, HandshakeFailure::NoDaemon(_));
                last_err = e;
                if keep {
                    return Err(last_err);
                }
            }
        }
    }
    Err(last_err)
}

/// Connects to an existing live daemon (Rust Hub or legacy Bun daemon), or spawns
/// the lightweight Rust Hub (`self --daemon`) detached and waits for its descriptor.
pub fn connect_or_start_daemon(cfg: &ProxyConfig) -> Result<ConnectedSession, HandshakeFailure> {
    let dir = paths::mcp_dir();
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut spawned = false;

    for attempt in 1..=3 {
        match try_connect_any(&dir, cfg) {
            Ok(sess) => return Ok(sess),
            Err(HandshakeFailure::NoDaemon(reason)) => {
                if spawned {
                    return Err(HandshakeFailure::NoDaemon(reason));
                }
                spawned = true;
                if let Err(e) = engine::spawn_hub_detached(
                    cfg.explicit_engine.as_deref(),
                    cfg.pinned_version.as_deref(),
                ) {
                    return Err(HandshakeFailure::NoDaemon(e));
                }
                let start_until = Instant::now() + DAEMON_START_TIMEOUT;
                let mut last = HandshakeFailure::NoDaemon("hub did not become ready".to_string());
                while Instant::now() < start_until {
                    thread::sleep(Duration::from_millis(50));
                    match try_connect_any(&dir, cfg) {
                        Ok(sess) => return Ok(sess),
                        Err(HandshakeFailure::NoDaemon(r)) => {
                            last = HandshakeFailure::NoDaemon(r);
                        }
                        Err(other) => {
                            last = other;
                            break;
                        }
                    }
                }
                if let Some(delay) = last.retry_delay() {
                    if attempt < 3 && Instant::now() + delay <= deadline {
                        thread::sleep(delay);
                        continue;
                    }
                }
                return Err(last);
            }
            Err(other) => {
                if let Some(delay) = other.retry_delay() {
                    if attempt < 3 && Instant::now() + delay <= deadline {
                        thread::sleep(delay);
                        continue;
                    }
                }
                return Err(other);
            }
        }
    }

    Err(HandshakeFailure::NoDaemon("exhausted daemon connection attempts".to_string()))
}

/// Bridges stdin/stdout to an established daemon session until EOF drain or daemon disconnect.
/// Returns the process exit code (0 on clean shutdown).
pub fn run_bridge(session: ConnectedSession) -> i32 {
    let ConnectedSession {
        mut reader,
        writer,
        max_frame_bytes,
    } = session;

    let close_handle = match writer.try_clone() {
        Ok(h) => h,
        Err(_) => return 1,
    };
    let writer = Arc::new(Mutex::new(writer));
    let stdin_eof = Arc::new(AtomicBool::new(false));
    let reader_done = Arc::new(AtomicBool::new(false));

    // Writer thread: stdin -> daemon
    let w_daemon = Arc::clone(&writer);
    let w_eof = Arc::clone(&stdin_eof);
    let w_done = Arc::clone(&reader_done);
    let w_close = close_handle.try_clone().ok();
    thread::Builder::new()
        .name("stdin-to-daemon".to_string())
        .spawn(move || {
            let stdin = io::stdin();
            let mut br = BufReader::with_capacity(BUF_SIZE, stdin.lock());
            let mut line = Vec::with_capacity(4096);
            loop {
                match read_line_capped(&mut br, &mut line, max_frame_bytes) {
                    Ok(0) => break,
                    Ok(_) => {
                        // Drop unterminated trailing EOF fragment (matches `knowns mcp --stdio` & Go proxy).
                        if line.last() != Some(&b'\n') {
                            break;
                        }
                        if line.iter().all(|b| b.is_ascii_whitespace()) {
                            continue;
                        }
                        let mut guard = w_daemon.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.write_all(&line).is_err() {
                            return;
                        }
                    }
                    Err(ReadLineError::TooLarge) => {
                        eprintln!("knowns-mcp-proxy: request larger than {max_frame_bytes} bytes refused");
                        if let Some(ref c) = w_close {
                            c.close();
                        }
                        return;
                    }
                    Err(ReadLineError::Io(_)) => break,
                }
            }

            w_eof.store(true, Ordering::SeqCst);
            {
                let mut guard = w_daemon.lock().unwrap_or_else(|e| e.into_inner());
                let _ = guard.write_all(CLOSE_FRAME);
            }

            // Safety watchdog: if daemon does not close after receiving `close`, force-close.
            if let Some(c) = w_close {
                let deadline = Instant::now() + DRAIN_TIMEOUT;
                while !w_done.load(Ordering::SeqCst) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(50));
                }
                if !w_done.load(Ordering::SeqCst) {
                    c.close();
                }
            }
        })
        .ok();

    // Main thread: daemon -> stdout
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut line = Vec::with_capacity(4096);
    let mut exit_code = 0;

    loop {
        match read_line_capped(&mut reader, &mut line, max_frame_bytes) {
            Ok(0) => break,
            Ok(_) => {
                if line.last() != Some(&b'\n') {
                    line.push(b'\n');
                }
                match classify_daemon_control(&line) {
                    ControlAction::NotControl => {
                        if line.iter().all(|b| b.is_ascii_whitespace()) {
                            continue;
                        }
                        if out.write_all(&line).is_err() || out.flush().is_err() {
                            break;
                        }
                    }
                    ControlAction::Ping(n) => {
                        let pong = build_pong_frame(n.as_ref());
                        let mut guard = writer.lock().unwrap_or_else(|e| e.into_inner());
                        let _ = guard.write_all(&pong);
                    }
                    ControlAction::Bye(_reason) => {
                        break;
                    }
                    ControlAction::Ignore => {}
                }
            }
            Err(ReadLineError::TooLarge) => {
                eprintln!("knowns-mcp-proxy: daemon frame exceeded {max_frame_bytes} bytes");
                exit_code = 1;
                break;
            }
            Err(ReadLineError::Io(_)) => {
                if !stdin_eof.load(Ordering::SeqCst) {
                    exit_code = 1;
                }
                break;
            }
        }
    }

    reader_done.store(true, Ordering::SeqCst);
    let _ = out.flush();
    close_handle.close();
    exit_code
}

/// Core stream-pump unit test helper (transport-agnostic) verifying control filtering & framing.
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn pump_filters_control_frames_and_preserves_jsonrpc() {
        let daemon_out = concat!(
            "{\"knowns_mcp\":1,\"type\":\"pong\",\"n\":1}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n",
            "{\"knowns_mcp\":1,\"type\":\"bye\",\"reason\":\"shutdown\"}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"should_not_emit\":true}}\n"
        );
        let mut br = BufReader::new(Cursor::new(daemon_out.as_bytes()));
        let mut line = Vec::new();
        let mut emitted = Vec::new();

        loop {
            let n = read_line_capped(&mut br, &mut line, MAX_FRAME_BYTES).unwrap();
            if n == 0 {
                break;
            }
            match classify_daemon_control(&line) {
                ControlAction::NotControl => emitted.push(String::from_utf8(line.clone()).unwrap()),
                ControlAction::Bye(_) => break,
                ControlAction::Ping(_) | ControlAction::Ignore => {}
            }
        }

        assert_eq!(emitted.len(), 1);
        assert_eq!(
            emitted[0],
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n"
        );
    }
}
