use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use crate::paths;
use crate::store::{
    locate_project_from, normalize_doc_path, DecisionRecord, DocRecord, KnowledgeCache,
    MemoryRecord, TaskRecord, DEFAULT_STATUSES, GO_ZERO_TIME,
};

const LATEST_PROTOCOL_VERSION: &str = "2025-11-25";
const VALID_PROTOCOL_VERSIONS: &[&str] = &[
    LATEST_PROTOCOL_VERSION,
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
];
const MCP_SERVER_NAME: &str = "knowns";
const MCP_SERVER_VERSION: &str = "0.1.0";
const MCP_INSTRUCTIONS: &str = "CRITICAL: Call the `initial` tool at the start of every session before performing any work to receive operating instructions.";

const DEFAULT_TASK_PAGE_SIZE: usize = 50;
const MAX_TASK_PAGE_SIZE: usize = 200;
const DEFAULT_BOARD_COLUMN_LIMIT: usize = 20;

pub fn is_fast_path_enabled() -> bool {
    !matches!(
        env::var("KNOWNS_HUB_FAST_PATH").ok().as_deref().map(str::trim),
        Some("0" | "false" | "FALSE")
    )
}

pub enum FastPathOutcome {
    ForwardToEngine,
    HandledNoResponse,
    Responded {
        frame: Vec<u8>,
        updated_project_root: Option<PathBuf>,
    },
}

/// Version-keyed cache of the Bun engine's `tools/list` JSON result so cold-start sessions
/// can answer `tools/list` in < 1 ms without waking Bun.
pub struct ToolsManifestCache {
    path: PathBuf,
    cached: Mutex<Option<Value>>,
}

impl ToolsManifestCache {
    pub fn new(mcp_dir: &Path, version: &str) -> Self {
        let safe_ver: String = version
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let path = mcp_dir.join(format!("tools-manifest-{safe_ver}.json"));
        let initial = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .filter(|v| v.get("tools").and_then(Value::as_array).is_some());
        Self {
            path,
            cached: Mutex::new(initial),
        }
    }

    pub fn get(&self) -> Option<Value> {
        let mut guard = self.cached.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            if let Ok(text) = fs::read_to_string(&self.path) {
                if let Ok(val) = serde_json::from_str::<Value>(&text) {
                    if val.get("tools").and_then(Value::as_array).is_some() {
                        *guard = Some(val);
                    }
                }
            }
        }
        guard.clone()
    }

    pub fn save(&self, result: &Value) {
        if result.get("tools").and_then(Value::as_array).is_none() {
            return;
        }
        {
            let mut guard = self.cached.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(result.clone());
        }
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let Ok(bytes) = serde_json::to_vec(result) else {
            return;
        };
        let tmp = self.path.with_extension(format!("tmp-{}", std::process::id()));
        if fs::write(&tmp, &bytes).is_ok() && fs::rename(&tmp, &self.path).is_err() {
            let _ = fs::write(&self.path, &bytes);
            let _ = fs::remove_file(&tmp);
        }
    }
}

/// Attempts to answer an incoming JSON-RPC request natively in the Rust Hub without waking Bun.
pub fn try_handle_request(
    line: &[u8],
    hub_version: &str,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
    manifest: &ToolsManifestCache,
) -> FastPathOutcome {
    if !is_fast_path_enabled() {
        return FastPathOutcome::ForwardToEngine;
    }

    let Ok(Value::Object(req)) = serde_json::from_slice::<Value>(line) else {
        return FastPathOutcome::ForwardToEngine;
    };
    if req.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return FastPathOutcome::ForwardToEngine;
    }
    let Some(method) = req.get("method").and_then(Value::as_str) else {
        return FastPathOutcome::ForwardToEngine;
    };

    if method == "notifications/initialized" && req.get("id").is_none() {
        return FastPathOutcome::HandledNoResponse;
    }

    let Some(id_val) = req.get("id").filter(|v| !v.is_null()) else {
        return FastPathOutcome::ForwardToEngine;
    };
    let Ok(raw_id) = serde_json::to_string(id_val) else {
        return FastPathOutcome::ForwardToEngine;
    };

    match method {
        "initialize" => handle_initialize(&raw_id, req.get("params")),
        "ping" => FastPathOutcome::Responded {
            frame: ok_rpc_frame(&raw_id, &json!({})),
            updated_project_root: None,
        },
        "tools/list" => handle_tools_list(&raw_id, req.get("params"), manifest),
        "tools/call" => handle_tool_call(&raw_id, req.get("params"), hub_version, project_root, cache),
        _ => FastPathOutcome::ForwardToEngine,
    }
}

