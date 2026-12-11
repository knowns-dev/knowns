use serde_json::Value;

pub const LOST_ENGINE_MESSAGE: &str = "The shared Knowns engine restarted while this call was running, so it may or may not have been applied. Check the current state, then retry.";

#[derive(Debug, Clone)]
pub struct ParsedRequest {
    pub id_key: Option<String>,
    pub raw_id: Option<String>,
    pub method: Option<String>,
    pub params_json: Option<String>,
    pub read_only: bool,
    pub is_project: bool,
}

/// Phase 2B native dispatch seam: routes read-only & lifecycle calls to the Rust fast-path
/// (which may still fall back to `ForwardToEngine` for complex flags or active semantic search).
#[derive(Debug, PartialEq, Eq)]
pub enum DispatchDecision {
    TryFastPath,
    ForwardToEngine,
}

pub fn dispatch_request(req: &ParsedRequest) -> DispatchDecision {
    let Some(ref method) = req.method else {
        return DispatchDecision::ForwardToEngine;
    };
    if matches!(
        method.as_str(),
        "initialize" | "notifications/initialized" | "ping" | "tools/list"
    ) {
        return DispatchDecision::TryFastPath;
    }
    if method == "tools/call" && req.read_only {
        return DispatchDecision::TryFastPath;
    }
    DispatchDecision::ForwardToEngine
}

fn is_read_method(method: &str) -> bool {
    matches!(
        method,
        "initialize"
            | "ping"
            | "tools/list"
            | "resources/list"
            | "resources/read"
            | "resources/templates/list"
            | "prompts/list"
            | "prompts/get"
            | "completion/complete"
    )
}

fn is_read_tool_all_actions(tool: &str) -> bool {
    matches!(tool, "initial" | "help" | "search")
}

fn is_read_tool_action(tool: &str, action: &str) -> bool {
    match tool {
        "tasks" => matches!(action, "get" | "list" | "history" | "board"),
        "docs" => matches!(action, "get" | "list" | "history" | "diff"),
        "memory" => matches!(action, "get" | "list"),
        "decision" => matches!(
            action,
            "get" | "list" | "review_inbox" | "migration_preview"
        ),
        "templates" => matches!(action, "get" | "list"),
        "time" => matches!(action, "report"),
        "code" => matches!(
            action,
            "search"
                | "symbols"
                | "deps"
                | "graph"
                | "find"
                | "definition"
                | "references"
                | "implementations"
                | "diagnostics"
        ),
        "project" => matches!(action, "" | "detect" | "current" | "status" | "set"),
        _ => false,
    }
}

/// Canonical JSON-RPC id key: distinguishes strings from numbers and normalizes numeric ids.
pub fn id_key(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => Some(format!("s:{s}")),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(format!("n:{i}"))
            } else if let Some(u) = n.as_u64() {
                Some(format!("n:{u}"))
            } else if let Some(f) = n.as_f64() {
                Some(format!("n:{f}"))
            } else {
                Some(format!("r:{n}"))
            }
        }
        Value::Null => None,
        other => Some(format!("r:{other}")),
    }
}

