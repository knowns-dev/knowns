use std::io::{self, BufRead};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROXY_PROTOCOL: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 16 << 20; // 16 MiB
pub const MAX_CONTROL_BYTES: usize = 4096;
pub const CLOSE_FRAME: &[u8] = b"{\"knowns_mcp\":1,\"type\":\"close\"}\n";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct EndpointDescriptor {
    pub proxy_protocol: u32,
    pub version: String,
    pub kind: String,
    pub address: String,
    pub token: String,
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub started_at: String,
}

#[derive(Debug, Serialize)]
pub struct HelloClient<'a> {
    pub name: &'a str,
    pub version: &'a str,
}

#[derive(Debug, Serialize)]
pub struct HelloFrame<'a> {
    pub knowns_mcp: u32,
    #[serde(rename = "type")]
    pub frame_type: &'a str,
    pub version: &'a str,
    pub token: &'a str,
    pub pid: u32,
    pub cwd: &'a str,
    pub project: &'a str,
    pub client: HelloClient<'a>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HandshakeReply {
    #[serde(default)]
    pub knowns_mcp: u32,
    #[serde(rename = "type", default)]
    pub frame_type: String,
    #[serde(default)]
    pub max_frame_bytes: usize,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub retry_after_ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ControlAction {
    /// Not a control frame — forward verbatim to stdout.
    NotControl,
    /// Daemon asked to end the session cleanly.
    Bye(String),
    /// Daemon sent a ping; reply with pong frame.
    Ping(Option<Value>),
    /// Other control frame (e.g. pong) — swallow without forwarding to MCP client.
    Ignore,
}

#[derive(Debug)]
pub enum ReadLineError {
    TooLarge,
    Io(io::Error),
}

/// Reads a single newline-delimited line up to `max_bytes` (including trailing `\n`).
/// Returns `Ok(0)` on clean EOF with no buffered bytes.
pub fn read_line_capped<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<usize, ReadLineError> {
    buf.clear();
    loop {
        let available = match reader.fill_buf() {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(ReadLineError::Io(e)),
        };
        if available.is_empty() {
            return Ok(buf.len());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() + take > max_bytes {
                reader.consume(take);
                return Err(ReadLineError::TooLarge);
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(buf.len());
        }
        let take = available.len();
        if buf.len() + take > max_bytes {
            reader.consume(take);
            return Err(ReadLineError::TooLarge);
        }
        buf.extend_from_slice(available);
        reader.consume(take);
    }
}

/// Inspects a line received from the daemon to determine whether it is an internal
/// `proxy_protocol` control frame (`knowns_mcp` integer present, `jsonrpc` absent,
/// length <= `MAX_CONTROL_BYTES`).
pub fn classify_daemon_control(line: &[u8]) -> ControlAction {
    if line.len() > MAX_CONTROL_BYTES {
        return ControlAction::NotControl;
    }
    // Fast substring pre-filter matching `cli/src/runtime/mcp-host.ts` so normal
    // MCP JSON-RPC responses are never JSON-parsed on the hot path.
    if !line.windows(12).any(|w| w == b"\"knowns_mcp\"") {
        return ControlAction::NotControl;
    }
    let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(line) else {
        return ControlAction::NotControl;
    };
    if map.contains_key("jsonrpc") {
        return ControlAction::NotControl;
    }
    let Some(proto) = map.get("knowns_mcp") else {
        return ControlAction::NotControl;
    };
    if !proto.is_i64() && !proto.is_u64() {
        return ControlAction::NotControl;
    }
    match map.get("type").and_then(Value::as_str) {
        Some("bye") => {
            let reason = map
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            ControlAction::Bye(reason)
        }
        Some("ping") => ControlAction::Ping(map.get("n").cloned()),
        _ => ControlAction::Ignore,
    }
}

pub fn build_pong_frame(n: Option<&Value>) -> Vec<u8> {
    let payload = match n {
        Some(v) => serde_json::json!({
            "knowns_mcp": PROXY_PROTOCOL,
            "type": "pong",
            "n": v
        }),
        None => serde_json::json!({
            "knowns_mcp": PROXY_PROTOCOL,
            "type": "pong"
        }),
    };
    let mut bytes = serde_json::to_vec(&payload).unwrap_or_default();
    bytes.push(b'\n');
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn classify_control_vs_jsonrpc() {
        assert_eq!(
            classify_daemon_control(br#"{"jsonrpc":"2.0","id":1,"result":{"text":"knowns_mcp"}}"#),
            ControlAction::NotControl
        );
        assert_eq!(
            classify_daemon_control(br#"{"knowns_mcp":1,"type":"bye","reason":"shutdown"}"#),
            ControlAction::Bye("shutdown".to_string())
        );
        assert_eq!(
            classify_daemon_control(br#"{"knowns_mcp":1,"type":"pong","n":42}"#),
            ControlAction::Ignore
        );
        assert_eq!(
            classify_daemon_control(br#"{"knowns_mcp":1,"type":"ping","n":7}"#),
            ControlAction::Ping(Some(Value::from(7)))
        );
    }

    #[test]
    fn read_line_capped_enforces_limit() {
        let mut cursor = Cursor::new(b"hello\n0123456789abcdef\n".as_slice());
        let mut buf = Vec::new();
        assert_eq!(read_line_capped(&mut cursor, &mut buf, 10).unwrap(), 6);
        assert_eq!(buf, b"hello\n");
        assert!(matches!(
            read_line_capped(&mut cursor, &mut buf, 10),
            Err(ReadLineError::TooLarge)
        ));
    }
}