fn handle_initialize(raw_id: &str, params: Option<&Value>) -> FastPathOutcome {
    let client_ver = params
        .and_then(Value::as_object)
        .and_then(|p| p.get("protocolVersion"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let chosen = if client_ver.is_empty() {
        "2025-03-26"
    } else if VALID_PROTOCOL_VERSIONS.contains(&client_ver) {
        client_ver
    } else {
        LATEST_PROTOCOL_VERSION
    };
    let result = json!({
        "protocolVersion": chosen,
        "capabilities": {
            "resources": {},
            "tools": {}
        },
        "serverInfo": {
            "name": MCP_SERVER_NAME,
            "version": MCP_SERVER_VERSION
        },
        "instructions": MCP_INSTRUCTIONS
    });
    FastPathOutcome::Responded {
        frame: ok_rpc_frame(raw_id, &result),
        updated_project_root: None,
    }
}

fn handle_tools_list(
    raw_id: &str,
    params: Option<&Value>,
    manifest: &ToolsManifestCache,
) -> FastPathOutcome {
    let cursor = params
        .and_then(Value::as_object)
        .and_then(|p| p.get("cursor"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !cursor.is_empty() {
        return FastPathOutcome::ForwardToEngine;
    }
    let Some(cached) = manifest.get() else {
        return FastPathOutcome::ForwardToEngine;
    };
    FastPathOutcome::Responded {
        frame: ok_rpc_frame(raw_id, &cached),
        updated_project_root: None,
    }
}

fn handle_tool_call(
    raw_id: &str,
    params: Option<&Value>,
    hub_version: &str,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
) -> FastPathOutcome {
    let Some(params_obj) = params.and_then(Value::as_object) else {
        return FastPathOutcome::ForwardToEngine;
    };
    let Some(tool_name) = params_obj.get("name").and_then(Value::as_str) else {
        return FastPathOutcome::ForwardToEngine;
    };
    let empty_map = Map::new();
    let args = params_obj
        .get("arguments")
        .and_then(Value::as_object)
        .unwrap_or(&empty_map);
    let action = args.get("action").and_then(Value::as_str).unwrap_or("");

    match tool_name {
        "project" => handle_project(raw_id, action, args, hub_version, project_root, cache),
        "tasks" => handle_tasks(raw_id, action, args, project_root, cache),
        "docs" => handle_docs(raw_id, action, args, project_root, cache),
        "memory" => handle_memory(raw_id, action, args, project_root, cache),
        "decision" => handle_decision(raw_id, action, args, project_root, cache),
        "search" => handle_search(raw_id, action, args, project_root, cache),
        _ => FastPathOutcome::ForwardToEngine,
    }
}

// --- JSON-RPC & MCP Tool Result Helpers ----------------------------------------------------------

fn ok_rpc_frame(raw_id: &str, result: &Value) -> Vec<u8> {
    let res_str = serde_json::to_string(result).unwrap_or_else(|_| "{}".to_string());
    format!("{{\"jsonrpc\":\"2.0\",\"id\":{raw_id},\"result\":{res_str}}}\n").into_bytes()
}

fn tool_text_frame(raw_id: &str, payload: &Value) -> Vec<u8> {
    let pretty = serde_json::to_string_pretty(payload).unwrap_or_else(|_| "null".to_string());
    ok_rpc_frame(
        raw_id,
        &json!({
            "content": [{ "type": "text", "text": pretty }]
        }),
    )
}

fn tool_error_frame(raw_id: &str, message: &str) -> Vec<u8> {
    ok_rpc_frame(
        raw_id,
        &json!({
            "content": [{ "type": "text", "text": message }],
            "isError": true
        }),
    )
}

fn no_project_frame(raw_id: &str) -> Vec<u8> {
    tool_error_frame(
        raw_id,
        "no project selected; call project({ action: \"set\", projectRoot: \"...\" }) first",
    )
}

fn has_unknown_args(args: &Map<String, Value>, allowed: &[&str]) -> bool {
    args.keys()
        .any(|k| k != "action" && !allowed.contains(&k.as_str()))
}

fn str_arg<'a>(args: &'a Map<String, Value>, key: &str) -> &'a str {
    args.get(key).and_then(Value::as_str).unwrap_or("")
}

fn bool_arg(args: &Map<String, Value>, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn int_arg(args: &Map<String, Value>, key: &str) -> Option<i64> {
    let v = args.get(key)?;
    if let Some(i) = v.as_i64() {
        return Some(i);
    }
    if let Some(f) = v.as_f64() {
        if f.fract() == 0.0 {
            return Some(f as i64);
        }
    }
    if let Some(s) = v.as_str() {
        return s.trim().parse::<i64>().ok();
    }
    None
}

// --- project fast-path ---------------------------------------------------------------------------

fn handle_project(
    raw_id: &str,
    action: &str,
    args: &Map<String, Value>,
    hub_version: &str,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
) -> FastPathOutcome {
    match action {
        "current" => {
            if has_unknown_args(args, &[]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let Some(root) = project_root else {
                return FastPathOutcome::Responded {
                    frame: tool_text_frame(
                        raw_id,
                        &json!({
                            "projectRoot": Value::Null,
                            "valid": false,
                            "message": "No project currently selected"
                        }),
                    ),
                    updated_project_root: None,
                };
            };
            let mut obj = Map::new();
            obj.insert(
                "projectRoot".to_string(),
                Value::String(root.to_string_lossy().into_owned()),
            );
            obj.insert("valid".to_string(), Value::Bool(true));
            if let Ok(cfg) = cache.load_config(root) {
                if !cfg.name.is_empty() {
                    obj.insert("projectName".to_string(), Value::String(cfg.name));
                }
            }
            FastPathOutcome::Responded {
                frame: tool_text_frame(raw_id, &Value::Object(obj)),
                updated_project_root: None,
            }
        }
        "set" => {
            if has_unknown_args(args, &["projectRoot"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let target = str_arg(args, "projectRoot");
            if target.trim().is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "projectRoot is required"),
                    updated_project_root: None,
                };
            }
            let Some(located) = locate_project_from(target) else {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(
                        raw_id,
                        &format!("No .knowns directory found at {target}"),
                    ),
                    updated_project_root: None,
                };
            };
            let cfg = match cache.load_config(&located) {
                Ok(c) => c,
                Err(e) => {
                    return FastPathOutcome::Responded {
                        frame: tool_error_frame(raw_id, &format!("Failed to load config: {e}")),
                        updated_project_root: None,
                    };
                }
            };
            let root_str = located.to_string_lossy().into_owned();
            FastPathOutcome::Responded {
                frame: tool_text_frame(
                    raw_id,
                    &json!({
                        "success": true,
                        "projectRoot": root_str,
                        "projectName": cfg.name
                    }),
                ),
                updated_project_root: Some(located),
            }
        }
        "detect" => {
            if has_unknown_args(args, &["additionalPaths"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let home = paths::home_dir();
            let mut dirs = vec![
                home.join("Desktop"),
                home.join("Documents"),
                home.join("Workspaces"),
                home.join("workspace"),
                home.join("projects"),
                home.join("Projects"),
                home.join("dev"),
                home.join("Dev"),
                PathBuf::from("/tmp"),
            ];
            if let Some(extra) = args.get("additionalPaths").and_then(Value::as_array) {
                for item in extra {
                    if let Some(s) = item.as_str() {
                        dirs.push(PathBuf::from(s));
                    }
                }
            }
            let mut seen = std::collections::HashSet::new();
            let mut projects = Vec::new();
            for dir in dirs {
                let Ok(rd) = fs::read_dir(&dir) else {
                    continue;
                };
                let mut children: Vec<PathBuf> = rd
                    .flatten()
                    .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                    .map(|e| e.path())
                    .collect();
                children.sort();
                for candidate in children {
                    let cfg_path = candidate.join(".knowns").join("config.json");
                    if !cfg_path.is_file() {
                        continue;
                    }
                    let key = candidate.to_string_lossy().into_owned();
                    if !seen.insert(key.clone()) {
                        continue;
                    }
                    let mut info = Map::new();
                    info.insert("projectRoot".to_string(), Value::String(key));
                    if let Ok(cfg) = cache.load_config(&candidate) {
                        if !cfg.name.is_empty() {
                            info.insert("name".to_string(), Value::String(cfg.name));
                        }
                    }
                    projects.push(Value::Object(info));
                }
            }
            let payload = if projects.is_empty() {
                Value::Null
            } else {
                Value::Array(projects)
            };
            FastPathOutcome::Responded {
                frame: tool_text_frame(raw_id, &payload),
                updated_project_root: None,
            }
        }
        "status" => {
            if has_unknown_args(args, &[]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let Some(root) = project_root else {
                return FastPathOutcome::Responded {
                    frame: tool_text_frame(
                        raw_id,
                        &json!({
                            "active": false,
                            "version": hub_version
                        }),
                    ),
                    updated_project_root: None,
                };
            };
            let Ok(snap) = cache.snapshot(root, false) else {
                return FastPathOutcome::ForwardToEngine;
            };
            let project_path = snap.project_root.to_string_lossy().into_owned();
            let project_name = snap
                .project_root
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("/")
                .to_string();

            let legacy_decision = snap
                .project_memories
                .iter()
                .chain(snap.global_memories.iter())
                .filter(|m| m.category == "decision")
                .count();
            let awaiting_review = snap
                .project_memories
                .iter()
                .chain(snap.global_memories.iter())
                .filter(|m| m.status == "proposed")
                .count();
            let dec_current = snap
                .decisions
                .iter()
                .filter(|d| is_decision_current(d))
                .count();
            let dec_draft = snap.decisions.iter().filter(|d| d.status == "draft").count();
            let dec_hist = snap
                .decisions
                .len()
                .saturating_sub(dec_current + dec_draft);
            let templates_count = count_subdirs(&snap.store_root.join("templates"));
            let imports_count = count_subdirs(&snap.store_root.join("imports"));

            let (preset, allowed, denied, is_default) =
                permission_summary(snap.config.permission_preset.as_deref());

            let payload = json!({
                "active": true,
                "projectName": project_name,
                "projectPath": project_path,
                "version": hub_version,
                "knowledge": {
                    "docs": snap.docs.len(),
                    "tasks": snap.tasks_active.len(),
                    "templates": templates_count,
                    "memories": {
                        "project": snap.project_memories.len(),
                        "global": snap.global_memories.len(),
                        "legacyDecision": legacy_decision,
                        "awaitingReview": awaiting_review
                    },
                    "decisions": {
                        "total": snap.decisions.len(),
                        "current": dec_current,
                        "draft": dec_draft,
                        "historical": dec_hist
                    },
                    "relations": 0,
                    "imports": imports_count
                },
                "search": {
                    "semanticEnabled": snap.config.semantic_enabled,
                    "modelConfigured": !snap.config.semantic_model.is_empty(),
                    "modelInstalled": !snap.config.semantic_model.is_empty(),
                    "projectIndexReady": false,
                    "projectIndexStale": false,
                    "globalIndexReady": false,
                    "globalIndexStale": false
                },
                "permissions": {
                    "preset": preset,
                    "allowedCapabilities": allowed,
                    "deniedCapabilities": denied,
                    "isDefault": is_default
                },
                "capabilities": [
                    "task-updates",
                    "doc-updates",
                    "memory-tools",
                    "system-decisions",
                    "decision-migration",
                    "validation",
                    "search",
                    "template-generation"
                ]
            });
            FastPathOutcome::Responded {
                frame: tool_text_frame(raw_id, &payload),
                updated_project_root: None,
            }
        }
        _ => FastPathOutcome::ForwardToEngine,
    }
}

fn count_subdirs(dir: &Path) -> usize {
    let Ok(rd) = fs::read_dir(dir) else {
        return 0;
    };
    rd.flatten()
        .filter(|e| {
            let name = e.file_name();
            let hidden = name.to_str().is_some_and(|s| s.starts_with('.'));
            !hidden && e.file_type().map(|t| t.is_dir()).unwrap_or(false)
        })
        .count()
}

fn permission_summary(preset: Option<&str>) -> (&'static str, Vec<&'static str>, Vec<&'static str>, bool) {
    match preset {
        Some("read-only") => (
            "read-only",
            vec!["read"],
            vec!["admin", "archive", "delete", "generate", "write"],
            false,
        ),
        Some("read-write-no-delete") => (
            "read-write-no-delete",
            vec!["archive", "generate", "read", "write"],
            vec!["admin", "delete"],
            false,
        ),
        Some("generate-dry-run") => (
            "generate-dry-run",
            vec!["read"],
            vec!["admin", "archive", "delete", "generate", "write"],
            false,
        ),
        Some("read-write") => (
            "read-write",
            vec!["archive", "delete", "generate", "read", "write"],
            vec!["admin"],
            false,
        ),
        _ => (
            "read-write",
            vec!["archive", "delete", "generate", "read", "write"],
            vec!["admin"],
            true,
        ),
    }
}

// --- tasks fast-path -----------------------------------------------------------------------------

fn handle_tasks(
    raw_id: &str,
    action: &str,
    args: &Map<String, Value>,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
) -> FastPathOutcome {
    let Some(root) = project_root else {
        return match action {
            "get" | "list" | "board" => FastPathOutcome::Responded {
                frame: no_project_frame(raw_id),
                updated_project_root: None,
            },
            _ => FastPathOutcome::ForwardToEngine,
        };
    };

    match action {
        "get" => {
            if has_unknown_args(args, &["taskId"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let raw_task_id = str_arg(args, "taskId").trim();
            if raw_task_id.is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "taskId is required"),
                    updated_project_root: None,
                };
            }
            let norm_id = raw_task_id.strip_prefix("task-").unwrap_or(raw_task_id);
            let Ok((_, tasks)) = cache.list_tasks(root, true) else {
                return FastPathOutcome::ForwardToEngine;
            };
            let found = tasks
                .iter()
                .find(|t| t.id == norm_id || t.id.eq_ignore_ascii_case(norm_id));
            match found {
                Some(task) => FastPathOutcome::Responded {
                    frame: tool_text_frame(raw_id, &task_to_wire(task)),
                    updated_project_root: None,
                },
                None => FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, &format!("Task not found: {raw_task_id}")),
                    updated_project_root: None,
                },
            }
        }
        "list" => {
            const ALLOWED: &[&str] = &[
                "status",
                "priority",
                "assignee",
                "unassigned",
                "label",
                "spec",
                "parent",
                "query",
                "includeHistorical",
                "limit",
                "cursor",
                "offset",
                "detail",
            ];
            if has_unknown_args(args, ALLOWED) {
                return FastPathOutcome::ForwardToEngine;
            }
            let detail = str_arg(args, "detail");
            if !detail.is_empty() && detail != "summary" && detail != "full" {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "detail must be summary or full"),
                    updated_project_root: None,
                };
            }
            let unassigned = bool_arg(args, "unassigned");
            let assignee = str_arg(args, "assignee").trim();
            if unassigned && !assignee.is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(
                        raw_id,
                        "unassigned and assignee cannot be used together",
                    ),
                    updated_project_root: None,
                };
            }
            let limit = match parse_limit(args.get("limit"), DEFAULT_TASK_PAGE_SIZE) {
                Ok(n) => n,
                Err(msg) => {
                    return FastPathOutcome::Responded {
                        frame: tool_error_frame(raw_id, msg),
                        updated_project_root: None,
                    };
                }
            };
            let include_historical = bool_arg(args, "includeHistorical");
            let Ok((_, tasks)) = cache.list_tasks(root, include_historical) else {
                return FastPathOutcome::ForwardToEngine;
            };
            let nil_source = !include_historical && tasks.is_empty();
            let status_f = str_arg(args, "status");
            let priority_f = str_arg(args, "priority");
            let label_f = str_arg(args, "label");
            let spec_f = str_arg(args, "spec");
            let parent_f = str_arg(args, "parent");
            let query_f = str_arg(args, "query");

            let filtered: Vec<&TaskRecord> = tasks
                .iter()
                .filter(|t| {
                    matches_task_query(
                        t, status_f, priority_f, assignee, unassigned, label_f, spec_f, parent_f,
                        query_f,
                    )
                })
                .collect();

            if filtered.is_empty() {
                let store_root = root.join(".knowns");
                return FastPathOutcome::Responded {
                    frame: tool_text_frame(
                        raw_id,
                        &json!({
                            "results": if nil_source { Value::Null } else { json!([]) },
                            "_projectRoot": store_root.to_string_lossy(),
                            "_hint": "No tasks found. Verify the active project is correct via project({ action: \"current\" })."
                        }),
                    ),
                    updated_project_root: None,
                };
            }

            let cursor_str = str_arg(args, "cursor");
            let cursor_owned = if !cursor_str.is_empty() {
                Some(cursor_str.to_string())
            } else {
                int_arg(args, "offset")
                    .filter(|&o| o > 0)
                    .map(|o| encode_offset_cursor(o as usize))
            };

            let (page_items, total, next_cursor) =
                match page_tasks(&filtered, limit, cursor_owned.as_deref()) {
                    Ok(p) => p,
                    Err(msg) => {
                        return FastPathOutcome::Responded {
                            frame: tool_error_frame(raw_id, msg),
                            updated_project_root: None,
                        };
                    }
                };

            let results: Vec<Value> = if detail == "full" {
                page_items.iter().map(|t| task_to_wire(t)).collect()
            } else {
                page_items.iter().map(|t| task_summary(t)).collect()
            };
            let mut out = Map::new();
            out.insert("results".to_string(), Value::Array(results));
            out.insert("total".to_string(), json!(total));
            out.insert("limit".to_string(), json!(limit));
            if let Some(nc) = next_cursor {
                let shown = page_items.len();
                out.insert("nextCursor".to_string(), Value::String(nc));
                out.insert("hasMore".to_string(), Value::Bool(true));
                out.insert(
                    "_hint".to_string(),
                    Value::String(format!(
                        "Showing {shown} of {total} tasks; pass nextCursor as cursor (or add filters) to see the rest."
                    )),
                );
            }
            FastPathOutcome::Responded {
                frame: tool_text_frame(raw_id, &Value::Object(out)),
                updated_project_root: None,
            }
        }
        "board" => {
            if has_unknown_args(args, &["status", "limit", "cursor"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let only_status = str_arg(args, "status");
            let cursor_arg = str_arg(args, "cursor");
            if !cursor_arg.is_empty() && only_status.is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(
                        raw_id,
                        "cursor requires status: page one column at a time",
                    ),
                    updated_project_root: None,
                };
            }
            let col_limit = match parse_limit(args.get("limit"), DEFAULT_BOARD_COLUMN_LIMIT) {
                Ok(n) => n,
                Err(msg) => {
                    return FastPathOutcome::Responded {
                        frame: tool_error_frame(raw_id, msg),
                        updated_project_root: None,
                    };
                }
            };
            let Ok((cfg, tasks)) = cache.list_tasks(root, false) else {
                return FastPathOutcome::ForwardToEngine;
            };
            let base_cols: Vec<String> = if !cfg.visible_columns.is_empty() {
                cfg.visible_columns
            } else if !cfg.statuses.is_empty() {
                cfg.statuses
            } else {
                DEFAULT_STATUSES.iter().map(|s| (*s).to_string()).collect()
            };

            let mut groups: HashMap<String, Vec<&TaskRecord>> = HashMap::new();
            let mut order_cols: Vec<String> = Vec::new();
            for st in &base_cols {
                if !groups.contains_key(st) {
                    groups.insert(st.clone(), Vec::new());
                    order_cols.push(st.clone());
                }
            }
            for t in &tasks {
                if !groups.contains_key(&t.status) {
                    groups.insert(t.status.clone(), Vec::new());
                    order_cols.push(t.status.clone());
                }
                if let Some(vec) = groups.get_mut(&t.status) {
                    vec.push(t);
                }
            }

            let shown_cols: Vec<String> = if only_status.is_empty() {
                order_cols.clone()
            } else {
                order_cols
                    .iter()
                    .filter(|s| s.as_str() == only_status)
                    .cloned()
                    .collect()
            };
            if !only_status.is_empty() && shown_cols.is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(
                        raw_id,
                        &format!(
                            "unknown status \"{only_status}\"; valid statuses: {}",
                            order_cols.join(", ")
                        ),
                    ),
                    updated_project_root: None,
                };
            }

            let mut cols_out = Vec::new();
            let mut total_shown = 0usize;
            for st in &shown_cols {
                let list = groups.get(st).map(Vec::as_slice).unwrap_or(&[]);
                let count = list.len();
                total_shown += count;
                let (items, _, next_cursor) =
                    match page_tasks(list, col_limit, (!cursor_arg.is_empty()).then_some(cursor_arg)) {
                        Ok(p) => p,
                        Err(msg) => {
                            return FastPathOutcome::Responded {
                                frame: tool_error_frame(raw_id, msg),
                                updated_project_root: None,
                            };
                        }
                    };
                let mut col = Map::new();
                col.insert("status".to_string(), Value::String(st.clone()));
                col.insert(
                    "tasks".to_string(),
                    Value::Array(items.iter().map(|t| task_summary(t)).collect()),
                );
                col.insert("count".to_string(), json!(count));
                if let Some(nc) = next_cursor {
                    col.insert("nextCursor".to_string(), Value::String(nc));
                    col.insert("hasMore".to_string(), Value::Bool(true));
                }
                cols_out.push(Value::Object(col));
            }
            let total = if only_status.is_empty() {
                tasks.len()
            } else {
                total_shown
            };
            FastPathOutcome::Responded {
                frame: tool_text_frame(
                    raw_id,
                    &json!({
                        "columns": cols_out,
                        "total": total,
                        "limit": col_limit
                    }),
                ),
                updated_project_root: None,
            }
        }
        _ => FastPathOutcome::ForwardToEngine,
    }
}