/// Parses and classifies an incoming JSON-RPC line for session replay and write-safety tracking.
pub fn classify_request(line: &[u8]) -> ParsedRequest {
    let empty = ParsedRequest {
        id_key: None,
        raw_id: None,
        method: None,
        params_json: None,
        read_only: false,
        is_project: false,
    };

    let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(line) else {
        return empty;
    };

    let method = map.get("method").and_then(Value::as_str).map(String::from);
    let (id_k, raw_id) = match map.get("id") {
        Some(v) if !v.is_null() => (
            id_key(v),
            serde_json::to_string(v).ok(),
        ),
        _ => (None, None),
    };
    let params_json = map
        .get("params")
        .and_then(|v| serde_json::to_string(v).ok());

    let Some(ref m) = method else {
        return ParsedRequest {
            id_key: id_k,
            raw_id,
            method,
            params_json,
            read_only: false,
            is_project: false,
        };
    };

    if m != "tools/call" {
        return ParsedRequest {
            id_key: id_k,
            raw_id,
            method: Some(m.clone()),
            params_json,
            read_only: is_read_method(m),
            is_project: false,
        };
    }

    let (read_only, is_project) = match map.get("params").and_then(Value::as_object) {
        Some(params) => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").and_then(Value::as_object);
            let action = args
                .and_then(|a| a.get("action"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let is_proj = name == "project" && matches!(action, "set" | "detect");
            let ro = if is_read_tool_all_actions(name) {
                true
            } else if name == "validate" {
                args.and_then(|a| a.get("fix")).and_then(Value::as_bool) != Some(true)
            } else {
                is_read_tool_action(name, action)
            };
            (ro, is_proj)
        }
        None => (false, false),
    };

    ParsedRequest {
        id_key: id_k,
        raw_id,
        method,
        params_json,
        read_only,
        is_project,
    }
}

/// Extracts `(id_key, is_error)` from a JSON-RPC response line (not a request/notification).
pub fn parse_response_meta(line: &[u8]) -> Option<(String, bool)> {
    let Value::Object(map) = serde_json::from_slice::<Value>(line).ok()? else {
        return None;
    };
    if map.contains_key("method") {
        return None;
    }
    let key = id_key(map.get("id")?)?;
    let has_rpc_error = map.contains_key("error");
    let has_tool_error = map
        .get("result")
        .and_then(Value::as_object)
        .and_then(|r| r.get("isError"))
        .and_then(Value::as_bool)
        == Some(true);
    Some((key, has_rpc_error || has_tool_error))
}

/// Builds a JSON-RPC `-32603` error frame for an in-flight call lost when the engine crashed.
pub fn build_lost_error_response(raw_id: &str) -> Vec<u8> {
    let msg = serde_json::to_string(LOST_ENGINE_MESSAGE).unwrap_or_else(|_| "\"engine restarted\"".into());
    format!("{{\"jsonrpc\":\"2.0\",\"id\":{raw_id},\"error\":{{\"code\":-32603,\"message\":{msg}}}}}\n")
        .into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_read_vs_mutating_calls_accurately() {
        let init = classify_request(br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#);
        assert!(init.read_only);
        assert_eq!(init.id_key.as_deref(), Some("n:1"));

        let list_tasks = classify_request(br#"{"jsonrpc":"2.0","id":"a","method":"tools/call","params":{"name":"tasks","arguments":{"action":"list"}}}"#);
        assert!(list_tasks.read_only);
        assert!(!list_tasks.is_project);

        let create_task = classify_request(br#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tasks","arguments":{"action":"create","title":"x"}}}"#);
        assert!(!create_task.read_only);
        assert!(!create_task.is_project);

        let set_proj = classify_request(br#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"project","arguments":{"action":"set","path":"/tmp/p"}}}"#);
        assert!(set_proj.read_only);
        assert!(set_proj.is_project);

        let validate_fix = classify_request(br#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"validate","arguments":{"fix":true}}}"#);
        assert!(!validate_fix.read_only);

        let validate_check = classify_request(br#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"validate","arguments":{}}}"#);
        assert!(validate_check.read_only);
    }

    #[test]
    fn parses_response_meta_and_lost_error() {
        let ok = parse_response_meta(br#"{"jsonrpc":"2.0","id":1,"result":{"content":[]}}"#);
        assert_eq!(ok, Some(("n:1".to_string(), false)));

        let err = parse_response_meta(br#"{"jsonrpc":"2.0","id":"k","result":{"isError":true}}"#);
        assert_eq!(err, Some(("s:k".to_string(), true)));

        let lost = build_lost_error_response("42");
        let parsed: Value = serde_json::from_slice(&lost).unwrap();
        assert_eq!(parsed["id"], 42);
        assert_eq!(parsed["error"]["code"], -32603);
    }
}