#[allow(clippy::too_many_arguments)]
fn matches_task_query(
    t: &TaskRecord,
    status: &str,
    priority: &str,
    assignee: &str,
    unassigned: bool,
    label: &str,
    spec: &str,
    parent: &str,
    query: &str,
) -> bool {
    if !status.is_empty() && t.status != status {
        return false;
    }
    if !priority.is_empty() && t.priority != priority {
        return false;
    }
    let task_assignee = t.assignee.as_deref().unwrap_or("").trim();
    if unassigned && !task_assignee.is_empty() {
        return false;
    }
    if !assignee.is_empty() && !task_assignee.eq_ignore_ascii_case(assignee) {
        return false;
    }
    if !label.is_empty() && !t.labels.iter().any(|l| l == label) {
        return false;
    }
    if !spec.is_empty() {
        let norm_want = normalize_doc_path(spec);
        let norm_have = normalize_doc_path(t.spec.as_deref().unwrap_or(""));
        if norm_have != norm_want {
            return false;
        }
    }
    if !parent.is_empty() && t.parent.as_deref() != Some(parent) {
        return false;
    }
    if !query.is_empty() {
        let q = query.to_ascii_lowercase();
        let in_title = t.title.to_ascii_lowercase().contains(&q);
        let in_desc = t
            .description
            .as_deref()
            .is_some_and(|d| d.to_ascii_lowercase().contains(&q));
        let in_id = t.id.to_ascii_lowercase().contains(&q);
        if !in_title && !in_desc && !in_id {
            return false;
        }
    }
    true
}

fn task_summary(t: &TaskRecord) -> Value {
    let mut obj = Map::new();
    obj.insert("id".to_string(), Value::String(t.id.clone()));
    obj.insert("title".to_string(), Value::String(t.title.clone()));
    obj.insert("status".to_string(), Value::String(t.status.clone()));
    obj.insert("priority".to_string(), Value::String(t.priority.clone()));
    obj.insert("labels".to_string(), json!(t.labels));
    obj.insert("updatedAt".to_string(), Value::String(t.updated_at.clone()));
    if let Some(ref a) = t.assignee {
        obj.insert("assignee".to_string(), Value::String(a.clone()));
    }
    if let Some(ref p) = t.parent {
        obj.insert("parent".to_string(), Value::String(p.clone()));
    }
    if let Some(o) = t.order {
        obj.insert("order".to_string(), json!(o));
    }
    Value::Object(obj)
}

fn task_to_wire(t: &TaskRecord) -> Value {
    let mut obj = Map::new();
    obj.insert("id".to_string(), Value::String(t.id.clone()));
    obj.insert("title".to_string(), Value::String(t.title.clone()));
    if let Some(ref d) = t.description {
        obj.insert("description".to_string(), Value::String(d.clone()));
    }
    obj.insert("status".to_string(), Value::String(t.status.clone()));
    obj.insert("priority".to_string(), Value::String(t.priority.clone()));
    if let Some(ref a) = t.assignee {
        obj.insert("assignee".to_string(), Value::String(a.clone()));
    }
    obj.insert("labels".to_string(), json!(t.labels));
    if let Some(ref p) = t.parent {
        obj.insert("parent".to_string(), Value::String(p.clone()));
    }
    if let Some(ref s) = t.spec {
        obj.insert("spec".to_string(), Value::String(s.clone()));
    }
    if !t.fulfills.is_empty() {
        obj.insert("fulfills".to_string(), json!(t.fulfills));
    }
    if let Some(o) = t.order {
        obj.insert("order".to_string(), json!(o));
    }
    obj.insert("createdAt".to_string(), Value::String(t.created_at.clone()));
    obj.insert("updatedAt".to_string(), Value::String(t.updated_at.clone()));
    if let Some(ref c) = t.completed_at {
        obj.insert("completedAt".to_string(), Value::String(c.clone()));
    }
    obj.insert("archived".to_string(), Value::Bool(t.archived));
    let acs: Vec<Value> = t
        .acceptance_criteria
        .iter()
        .map(|ac| json!({ "text": ac.text, "completed": ac.completed }))
        .collect();
    obj.insert(
        "acceptanceCriteria".to_string(),
        if acs.is_empty() {
            Value::Null
        } else {
            Value::Array(acs)
        },
    );
    if let Some(ref p) = t.implementation_plan {
        obj.insert("implementationPlan".to_string(), Value::String(p.clone()));
    }
    if let Some(ref n) = t.implementation_notes {
        obj.insert("implementationNotes".to_string(), Value::String(n.clone()));
    }
    obj.insert("timeSpent".to_string(), json!(t.time_spent));
    Value::Object(obj)
}

fn parse_limit(raw: Option<&Value>, fallback: usize) -> Result<usize, &'static str> {
    let Some(v) = raw else {
        return Ok(fallback);
    };
    if v.is_null() || v.as_str() == Some("") {
        return Ok(fallback);
    }
    let parsed = if let Some(i) = v.as_i64() {
        Some(i)
    } else if let Some(f) = v.as_f64() {
        (f.fract() == 0.0).then_some(f as i64)
    } else if let Some(s) = v.as_str() {
        s.trim().parse::<i64>().ok()
    } else {
        None
    };
    match parsed {
        Some(n) if n >= 1 => Ok((n as usize).min(MAX_TASK_PAGE_SIZE)),
        _ => Err("limit must be a positive integer"),
    }
}

fn page_tasks<'a>(
    items: &[&'a TaskRecord],
    limit: usize,
    cursor: Option<&str>,
) -> Result<(Vec<&'a TaskRecord>, usize, Option<String>), &'static str> {
    let total = items.len();
    let start_idx = match cursor {
        None | Some("") => 0,
        Some(c) => match decode_cursor(c) {
            Some(Cursor::Offset(o)) => o.min(total),
            Some(Cursor::AfterId(ref after_id)) => items
                .iter()
                .position(|t| t.id.as_str() > after_id.as_str())
                .unwrap_or(total),
            None => return Err("invalid cursor"),
        },
    };
    let end_idx = (start_idx + limit).min(total);
    let page = items[start_idx..end_idx].to_vec();
    let next = if end_idx < total {
        page.last().map(|last| encode_id_cursor(&last.id))
    } else {
        None
    };
    Ok((page, total, next))
}

enum Cursor {
    Offset(usize),
    AfterId(String),
}

fn encode_offset_cursor(offset: usize) -> String {
    base64url_encode(format!("o{offset}").as_bytes())
}

fn encode_id_cursor(id: &str) -> String {
    let payload = format!("a{}", serde_json::to_string(&[id]).unwrap_or_default());
    base64url_encode(payload.as_bytes())
}

fn decode_cursor(cursor: &str) -> Option<Cursor> {
    let bytes = base64url_decode(cursor)?;
    let s = String::from_utf8(bytes).ok()?;
    if let Some(num) = s.strip_prefix('o') {
        return num.parse::<usize>().ok().map(Cursor::Offset);
    }
    if let Some(json_part) = s.strip_prefix('a') {
        let arr: Vec<Value> = serde_json::from_str(json_part).ok()?;
        let first = arr.first()?.as_str()?;
        return Some(Cursor::AfterId(first.to_string()));
    }
    None
}

// --- docs fast-path ------------------------------------------------------------------------------

fn handle_docs(
    raw_id: &str,
    action: &str,
    args: &Map<String, Value>,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
) -> FastPathOutcome {
    let Some(root) = project_root else {
        return match action {
            "get" | "list" => FastPathOutcome::Responded {
                frame: no_project_frame(raw_id),
                updated_project_root: None,
            },
            _ => FastPathOutcome::ForwardToEngine,
        };
    };

    match action {
        "list" => {
            if has_unknown_args(args, &["tag"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            // If imported docs exist, let Bun merge imported docs to guarantee parity.
            if count_subdirs(&root.join(".knowns").join("imports")) > 0 {
                return FastPathOutcome::ForwardToEngine;
            }
            let Ok(docs) = cache.list_docs(root) else {
                return FastPathOutcome::ForwardToEngine;
            };
            let tag = str_arg(args, "tag");
            let filtered: Vec<Value> = docs
                .iter()
                .filter(|d| tag.is_empty() || d.tags.iter().any(|t| t == tag))
                .map(|d| doc_to_json(d, false))
                .collect();
            if filtered.is_empty() {
                let store_root = root.join(".knowns");
                return FastPathOutcome::Responded {
                    frame: tool_text_frame(
                        raw_id,
                        &json!({
                            "results": [],
                            "_projectRoot": store_root.to_string_lossy(),
                            "_hint": "No docs found. Verify the active project is correct via project({ action: \"current\" })."
                        }),
                    ),
                    updated_project_root: None,
                };
            }
            FastPathOutcome::Responded {
                frame: tool_text_frame(raw_id, &Value::Array(filtered)),
                updated_project_root: None,
            }
        }
        "get" => {
            const ALLOWED: &[&str] = &[
                "path",
                "smart",
                "info",
                "toc",
                "includeHistory",
                "section",
                "line",
            ];
            if has_unknown_args(args, ALLOWED) {
                return FastPathOutcome::ForwardToEngine;
            }
            // Complex doc modes delegate cleanly to Bun per D3.
            if bool_arg(args, "smart")
                || bool_arg(args, "info")
                || bool_arg(args, "toc")
                || bool_arg(args, "includeHistory")
                || !str_arg(args, "section").is_empty()
                || !str_arg(args, "line").is_empty()
            {
                return FastPathOutcome::ForwardToEngine;
            }
            let raw_path = str_arg(args, "path");
            if raw_path.trim().is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "path is required"),
                    updated_project_root: None,
                };
            }
            let norm = normalize_doc_path(raw_path);
            let Ok(docs) = cache.list_docs(root) else {
                return FastPathOutcome::ForwardToEngine;
            };
            if let Some(doc) = docs.iter().find(|d| d.path == norm) {
                return FastPathOutcome::Responded {
                    frame: tool_text_frame(raw_id, &doc_to_json(doc, true)),
                    updated_project_root: None,
                };
            }
            // Imported docs live under `.knowns/imports/`; fall back if imports exist.
            if count_subdirs(&root.join(".knowns").join("imports")) > 0 {
                return FastPathOutcome::ForwardToEngine;
            }
            FastPathOutcome::Responded {
                frame: tool_error_frame(raw_id, &format!("Doc not found: {raw_path}")),
                updated_project_root: None,
            }
        }
        _ => FastPathOutcome::ForwardToEngine,
    }
}

fn doc_to_json(d: &DocRecord, include_content: bool) -> Value {
    let mut obj = Map::new();
    if !d.id.is_empty() {
        obj.insert("id".to_string(), Value::String(d.id.clone()));
    }
    obj.insert("path".to_string(), Value::String(d.path.clone()));
    obj.insert("title".to_string(), Value::String(d.title.clone()));
    if !d.description.is_empty() {
        obj.insert(
            "description".to_string(),
            Value::String(d.description.clone()),
        );
    }
    if include_content && !d.content.is_empty() {
        obj.insert("content".to_string(), Value::String(d.content.clone()));
    }
    if !d.tags.is_empty() {
        obj.insert("tags".to_string(), json!(d.tags));
    }
    if let Some(o) = d.order {
        obj.insert("order".to_string(), json!(o));
    }
    obj.insert("createdAt".to_string(), Value::String(d.created_at.clone()));
    obj.insert("updatedAt".to_string(), Value::String(d.updated_at.clone()));
    if !d.folder.is_empty() {
        obj.insert("folder".to_string(), Value::String(d.folder.clone()));
    }
    Value::Object(obj)
}

// --- memory fast-path ----------------------------------------------------------------------------

fn is_valid_memory_layer(layer: &str) -> bool {
    matches!(layer, "project" | "global")
}

fn is_valid_memory_status(status: &str) -> bool {
    matches!(
        status,
        "active" | "proposed" | "archived" | "superseded" | "rejected" | "merged"
    )
}

fn is_memory_current(m: &MemoryRecord) -> bool {
    m.status.is_empty() || m.status == "active"
}

fn handle_memory(
    raw_id: &str,
    action: &str,
    args: &Map<String, Value>,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
) -> FastPathOutcome {
    let Some(root) = project_root else {
        return match action {
            "get" | "list" => FastPathOutcome::Responded {
                frame: no_project_frame(raw_id),
                updated_project_root: None,
            },
            _ => FastPathOutcome::ForwardToEngine,
        };
    };

    match action {
        "get" => {
            if has_unknown_args(args, &["id"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let id = str_arg(args, "id").trim();
            if id.is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "id is required"),
                    updated_project_root: None,
                };
            }
            let Ok(entries) = cache.list_memories(root, "") else {
                return FastPathOutcome::ForwardToEngine;
            };
            match entries
                .iter()
                .find(|m| m.id == id && is_valid_memory_layer(&m.layer))
            {
                Some(entry) => FastPathOutcome::Responded {
                    frame: tool_text_frame(raw_id, &memory_to_json(entry)),
                    updated_project_root: None,
                },
                None => FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, &format!("memory \"{id}\" not found")),
                    updated_project_root: None,
                },
            }
        }
        "list" => {
            if has_unknown_args(args, &["layer", "category", "tag", "status", "includeAll"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let layer = str_arg(args, "layer");
            if !layer.is_empty() && !is_valid_memory_layer(layer) {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "layer must be 'project' or 'global'"),
                    updated_project_root: None,
                };
            }
            let status = str_arg(args, "status");
            if !status.is_empty() && !is_valid_memory_status(status) {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "status must be a valid memory status"),
                    updated_project_root: None,
                };
            }
            let category = str_arg(args, "category");
            let tag = str_arg(args, "tag");
            let include_all = bool_arg(args, "includeAll");
            let Ok(entries) = cache.list_memories(root, layer) else {
                return FastPathOutcome::ForwardToEngine;
            };
            let summaries: Vec<Value> = entries
                .iter()
                .filter(|m| is_valid_memory_layer(&m.layer))
                .filter(|m| category.is_empty() || m.category == category)
                .filter(|m| tag.is_empty() || m.tags.iter().any(|t| t == tag))
                .filter(|m| {
                    if !status.is_empty() {
                        m.status == status
                    } else if !include_all {
                        is_memory_current(m)
                    } else {
                        true
                    }
                })
                .map(|m| {
                    let mut s = Map::new();
                    s.insert("id".to_string(), Value::String(m.id.clone()));
                    s.insert("title".to_string(), Value::String(m.title.clone()));
                    s.insert("layer".to_string(), Value::String(m.layer.clone()));
                    if !m.category.is_empty() {
                        s.insert("category".to_string(), Value::String(m.category.clone()));
                    }
                    if !m.status.is_empty() {
                        s.insert("status".to_string(), Value::String(m.status.clone()));
                    }
                    if !m.tags.is_empty() {
                        s.insert("tags".to_string(), json!(m.tags));
                    }
                    s.insert(
                        "createdAt".to_string(),
                        Value::String(rfc3339_seconds(&m.created_at)),
                    );
                    s.insert(
                        "updatedAt".to_string(),
                        Value::String(rfc3339_seconds(&m.updated_at)),
                    );
                    Value::Object(s)
                })
                .collect();
            FastPathOutcome::Responded {
                frame: tool_text_frame(raw_id, &Value::Array(summaries)),
                updated_project_root: None,
            }
        }
        _ => FastPathOutcome::ForwardToEngine,
    }
}

fn rfc3339_seconds(ts: &str) -> String {
    if ts.is_empty() {
        return GO_ZERO_TIME.to_string();
    }
    if let Some((prefix, rest)) = ts.split_once('.') {
        if rest.ends_with('Z') {
            return format!("{prefix}Z");
        }
    }
    ts.to_string()
}

fn memory_to_json(m: &MemoryRecord) -> Value {
    let mut obj = Map::new();
    obj.insert("id".to_string(), Value::String(m.id.clone()));
    obj.insert("title".to_string(), Value::String(m.title.clone()));
    if !m.key.is_empty() {
        obj.insert("key".to_string(), Value::String(m.key.clone()));
    }
    obj.insert("layer".to_string(), Value::String(m.layer.clone()));
    if !m.category.is_empty() {
        obj.insert("category".to_string(), Value::String(m.category.clone()));
    }
    if !m.content.is_empty() {
        obj.insert("content".to_string(), Value::String(m.content.clone()));
    }
    if !m.status.is_empty() {
        obj.insert("status".to_string(), Value::String(m.status.clone()));
    }
    if !m.confidence.is_empty() {
        obj.insert("confidence".to_string(), Value::String(m.confidence.clone()));
    }
    obj.insert(
        "lastVerified".to_string(),
        Value::String(m.last_verified.clone()),
    );
    if let Some(ttl) = m.ttl_days {
        if ttl != 0 {
            obj.insert("ttlDays".to_string(), json!(ttl));
        }
    }
    if !m.sources.is_empty() {
        obj.insert("sources".to_string(), json!(m.sources));
    }
    if !m.merged_into.is_empty() {
        obj.insert("mergedInto".to_string(), Value::String(m.merged_into.clone()));
    }
    if !m.rejected_reason.is_empty() {
        obj.insert(
            "rejectedReason".to_string(),
            Value::String(m.rejected_reason.clone()),
        );
    }
    if !m.tags.is_empty() {
        obj.insert("tags".to_string(), json!(m.tags));
    }
    obj.insert("createdAt".to_string(), Value::String(m.created_at.clone()));
    obj.insert("updatedAt".to_string(), Value::String(m.updated_at.clone()));
    Value::Object(obj)
}

// --- decision fast-path --------------------------------------------------------------------------

fn is_valid_decision_status(status: &str) -> bool {
    matches!(
        status,
        "draft" | "accepted" | "superseded" | "deprecated" | "rejected" | "merged"
    )
}

fn is_decision_current(d: &DecisionRecord) -> bool {
    d.status == "accepted" && d.verified_at.is_some() && d.superseded_by.is_empty()
}

fn handle_decision(
    raw_id: &str,
    action: &str,
    args: &Map<String, Value>,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
) -> FastPathOutcome {
    let Some(root) = project_root else {
        return match action {
            "get" | "list" => FastPathOutcome::Responded {
                frame: no_project_frame(raw_id),
                updated_project_root: None,
            },
            _ => FastPathOutcome::ForwardToEngine,
        };
    };

    match action {
        "get" => {
            if has_unknown_args(args, &["id"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let id = str_arg(args, "id").trim();
            if id.is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "id is required"),
                    updated_project_root: None,
                };
            }
            let Ok(decisions) = cache.list_decisions(root) else {
                return FastPathOutcome::ForwardToEngine;
            };
            match decisions.iter().find(|d| d.id == id) {
                Some(d) => FastPathOutcome::Responded {
                    frame: tool_text_frame(raw_id, &decision_to_json(d)),
                    updated_project_root: None,
                },
                None => FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, &format!("decision \"{id}\" not found")),
                    updated_project_root: None,
                },
            }
        }
        "list" => {
            if has_unknown_args(args, &["status", "tag", "includeAll"]) {
                return FastPathOutcome::ForwardToEngine;
            }
            let status = str_arg(args, "status");
            if !status.is_empty() && !is_valid_decision_status(status) {
                return FastPathOutcome::Responded {
                    frame: tool_error_frame(raw_id, "status must be a valid decision status"),
                    updated_project_root: None,
                };
            }
            let tag = str_arg(args, "tag");
            let include_all = bool_arg(args, "includeAll");
            let Ok(decisions) = cache.list_decisions(root) else {
                return FastPathOutcome::ForwardToEngine;
            };
            if decisions.is_empty() {
                return FastPathOutcome::Responded {
                    frame: tool_text_frame(raw_id, &Value::Null),
                    updated_project_root: None,
                };
            }
            let filtered: Vec<Value> = decisions
                .iter()
                .filter(|d| {
                    if !status.is_empty() {
                        if d.status != status {
                            return false;
                        }
                    } else if !include_all && !is_decision_current(d) {
                        return false;
                    }
                    tag.is_empty() || d.tags.iter().any(|t| t == tag)
                })
                .map(decision_to_json)
                .collect();
            FastPathOutcome::Responded {
                frame: tool_text_frame(raw_id, &Value::Array(filtered)),
                updated_project_root: None,
            }
        }
        _ => FastPathOutcome::ForwardToEngine,
    }
}

fn decision_to_json(d: &DecisionRecord) -> Value {
    let mut obj = Map::new();
    obj.insert("id".to_string(), Value::String(d.id.clone()));
    obj.insert("title".to_string(), Value::String(d.title.clone()));
    obj.insert("status".to_string(), Value::String(d.status.clone()));
    if !d.supersedes.is_empty() {
        obj.insert("supersedes".to_string(), json!(d.supersedes));
    }
    if !d.superseded_by.is_empty() {
        obj.insert("supersededBy".to_string(), json!(d.superseded_by));
    }
    if !d.tags.is_empty() {
        obj.insert("tags".to_string(), json!(d.tags));
    }
    if !d.sources.is_empty() {
        obj.insert("sources".to_string(), json!(d.sources));
    }
    if !d.related_docs.is_empty() {
        obj.insert("relatedDocs".to_string(), json!(d.related_docs));
    }
    if !d.related_tasks.is_empty() {
        obj.insert("relatedTasks".to_string(), json!(d.related_tasks));
    }
    if let Some(ref v) = d.verified_at {
        obj.insert("verifiedAt".to_string(), Value::String(v.clone()));
    }
    if !d.review_state.is_empty() {
        obj.insert(
            "reviewState".to_string(),
            Value::String(d.review_state.clone()),
        );
    }
    if !d.review_blockers.is_empty() {
        obj.insert("reviewBlockers".to_string(), json!(d.review_blockers));
    }
    if !d.review_allowed_resolutions.is_empty() {
        obj.insert(
            "reviewAllowedResolutions".to_string(),
            json!(d.review_allowed_resolutions),
        );
    }
    if let Some(ref e) = d.review_evaluated_at {
        obj.insert("reviewEvaluatedAt".to_string(), Value::String(e.clone()));
    }
    if !d.review_evaluated_hash.is_empty() {
        obj.insert(
            "reviewEvaluatedHash".to_string(),
            Value::String(d.review_evaluated_hash.clone()),
        );
    }
    obj.insert("createdAt".to_string(), Value::String(d.created_at.clone()));
    obj.insert("updatedAt".to_string(), Value::String(d.updated_at.clone()));
    if !d.context.is_empty() {
        obj.insert("context".to_string(), Value::String(d.context.clone()));
    }
    if !d.decision.is_empty() {
        obj.insert("decision".to_string(), Value::String(d.decision.clone()));
    }
    if !d.alternatives_considered.is_empty() {
        obj.insert(
            "alternativesConsidered".to_string(),
            Value::String(d.alternatives_considered.clone()),
        );
    }
    if !d.consequences.is_empty() {
        obj.insert(
            "consequences".to_string(),
            Value::String(d.consequences.clone()),
        );
    }
    if !d.content.is_empty() {
        obj.insert("content".to_string(), Value::String(d.content.clone()));
    }
    Value::Object(obj)
}

// --- search fast-path (keyword & disabled-semantic hybrid) ---------------------------------------

fn handle_search(
    raw_id: &str,
    action: &str,
    args: &Map<String, Value>,
    project_root: Option<&Path>,
    cache: &KnowledgeCache,
) -> FastPathOutcome {
    if action != "search" {
        return FastPathOutcome::ForwardToEngine;
    }
    const ALLOWED: &[&str] = &[
        "query",
        "type",
        "mode",
        "limit",
        "status",
        "priority",
        "assignee",
        "label",
        "tag",
        "includeHistorical",
    ];
    if has_unknown_args(args, ALLOWED) {
        return FastPathOutcome::ForwardToEngine;
    }
    let Some(root) = project_root else {
        return FastPathOutcome::Responded {
            frame: no_project_frame(raw_id),
            updated_project_root: None,
        };
    };

    let mode = str_arg(args, "mode");
    if mode == "semantic" {
        return FastPathOutcome::ForwardToEngine;
    }
    if !mode.is_empty() && mode != "keyword" && mode != "hybrid" {
        return FastPathOutcome::ForwardToEngine;
    }

    let Ok(cfg) = cache.load_config(root) else {
        return FastPathOutcome::ForwardToEngine;
    };
    let is_hybrid_fallback = mode.is_empty() || mode == "hybrid";
    if is_hybrid_fallback && cfg.semantic_enabled {
        // Semantic search is enabled in config: let Bun run the real hybrid vector + keyword path.
        return FastPathOutcome::ForwardToEngine;
    }

    let query = str_arg(args, "query");
    if query.trim().is_empty() {
        return FastPathOutcome::Responded {
            frame: tool_error_frame(raw_id, "query is required"),
            updated_project_root: None,
        };
    }

    let search_type = {
        let t = str_arg(args, "type");
        if t.is_empty() { "all" } else { t }
    };
    if !matches!(search_type, "all" | "task" | "doc" | "memory" | "decision") {
        return FastPathOutcome::ForwardToEngine;
    }

    let status_f = str_arg(args, "status");
    let priority_f = str_arg(args, "priority");
    let assignee_f = str_arg(args, "assignee").trim();
    let label_f = str_arg(args, "label");
    let tag_f = str_arg(args, "tag");
    let include_historical = bool_arg(args, "includeHistorical");
    let limit = int_arg(args, "limit")
        .filter(|&n| n > 0)
        .map(|n| n as usize)
        .unwrap_or(20);

    let Ok(snap) = cache.snapshot(root, include_historical) else {
        return FastPathOutcome::ForwardToEngine;
    };

    let tokens = tokenize(query);
    if tokens.is_empty() {
        return FastPathOutcome::Responded {
            frame: empty_search_frame(raw_id, &snap.store_root, is_hybrid_fallback),
            updated_project_root: None,
        };
    }
    let query_lower = query.trim().to_ascii_lowercase();

    let mut hits: Vec<ScoredHit> = Vec::new();

    if search_type == "all" || search_type == "task" {
        let iter = snap
            .tasks_active
            .iter()
            .chain(snap.tasks_archive.iter());
        for t in iter {
            if !include_historical {
                if t.archived {
                    continue;
                }
                if snap.config.exclude_done_from_default_retrieval
                    && t.status == "done"
                    && status_f.is_empty()
                {
                    continue;
                }
            }
            if !status_f.is_empty() && t.status != status_f {
                continue;
            }
            if !priority_f.is_empty() && t.priority != priority_f {
                continue;
            }
            if !assignee_f.is_empty()
                && !t
                    .assignee
                    .as_deref()
                    .unwrap_or("")
                    .eq_ignore_ascii_case(assignee_f)
            {
                continue;
            }
            if !label_f.is_empty() && !t.labels.iter().any(|l| l == label_f) {
                continue;
            }
            let body = format!(
                "{}\n{}\n{}",
                t.description.as_deref().unwrap_or(""),
                t.implementation_plan.as_deref().unwrap_or(""),
                t.implementation_notes.as_deref().unwrap_or("")
            );
            let score = score_entity(&tokens, &query_lower, &t.title, &t.id, &t.labels, &body);
            if score > 0.0 {
                let mut item = Map::new();
                item.insert("type".to_string(), Value::String("task".to_string()));
                item.insert("id".to_string(), Value::String(t.id.clone()));
                item.insert("title".to_string(), Value::String(t.title.clone()));
                item.insert("score".to_string(), json!(score));
                item.insert(
                    "snippet".to_string(),
                    Value::String(build_snippet(&body, &t.title, &tokens)),
                );
                item.insert("matchedBy".to_string(), json!(["keyword"]));
                item.insert("status".to_string(), Value::String(t.status.clone()));
                item.insert("priority".to_string(), Value::String(t.priority.clone()));
                if !t.labels.is_empty() {
                    item.insert("tags".to_string(), json!(t.labels));
                }
                hits.push(ScoredHit {
                    score,
                    tie_key: format!("task:{}", t.id),
                    item,
                });
            }
        }
    }

    if search_type == "all" || search_type == "doc" {
        for d in &snap.docs {
            if !tag_f.is_empty() && !d.tags.iter().any(|t| t == tag_f) {
                continue;
            }
            let body = format!("{}\n{}", d.description, d.content);
            let score = score_entity(&tokens, &query_lower, &d.title, &d.path, &d.tags, &body);
            if score > 0.0 {
                let mut item = Map::new();
                item.insert("type".to_string(), Value::String("doc".to_string()));
                item.insert("id".to_string(), Value::String(d.path.clone()));
                item.insert("path".to_string(), Value::String(d.path.clone()));
                item.insert("title".to_string(), Value::String(d.title.clone()));
                item.insert("score".to_string(), json!(score));
                item.insert(
                    "snippet".to_string(),
                    Value::String(build_snippet(&body, &d.title, &tokens)),
                );
                item.insert("matchedBy".to_string(), json!(["keyword"]));
                if !d.tags.is_empty() {
                    item.insert("tags".to_string(), json!(d.tags));
                }
                hits.push(ScoredHit {
                    score,
                    tie_key: format!("doc:{}", d.path),
                    item,
                });
            }
        }
    }

    if search_type == "all" || search_type == "memory" {
        for m in snap
            .project_memories
            .iter()
            .chain(snap.global_memories.iter())
        {
            if !status_f.is_empty() {
                if m.status != status_f {
                    continue;
                }
            } else if !include_historical && !is_memory_current(m) {
                continue;
            }
            if !tag_f.is_empty() && !m.tags.iter().any(|t| t == tag_f) {
                continue;
            }
            let score = score_entity(&tokens, &query_lower, &m.title, &m.id, &m.tags, &m.content);
            if score > 0.0 {
                let mut item = Map::new();
                item.insert("type".to_string(), Value::String("memory".to_string()));
                item.insert("id".to_string(), Value::String(m.id.clone()));
                item.insert("title".to_string(), Value::String(m.title.clone()));
                item.insert("score".to_string(), json!(score));
                item.insert(
                    "snippet".to_string(),
                    Value::String(build_snippet(&m.content, &m.title, &tokens)),
                );
                item.insert("matchedBy".to_string(), json!(["keyword"]));
                if !m.status.is_empty() {
                    item.insert("status".to_string(), Value::String(m.status.clone()));
                }
                if !m.tags.is_empty() {
                    item.insert("tags".to_string(), json!(m.tags));
                }
                item.insert("memoryLayer".to_string(), Value::String(m.layer.clone()));
                if !m.category.is_empty() {
                    item.insert("category".to_string(), Value::String(m.category.clone()));
                }
                hits.push(ScoredHit {
                    score,
                    tie_key: format!("memory:{}", m.id),
                    item,
                });
            }
        }
    }

    if search_type == "all" || search_type == "decision" {
        for d in &snap.decisions {
            if !status_f.is_empty() {
                if d.status != status_f {
                    continue;
                }
            } else if !include_historical && !is_decision_current(d) {
                continue;
            }
            if !tag_f.is_empty() && !d.tags.iter().any(|t| t == tag_f) {
                continue;
            }
            let score = score_entity(&tokens, &query_lower, &d.title, &d.id, &d.tags, &d.content);
            if score > 0.0 {
                let mut item = Map::new();
                item.insert("type".to_string(), Value::String("decision".to_string()));
                item.insert("id".to_string(), Value::String(d.id.clone()));
                item.insert("title".to_string(), Value::String(d.title.clone()));
                item.insert("score".to_string(), json!(score));
                item.insert(
                    "snippet".to_string(),
                    Value::String(build_snippet(&d.content, &d.title, &tokens)),
                );
                item.insert("matchedBy".to_string(), json!(["keyword"]));
                item.insert("status".to_string(), Value::String(d.status.clone()));
                if !d.tags.is_empty() {
                    item.insert("tags".to_string(), json!(d.tags));
                }
                hits.push(ScoredHit {
                    score,
                    tie_key: format!("decision:{}", d.id),
                    item,
                });
            }
        }
    }

    if hits.is_empty() {
        return FastPathOutcome::Responded {
            frame: empty_search_frame(raw_id, &snap.store_root, is_hybrid_fallback),
            updated_project_root: None,
        };
    }

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.tie_key.cmp(&b.tie_key))
    });
    hits.truncate(limit);

    let max_score = hits.first().map(|h| h.score).unwrap_or(0.0);
    let runtime_meta = is_hybrid_fallback.then(|| {
        json!({
            "degraded": true,
            "mode": "hybrid",
            "reason": "disabled",
            "message": "semantic search is disabled; returned keyword results only"
        })
    });

    let results: Vec<Value> = hits
        .into_iter()
        .map(|mut h| {
            h.item.insert(
                "score".to_string(),
                json!(score_to_norm(h.score, max_score)),
            );
            if let Some(ref rt) = runtime_meta {
                h.item.insert("_runtime".to_string(), rt.clone());
            }
            Value::Object(h.item)
        })
        .collect();

    FastPathOutcome::Responded {
        frame: tool_text_frame(raw_id, &Value::Array(results)),
        updated_project_root: None,
    }
}

struct ScoredHit {
    score: f64,
    tie_key: String,
    item: Map<String, Value>,
}

fn empty_search_frame(raw_id: &str, store_root: &Path, is_hybrid_fallback: bool) -> Vec<u8> {
    let mut obj = Map::new();
    obj.insert("results".to_string(), json!([]));
    obj.insert(
        "_projectRoot".to_string(),
        Value::String(store_root.to_string_lossy().into_owned()),
    );
    obj.insert(
        "_hint".to_string(),
        Value::String(
            "Search returned 0 results. Verify the active project is correct via project({ action: \"current\" }). Use project({ action: \"set\" }) to switch if needed."
                .to_string(),
        ),
    );
    if is_hybrid_fallback {
        obj.insert(
            "_runtime".to_string(),
            json!({
                "degraded": true,
                "mode": "hybrid",
                "reason": "disabled",
                "message": "semantic search is disabled; returned keyword results only"
            }),
        );
    }
    tool_text_frame(raw_id, &Value::Object(obj))
}

fn tokenize(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in s.chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '-' {
            for lc in ch.to_lowercase() {
                cur.push(lc);
            }
        } else if !cur.is_empty() {
            if !out.contains(&cur) {
                out.push(cur.clone());
            }
            cur.clear();
        }
    }
    if !cur.is_empty() && !out.contains(&cur) {
        out.push(cur);
    }
    out
}

fn score_entity(
    tokens: &[String],
    query_lower: &str,
    title: &str,
    id_or_path: &str,
    tags: &[String],
    body: &str,
) -> f64 {
    let title_l = title.to_lowercase();
    let id_l = id_or_path.to_lowercase();
    let tags_l = tags.join(" ").to_lowercase();
    let body_l = body.to_lowercase();

    let mut total = 0.0;
    let mut matched_tokens = 0usize;
    for tok in tokens {
        let mut t_score = 0.0;
        if title_l.contains(tok.as_str()) {
            t_score += 3.0;
        }
        if id_l.contains(tok.as_str()) {
            t_score += 2.5;
        }
        if tags_l.contains(tok.as_str()) {
            t_score += 2.0;
        }
        if body_l.contains(tok.as_str()) {
            let tf = body_l.matches(tok.as_str()).count().min(10) as f64;
            t_score += 1.0 + (tf / (tf + 1.5));
        }
        if t_score > 0.0 {
            matched_tokens += 1;
            total += t_score;
        }
    }
    if matched_tokens == 0 {
        return 0.0;
    }
    // Boost multi-token coverage and exact phrase hits.
    let coverage = matched_tokens as f64 / tokens.len() as f64;
    total *= 0.5 + 0.5 * coverage;
    if tokens.len() > 1 {
        if title_l.contains(query_lower) {
            total += 4.0;
        } else if body_l.contains(query_lower) {
            total += 1.5;
        }
    }
    total
}

fn score_to_norm(score: f64, max: f64) -> f64 {
    if max <= 0.0 {
        return 0.0;
    }
    let n = score / max;
    if n > 1.0 {
        return 1.0;
    }
    if n < 0.01 && score > 0.0 {
        return 0.01;
    }
    ((n * 10000.0) + 0.5).trunc() / 10000.0
}

fn build_snippet(body: &str, title: &str, tokens: &[String]) -> String {
    let source = if body.trim().is_empty() { title } else { body };
    let clean: String = source
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if clean.chars().count() <= 160 {
        return clean;
    }
    let lower = clean.to_lowercase();
    let byte_pos = tokens
        .iter()
        .filter_map(|t| lower.find(t.as_str()))
        .min()
        .unwrap_or(0);
    let char_pos = lower[..byte_pos].chars().count();
    let start_char = char_pos.saturating_sub(40);
    let snippet: String = clean.chars().skip(start_char).take(160).collect();
    if start_char > 0 {
        format!("...{snippet}...")
    } else {
        format!("{snippet}...")
    }
}

// --- Zero-dependency RFC 4648 base64url ----------------------------------------------------------

const B64_ENC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn base64url_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ENC[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64_ENC[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ENC[((triple >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(B64_ENC[(triple & 0x3f) as usize] as char);
        }
    }
    out
}

fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(input.len());
    for b in input.bytes() {
        if b == b'=' {
            continue;
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        };
        vals.push(v);
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i + 1 < vals.len() {
        let a = vals[i] as u32;
        let b = vals[i + 1] as u32;
        out.push(((a << 2) | (b >> 4)) as u8);
        if i + 2 < vals.len() {
            let c = vals[i + 2] as u32;
            out.push((((b & 0x0f) << 4) | (c >> 2)) as u8);
            if i + 3 < vals.len() {
                let d = vals[i + 3] as u32;
                out.push((((c & 0x03) << 6) | d) as u8);
            }
        }
        i += 4;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn fixture_project(label: &str, semantic_enabled: bool) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("knowns-fp-{label}-{nanos}"));
        fs::create_dir_all(dir.join(".knowns/tasks")).unwrap();
        fs::create_dir_all(dir.join(".knowns/docs/guides")).unwrap();
        fs::create_dir_all(dir.join(".knowns/memory")).unwrap();
        fs::create_dir_all(dir.join(".knowns/decisions")).unwrap();
        fs::write(
            dir.join(".knowns/config.json"),
            format!(
                r#"{{"name":"FastDemo","settings":{{"statuses":["todo","in-progress","done"],"semanticSearch":{{"enabled":{semantic_enabled}}}}}}}"#
            ),
        )
        .unwrap();
        fs::write(
            dir.join(".knowns/tasks/KN-A1.md"),
            "---\nid: KN-A1\ntitle: Rust fast path\nstatus: in-progress\npriority: high\nlabels: [rust, mcp]\ncreatedAt: '2026-12-09T00:00:00Z'\nupdatedAt: '2026-12-09T00:00:00Z'\ntimeSpent: 0\n---\n<!-- SECTION:DESCRIPTION:BEGIN -->\nZero wake reads.\n<!-- SECTION:DESCRIPTION:END -->\n",
        )
        .unwrap();
        fs::write(
            dir.join(".knowns/docs/guides/fast.md"),
            "---\nid: doc-fast\ntitle: Fast Path Guide\ndescription: Native reads\ntags: [rust]\ncreatedAt: '2026-12-09T00:00:00Z'\nupdatedAt: '2026-12-09T00:00:00Z'\n---\n# Fast Path\nZero Bun wake.\n",
        )
        .unwrap();
        dir
    }

    #[test]
    fn handles_lifecycle_and_core_reads_without_bun() {
        let dir = fixture_project("core", false);
        let cache = KnowledgeCache::new();
        let manifest = ToolsManifestCache::new(&dir.join(".knowns"), "0.36.2");
        manifest.save(&json!({"tools": [{"name": "tasks"}]}));

        // initialize
        let init_line = br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#;
        let FastPathOutcome::Responded { frame, .. } =
            try_handle_request(init_line, "0.36.2", Some(&dir), &cache, &manifest)
        else {
            panic!("expected initialize fast-path");
        };
        let init_val: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(init_val["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init_val["result"]["serverInfo"]["name"], "knowns");

        // tools/list from manifest cache
        let list_tools = br#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#;
        let FastPathOutcome::Responded { frame, .. } =
            try_handle_request(list_tools, "0.36.2", Some(&dir), &cache, &manifest)
        else {
            panic!("expected tools/list fast-path");
        };
        let tl_val: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(tl_val["result"]["tools"][0]["name"], "tasks");

        // tasks.list
        let tasks_list = br#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tasks","arguments":{"action":"list"}}}"#;
        let FastPathOutcome::Responded { frame, .. } =
            try_handle_request(tasks_list, "0.36.2", Some(&dir), &cache, &manifest)
        else {
            panic!("expected tasks.list fast-path");
        };
        let resp: Value = serde_json::from_slice(&frame).unwrap();
        let body: Value =
            serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["total"], 1);
        assert_eq!(body["results"][0]["id"], "KN-A1");

        // search hybrid degraded when semanticSearch.enabled == false
        let search_line = br#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"action":"search","query":"Rust fast"}}}"#;
        let FastPathOutcome::Responded { frame, .. } =
            try_handle_request(search_line, "0.36.2", Some(&dir), &cache, &manifest)
        else {
            panic!("expected search fast-path");
        };
        let s_resp: Value = serde_json::from_slice(&frame).unwrap();
        let s_body: Value =
            serde_json::from_str(s_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert!(s_body.as_array().unwrap().len() >= 2);
        assert_eq!(s_body[0]["_runtime"]["degraded"], true);

        // Mutations & docs.get smart=true must forward to Bun
        let create_task = br#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"tasks","arguments":{"action":"create","title":"x"}}}"#;
        assert!(matches!(
            try_handle_request(create_task, "0.36.2", Some(&dir), &cache, &manifest),
            FastPathOutcome::ForwardToEngine
        ));
        let smart_doc = br#"{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"docs","arguments":{"action":"get","path":"guides/fast","smart":true}}}"#;
        assert!(matches!(
            try_handle_request(smart_doc, "0.36.2", Some(&dir), &cache, &manifest),
            FastPathOutcome::ForwardToEngine
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cursor_roundtrip_matches_ts_format() {
        let off = encode_offset_cursor(50);
        assert!(matches!(decode_cursor(&off), Some(Cursor::Offset(50))));
        let key = encode_id_cursor("KN-A1");
        assert!(matches!(
            decode_cursor(&key),
            Some(Cursor::AfterId(ref id)) if id == "KN-A1"
        ));
    }
}
