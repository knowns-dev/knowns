use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde_json::Value;

use crate::paths;

pub const DEFAULT_CACHE_TTL_MS: u64 = 120_000;
pub const GO_ZERO_TIME: &str = "0001-01-01T00:00:00Z";
pub const DEFAULT_STATUSES: &[&str] = &[
    "todo",
    "in-progress",
    "in-review",
    "done",
    "blocked",
    "on-hold",
    "urgent",
];

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    mtime_ns: u128,
    size: u64,
}

fn file_stamp(meta: &fs::Metadata) -> FileStamp {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    FileStamp {
        mtime_ns,
        size: meta.len(),
    }
}

#[derive(Debug, Clone)]
struct CachedFile<T> {
    stamp: FileStamp,
    value: T,
}

#[derive(Debug, Clone)]
pub struct ProjectConfig {
    pub name: String,
    pub statuses: Vec<String>,
    pub visible_columns: Vec<String>,
    pub semantic_enabled: bool,
    pub semantic_model: String,
    pub semantic_backend: String,
    pub semantic_mode: String,
    pub exclude_done_from_default_retrieval: bool,
    pub permission_preset: Option<String>,
}

impl Default for ProjectConfig {
    fn default() -> Self {
        Self {
            name: String::new(),
            statuses: DEFAULT_STATUSES.iter().map(|s| (*s).to_string()).collect(),
            visible_columns: Vec::new(),
            semantic_enabled: false,
            semantic_model: String::new(),
            semantic_backend: String::new(),
            semantic_mode: String::new(),
            exclude_done_from_default_retrieval: true,
            permission_preset: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AcceptanceCriterion {
    pub text: String,
    pub completed: bool,
}

#[derive(Debug, Clone)]
pub struct TaskRecord {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: String,
    pub assignee: Option<String>,
    pub labels: Vec<String>,
    pub parent: Option<String>,
    pub spec: Option<String>,
    pub fulfills: Vec<String>,
    pub order: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    pub archived: bool,
    pub time_spent: i64,
    pub acceptance_criteria: Vec<AcceptanceCriterion>,
    pub implementation_plan: Option<String>,
    pub implementation_notes: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DocRecord {
    pub id: String,
    pub path: String,
    pub title: String,
    pub description: String,
    pub content: String,
    pub tags: Vec<String>,
    pub order: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
    pub folder: String,
}

#[derive(Debug, Clone)]
pub struct MemoryRecord {
    pub id: String,
    pub title: String,
    pub key: String,
    pub layer: String,
    pub category: String,
    pub content: String,
    pub status: String,
    pub confidence: String,
    pub last_verified: String,
    pub ttl_days: Option<i64>,
    pub sources: Vec<String>,
    pub merged_into: String,
    pub rejected_reason: String,
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub struct DecisionRecord {
    pub id: String,
    pub title: String,
    pub status: String,
    pub supersedes: Vec<String>,
    pub superseded_by: Vec<String>,
    pub tags: Vec<String>,
    pub sources: Vec<String>,
    pub related_docs: Vec<String>,
    pub related_tasks: Vec<String>,
    pub verified_at: Option<String>,
    pub review_state: String,
    pub review_blockers: Vec<String>,
    pub review_allowed_resolutions: Vec<String>,
    pub review_evaluated_at: Option<String>,
    pub review_evaluated_hash: String,
    pub created_at: String,
    pub updated_at: String,
    pub context: String,
    pub decision: String,
    pub alternatives_considered: String,
    pub consequences: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct ProjectSnapshot {
    pub project_root: PathBuf,
    pub store_root: PathBuf,
    pub config: ProjectConfig,
    pub tasks_active: Vec<TaskRecord>,
    pub tasks_archive: Vec<TaskRecord>,
    pub docs: Vec<DocRecord>,
    pub project_memories: Vec<MemoryRecord>,
    pub global_memories: Vec<MemoryRecord>,
    pub decisions: Vec<DecisionRecord>,
}

struct ProjectCache {
    project_root: PathBuf,
    store_root: PathBuf,
    last_access: Instant,
    config_stamp: Option<FileStamp>,
    config: ProjectConfig,
    tasks_active: HashMap<PathBuf, CachedFile<TaskRecord>>,
    tasks_archive: HashMap<PathBuf, CachedFile<TaskRecord>>,
    docs: HashMap<PathBuf, CachedFile<DocRecord>>,
    memories: HashMap<PathBuf, CachedFile<MemoryRecord>>,
    decisions: HashMap<PathBuf, CachedFile<DecisionRecord>>,
}

struct GlobalMemoriesCache {
    dir: PathBuf,
    last_access: Instant,
    entries: HashMap<PathBuf, CachedFile<MemoryRecord>>,
}

struct CacheInner {
    projects: HashMap<PathBuf, ProjectCache>,
    global_memories: Option<GlobalMemoriesCache>,
}

pub struct KnowledgeCache {
    inner: Mutex<CacheInner>,
}

impl Default for KnowledgeCache {
    fn default() -> Self {
        Self::new()
    }
}

impl KnowledgeCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(CacheInner {
                projects: HashMap::new(),
                global_memories: None,
            }),
        }
    }

    pub fn evict_expired(&self, ttl: Duration) -> usize {
        if ttl.is_zero() {
            return 0;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let before = inner.projects.len();
        inner
            .projects
            .retain(|_, proj| proj.last_access.elapsed() < ttl);
        let mut evicted = before - inner.projects.len();
        if let Some(ref gm) = inner.global_memories {
            if gm.last_access.elapsed() >= ttl {
                inner.global_memories = None;
                evicted += 1;
            }
        }
        evicted
    }

    pub fn load_config(&self, project_root: &Path) -> Result<ProjectConfig, String> {
        let store_root = store_root_of(project_root)?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let proj = get_or_init_project(&mut inner.projects, project_root, &store_root);
        proj.last_access = Instant::now();
        sync_config(proj)?;
        Ok(proj.config.clone())
    }

    pub fn list_tasks(
        &self,
        project_root: &Path,
        include_archive: bool,
    ) -> Result<(ProjectConfig, Vec<TaskRecord>), String> {
        let store_root = store_root_of(project_root)?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let proj = get_or_init_project(&mut inner.projects, project_root, &store_root);
        proj.last_access = Instant::now();
        let _ = sync_config(proj);
        sync_tasks_dir(&store_root.join("tasks"), false, &mut proj.tasks_active);
        let mut out: Vec<TaskRecord> = proj
            .tasks_active
            .values()
            .map(|c| c.value.clone())
            .collect();
        if include_archive {
            sync_tasks_dir(&store_root.join("archive"), true, &mut proj.tasks_archive);
            out.extend(proj.tasks_archive.values().map(|c| c.value.clone()));
        }
        out.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));
        Ok((proj.config.clone(), out))
    }

    pub fn list_docs(&self, project_root: &Path) -> Result<Vec<DocRecord>, String> {
        let store_root = store_root_of(project_root)?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let proj = get_or_init_project(&mut inner.projects, project_root, &store_root);
        proj.last_access = Instant::now();
        sync_docs_dir(&store_root.join("docs"), &mut proj.docs);
        let mut out: Vec<DocRecord> = proj.docs.values().map(|c| c.value.clone()).collect();
        out.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
        Ok(out)
    }

    pub fn list_memories(
        &self,
        project_root: &Path,
        layer: &str,
    ) -> Result<Vec<MemoryRecord>, String> {
        let store_root = store_root_of(project_root)?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut out = Vec::new();
        if layer.is_empty() || layer == "project" {
            let proj = get_or_init_project(&mut inner.projects, project_root, &store_root);
            proj.last_access = Instant::now();
            sync_memories_dir(&store_root.join("memory"), "project", &mut proj.memories);
            out.extend(proj.memories.values().map(|c| c.value.clone()));
        }
        if layer.is_empty() || layer == "global" {
            let gdir = global_memory_dir();
            let gm = inner
                .global_memories
                .get_or_insert_with(|| GlobalMemoriesCache {
                    dir: gdir.clone(),
                    last_access: Instant::now(),
                    entries: HashMap::new(),
                });
            if gm.dir != gdir {
                gm.dir = gdir;
                gm.entries.clear();
            }
            gm.last_access = Instant::now();
            sync_memories_dir(&gm.dir, "global", &mut gm.entries);
            out.extend(gm.entries.values().map(|c| c.value.clone()));
        }
        out.sort_by(|a, b| {
            b.updated_at
                .as_bytes()
                .cmp(a.updated_at.as_bytes())
                .then_with(|| a.id.as_bytes().cmp(b.id.as_bytes()))
        });
        Ok(out)
    }

    pub fn list_decisions(&self, project_root: &Path) -> Result<Vec<DecisionRecord>, String> {
        let store_root = store_root_of(project_root)?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let proj = get_or_init_project(&mut inner.projects, project_root, &store_root);
        proj.last_access = Instant::now();
        sync_decisions_dir(&store_root.join("decisions"), &mut proj.decisions);
        let mut out: Vec<DecisionRecord> =
            proj.decisions.values().map(|c| c.value.clone()).collect();
        out.sort_by(|a, b| b.id.as_bytes().cmp(a.id.as_bytes()));
        Ok(out)
    }

    pub fn snapshot(
        &self,
        project_root: &Path,
        include_archive: bool,
    ) -> Result<ProjectSnapshot, String> {
        let store_root = store_root_of(project_root)?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let proj = get_or_init_project(&mut inner.projects, project_root, &store_root);
        proj.last_access = Instant::now();
        let _ = sync_config(proj);
        sync_tasks_dir(&store_root.join("tasks"), false, &mut proj.tasks_active);
        if include_archive {
            sync_tasks_dir(&store_root.join("archive"), true, &mut proj.tasks_archive);
        }
        sync_docs_dir(&store_root.join("docs"), &mut proj.docs);
        sync_memories_dir(&store_root.join("memory"), "project", &mut proj.memories);
        sync_decisions_dir(&store_root.join("decisions"), &mut proj.decisions);

        let mut tasks_active: Vec<TaskRecord> = proj
            .tasks_active
            .values()
            .map(|c| c.value.clone())
            .collect();
        tasks_active.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));

        let mut tasks_archive: Vec<TaskRecord> = if include_archive {
            proj.tasks_archive
                .values()
                .map(|c| c.value.clone())
                .collect()
        } else {
            Vec::new()
        };
        tasks_archive.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));

        let mut docs: Vec<DocRecord> = proj.docs.values().map(|c| c.value.clone()).collect();
        docs.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));

        let mut project_memories: Vec<MemoryRecord> =
            proj.memories.values().map(|c| c.value.clone()).collect();
        project_memories.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

        let mut decisions: Vec<DecisionRecord> =
            proj.decisions.values().map(|c| c.value.clone()).collect();
        decisions.sort_by(|a, b| b.id.cmp(&a.id));

        let config = proj.config.clone();
        let p_root = proj.project_root.clone();
        let s_root = proj.store_root.clone();

        let gdir = global_memory_dir();
        let gm = inner
            .global_memories
            .get_or_insert_with(|| GlobalMemoriesCache {
                dir: gdir.clone(),
                last_access: Instant::now(),
                entries: HashMap::new(),
            });
        if gm.dir != gdir {
            gm.dir = gdir;
            gm.entries.clear();
        }
        gm.last_access = Instant::now();
        sync_memories_dir(&gm.dir, "global", &mut gm.entries);
        let mut global_memories: Vec<MemoryRecord> =
            gm.entries.values().map(|c| c.value.clone()).collect();
        global_memories.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

        Ok(ProjectSnapshot {
            project_root: p_root,
            store_root: s_root,
            config,
            tasks_active,
            tasks_archive,
            docs,
            project_memories,
            global_memories,
            decisions,
        })
    }

    #[cfg(test)]
    pub fn cached_project_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .projects
            .len()
    }
}

pub fn resolve_cache_ttl() -> Duration {
    match env::var("KNOWNS_HUB_CACHE_TTL_MS") {
        Ok(raw) if !raw.trim().is_empty() => match raw.trim().parse::<u64>() {
            Ok(0) => Duration::ZERO,
            Ok(ms) => Duration::from_millis(ms),
            Err(_) => Duration::from_millis(DEFAULT_CACHE_TTL_MS),
        },
        _ => Duration::from_millis(DEFAULT_CACHE_TTL_MS),
    }
}

pub fn global_memory_dir() -> PathBuf {
    if let Ok(explicit) = env::var("KNOWNS_GLOBAL_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(".knowns").join("memory");
        }
    }
    paths::home_dir().join(".knowns").join("memory")
}

/// Locates the nearest Knowns project root (directory containing `.knowns/config.json`)
/// starting from `hint` and walking upward.
pub fn locate_project_from(hint: &str) -> Option<PathBuf> {
    let trimmed = hint.trim();
    if trimmed.is_empty() {
        return None;
    }
    let start = PathBuf::from(trimmed);
    let mut cur = if start.file_name().and_then(|n| n.to_str()) == Some(".knowns") {
        start.parent().map(Path::to_path_buf).unwrap_or(start)
    } else {
        start
    };
    loop {
        if cur.join(".knowns").join("config.json").is_file() {
            return Some(cur);
        }
        match cur.parent() {
            Some(parent) if parent != cur => cur = parent.to_path_buf(),
            _ => return None,
        }
    }
}

pub fn store_root_of(project_root: &Path) -> Result<PathBuf, String> {
    let candidate = if project_root.file_name().and_then(|n| n.to_str()) == Some(".knowns") {
        project_root.to_path_buf()
    } else {
        project_root.join(".knowns")
    };
    if candidate.join("config.json").is_file() {
        Ok(candidate)
    } else {
        Err(format!(
            "No .knowns/config.json found at {}",
            project_root.display()
        ))
    }
}

fn get_or_init_project<'a>(
    map: &'a mut HashMap<PathBuf, ProjectCache>,
    project_root: &Path,
    store_root: &Path,
) -> &'a mut ProjectCache {
    map.entry(store_root.to_path_buf())
        .or_insert_with(|| ProjectCache {
            project_root: project_root.to_path_buf(),
            store_root: store_root.to_path_buf(),
            last_access: Instant::now(),
            config_stamp: None,
            config: ProjectConfig::default(),
            tasks_active: HashMap::new(),
            tasks_archive: HashMap::new(),
            docs: HashMap::new(),
            memories: HashMap::new(),
            decisions: HashMap::new(),
        })
}

fn sync_config(proj: &mut ProjectCache) -> Result<(), String> {
    let cfg_path = proj.store_root.join("config.json");
    let meta = fs::metadata(&cfg_path).map_err(|e| format!("read config metadata: {e}"))?;
    let stamp = file_stamp(&meta);
    if proj.config_stamp.as_ref() == Some(&stamp) {
        return Ok(());
    }
    let text = fs::read_to_string(&cfg_path).map_err(|e| format!("read config.json: {e}"))?;
    let clean = strip_bom(&text);
    let val: Value =
        serde_json::from_str(clean).map_err(|e| format!("parse config.json: {e}"))?;
    proj.config = parse_config(&val);
    proj.config_stamp = Some(stamp);
    Ok(())
}

fn parse_config(val: &Value) -> ProjectConfig {
    let mut cfg = ProjectConfig::default();
    if let Some(name) = val.get("name").and_then(Value::as_str) {
        cfg.name = name.to_string();
    }
    if let Some(settings) = val.get("settings").and_then(Value::as_object) {
        if let Some(arr) = settings.get("statuses").and_then(Value::as_array) {
            let list: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect();
            if !list.is_empty() {
                cfg.statuses = list;
            }
        }
        if let Some(arr) = settings.get("visibleColumns").and_then(Value::as_array) {
            cfg.visible_columns = arr
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect();
        }
        if let Some(sem) = settings.get("semanticSearch").and_then(Value::as_object) {
            cfg.semantic_enabled = sem
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if let Some(m) = sem.get("model").and_then(Value::as_str) {
                cfg.semantic_model = m.to_string();
            }
            if let Some(vs) = sem.get("vectorStore").and_then(Value::as_object) {
                if let Some(b) = vs.get("backend").and_then(Value::as_str) {
                    cfg.semantic_backend = b.to_string();
                }
                if let Some(m) = vs.get("mode").and_then(Value::as_str) {
                    cfg.semantic_mode = m.to_string();
                }
            }
        }
        if let Some(tl) = settings.get("taskLifecycle").and_then(Value::as_object) {
            if let Some(ex) = tl
                .get("excludeDoneFromDefaultRetrieval")
                .and_then(Value::as_bool)
            {
                cfg.exclude_done_from_default_retrieval = ex;
            }
        }
        if let Some(perms) = settings.get("permissions").and_then(Value::as_object) {
            if let Some(preset) = perms.get("preset").and_then(Value::as_str) {
                if !preset.is_empty() {
                    cfg.permission_preset = Some(preset.to_string());
                }
            }
        }
    }
    cfg
}

fn sync_flat_md_dir<T, F>(dir: &Path, cache: &mut HashMap<PathBuf, CachedFile<T>>, parse: F)
where
    F: Fn(&Path, &str) -> Option<T>,
{
    let Ok(rd) = fs::read_dir(dir) else {
        cache.clear();
        return;
    };
    let mut seen = HashSet::new();
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') || !name_str.ends_with(".md") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let stamp = file_stamp(&meta);
        seen.insert(path.clone());
        let up_to_date = cache.get(&path).is_some_and(|c| c.stamp == stamp);
        if up_to_date {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Some(parsed) = parse(&path, &raw) {
                cache.insert(
                    path,
                    CachedFile {
                        stamp,
                        value: parsed,
                    },
                );
            } else {
                cache.remove(&path);
            }
        }
    }
    cache.retain(|p, _| seen.contains(p));
}

fn sync_tasks_dir(dir: &Path, archived: bool, cache: &mut HashMap<PathBuf, CachedFile<TaskRecord>>) {
    sync_flat_md_dir(dir, cache, |path, raw| parse_task(path, raw, archived));
}

fn sync_memories_dir(
    dir: &Path,
    default_layer: &str,
    cache: &mut HashMap<PathBuf, CachedFile<MemoryRecord>>,
) {
    sync_flat_md_dir(dir, cache, |path, raw| {
        parse_memory(path, raw, default_layer)
    });
}

fn sync_decisions_dir(dir: &Path, cache: &mut HashMap<PathBuf, CachedFile<DecisionRecord>>) {
    sync_flat_md_dir(dir, cache, parse_decision);
}

fn sync_docs_dir(docs_root: &Path, cache: &mut HashMap<PathBuf, CachedFile<DocRecord>>) {
    if !docs_root.is_dir() {
        cache.clear();
        return;
    }
    let mut seen = HashSet::new();
    let mut stack = vec![docs_root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if name_str.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !meta.is_file() || !name_str.ends_with(".md") {
                continue;
            }
            let stamp = file_stamp(&meta);
            seen.insert(path.clone());
            if cache.get(&path).is_some_and(|c| c.stamp == stamp) {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Some(parsed) = parse_doc(docs_root, &path, &raw) {
                    cache.insert(
                        path,
                        CachedFile {
                            stamp,
                            value: parsed,
                        },
                    );
                } else {
                    cache.remove(&path);
                }
            }
        }
    }
    cache.retain(|p, _| seen.contains(p));
}

// --- Markdown & YAML frontmatter parsing ---------------------------------------------------------

pub fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

pub fn split_frontmatter(raw: &str) -> (&str, &str) {
    let content = strip_bom(raw);
    if !content.starts_with("---") {
        return ("", content);
    }
    let mut rest = &content[3..];
    if let Some(r) = rest.strip_prefix("\r\n") {
        rest = r;
    } else if let Some(r) = rest.strip_prefix('\n') {
        rest = r;
    } else {
        return ("", content);
    }
    let Some(idx) = rest.find("\n---") else {
        return ("", content);
    };
    let mut yaml = &rest[..idx];
    if let Some(y) = yaml.strip_suffix('\r') {
        yaml = y;
    }
    let mut body = &rest[idx + 4..];
    if let Some(b) = body.strip_prefix("\r\n") {
        body = b;
    } else if let Some(b) = body.strip_prefix('\n') {
        body = b;
    }
    (yaml, body)
}

#[derive(Debug, Default)]
struct Frontmatter {
    scalars: BTreeMap<String, String>,
    lists: BTreeMap<String, Vec<String>>,
}

impl Frontmatter {
    fn str(&self, key: &str) -> Option<&str> {
        self.scalars
            .get(key)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    }

    fn i64(&self, key: &str) -> Option<i64> {
        self.scalars.get(key)?.trim().parse::<i64>().ok()
    }

    fn list(&self, key: &str) -> Vec<String> {
        self.lists.get(key).cloned().unwrap_or_default()
    }
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() || s == "null" || s == "~" {
        return String::new();
    }
    if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        return s[1..s.len() - 1].replace("''", "'");
    }
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        if let Ok(parsed) = serde_json::from_str::<String>(s) {
            return parsed;
        }
        return s[1..s.len() - 1].to_string();
    }
    s.to_string()
}

fn parse_inline_yaml_list(raw: &str) -> Vec<String> {
    let inner = raw.trim();
    let Some(body) = inner.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return Vec::new();
    };
    if body.trim().is_empty() {
        return Vec::new();
    }
    let mut items = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for ch in body.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if in_double && ch == '\\' {
            cur.push(ch);
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            cur.push(ch);
        } else if ch == '"' && !in_single {
            in_double = !in_double;
            cur.push(ch);
        } else if ch == ',' && !in_single && !in_double {
            let val = unquote_yaml_scalar(&cur);
            if !val.is_empty() {
                items.push(val);
            }
            cur.clear();
        } else {
            cur.push(ch);
        }
    }
    let val = unquote_yaml_scalar(&cur);
    if !val.is_empty() {
        items.push(val);
    }
    items
}

fn parse_frontmatter(yaml: &str) -> Frontmatter {
    let mut fm = Frontmatter::default();
    let mut active_list_key: Option<String> = None;

    for raw_line in yaml.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let is_indented = line.starts_with(' ') || line.starts_with('\t');
        if is_indented {
            let trimmed = line.trim_start();
            if let Some(item_raw) = trimmed.strip_prefix("- ") {
                if let Some(ref key) = active_list_key {
                    let item = unquote_yaml_scalar(item_raw);
                    if !item.is_empty() {
                        fm.lists.entry(key.clone()).or_default().push(item);
                    }
                }
            }
            continue;
        }
        active_list_key = None;
        let Some(colon) = line.find(':') else {
            continue;
        };
        let key = line[..colon].trim();
        if key.is_empty() {
            continue;
        }
        let rest = line[colon + 1..].trim();
        if rest.is_empty() {
            active_list_key = Some(key.to_string());
        } else if rest.starts_with('[') && rest.ends_with(']') {
            fm.lists
                .insert(key.to_string(), parse_inline_yaml_list(rest));
        } else {
            let val = unquote_yaml_scalar(rest);
            if !val.is_empty() {
                fm.scalars.insert(key.to_string(), val);
            }
        }
    }
    fm
}

fn extract_between(content: &str, begin: &str, end: &str) -> Option<String> {
    let start = content.find(begin)?;
    let from = start + begin.len();
    let stop = content[from..].find(end)? + from;
    let raw = content[from..stop]
        .replace(begin, "")
        .replace(end, "");
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn extract_section(content: &str, section_type: &str) -> Option<String> {
    let upper = section_type.to_ascii_uppercase();
    let begin = format!("<!-- SECTION:{upper}:BEGIN -->");
    let end = format!("<!-- SECTION:{upper}:END -->");
    if let Some(v) = extract_between(content, &begin, &end) {
        return Some(v);
    }
    let lower = section_type.to_ascii_lowercase();
    let legacy_begin = format!("<!-- BEGIN:{lower} -->");
    let legacy_end = format!("<!-- END:{lower} -->");
    extract_between(content, &legacy_begin, &legacy_end)
}

fn extract_ac(content: &str) -> Vec<AcceptanceCriterion> {
    let Some(block) = extract_between(content, "<!-- AC:BEGIN -->", "<!-- AC:END -->") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw_line in block.lines() {
        let line = raw_line.trim();
        let Some(rest) = line.strip_prefix('-') else {
            continue;
        };
        let rest = rest.trim_start();
        let (completed, after_box) = if let Some(r) = rest.strip_prefix("[x]") {
            (true, r)
        } else if let Some(r) = rest.strip_prefix("[X]") {
            (true, r)
        } else if let Some(r) = rest.strip_prefix("[ ]") {
            (false, r)
        } else {
            continue;
        };
        let mut text = after_box.trim_start();
        if let Some(after_hash) = text.strip_prefix('#') {
            let digits = after_hash
                .bytes()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if digits > 0 {
                let candidate = &after_hash[digits..];
                if candidate.starts_with(char::is_whitespace) {
                    text = candidate.trim_start();
                }
            }
        }
        let text = text.trim();
        if !text.is_empty() {
            out.push(AcceptanceCriterion {
                text: text.to_string(),
                completed,
            });
        }
    }
    out
}

fn id_from_task_filename(path: &Path) -> String {
    let mut name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    if let Some(stripped) = name.strip_suffix(".md") {
        name = stripped.to_string();
    }
    if let Some(stripped) = name.strip_prefix("task-") {
        name = stripped.to_string();
    }
    if let Some(cut) = name.find(" - ") {
        name.truncate(cut);
    }
    name
}

fn parse_task(path: &Path, raw: &str, archived: bool) -> Option<TaskRecord> {
    let (yaml, body) = split_frontmatter(raw);
    let fm = parse_frontmatter(yaml);
    let id = fm
        .str("id")
        .map(String::from)
        .unwrap_or_else(|| id_from_task_filename(path));
    if id.is_empty() {
        return None;
    }
    let normalized_body = body.replace("\r\n", "\n");
    Some(TaskRecord {
        id,
        title: fm.str("title").unwrap_or("").to_string(),
        description: extract_section(&normalized_body, "DESCRIPTION"),
        status: fm.str("status").unwrap_or("todo").to_string(),
        priority: fm.str("priority").unwrap_or("medium").to_string(),
        assignee: fm.str("assignee").map(String::from),
        labels: fm.list("labels"),
        parent: fm.str("parent").map(String::from),
        spec: fm.str("spec").map(String::from),
        fulfills: fm.list("fulfills"),
        order: fm.i64("order"),
        created_at: fm.str("createdAt").unwrap_or("").to_string(),
        updated_at: fm.str("updatedAt").unwrap_or("").to_string(),
        completed_at: fm.str("completedAt").map(String::from),
        archived,
        time_spent: fm.i64("timeSpent").unwrap_or(0),
        acceptance_criteria: extract_ac(&normalized_body),
        implementation_plan: extract_section(&normalized_body, "PLAN"),
        implementation_notes: extract_section(&normalized_body, "NOTES"),
    })
}

pub fn normalize_doc_path(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    while let Some(stripped) = s.strip_prefix('/') {
        s = stripped.to_string();
    }
    if let Some(stripped) = s.strip_suffix(".md") {
        s = stripped.to_string();
    }
    s.trim_matches('/').to_string()
}

fn parse_doc(docs_root: &Path, full_path: &Path, raw: &str) -> Option<DocRecord> {
    let rel = full_path.strip_prefix(docs_root).ok()?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    let norm_path = normalize_doc_path(&rel_str);
    if norm_path.is_empty() {
        return None;
    }
    let folder = match norm_path.rfind('/') {
        Some(idx) => norm_path[..idx].to_string(),
        None => String::new(),
    };
    let (yaml, body) = split_frontmatter(raw);
    let fm = parse_frontmatter(yaml);
    let title = fm.str("title").map(String::from).unwrap_or_else(|| {
        norm_path
            .rsplit('/')
            .next()
            .unwrap_or(&norm_path)
            .to_string()
    });
    Some(DocRecord {
        id: fm.str("id").unwrap_or("").to_string(),
        path: norm_path,
        title,
        description: fm.str("description").unwrap_or("").to_string(),
        content: body.replace("\r\n", "\n"),
        tags: fm.list("tags"),
        order: fm.i64("order"),
        created_at: fm.str("createdAt").unwrap_or("").to_string(),
        updated_at: fm.str("updatedAt").unwrap_or("").to_string(),
        folder,
    })
}

fn id_from_memory_filename(path: &Path) -> String {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    stem.strip_prefix("memory-").unwrap_or(stem).to_string()
}

fn parse_memory(path: &Path, raw: &str, default_layer: &str) -> Option<MemoryRecord> {
    let (yaml, body) = split_frontmatter(raw);
    let fm = parse_frontmatter(yaml);
    let id = fm
        .str("id")
        .map(String::from)
        .unwrap_or_else(|| id_from_memory_filename(path));
    if id.is_empty() {
        return None;
    }
    let layer = fm.str("layer").unwrap_or(default_layer).to_string();
    let status = fm.str("status").unwrap_or("active").to_string();
    Some(MemoryRecord {
        id,
        title: fm.str("title").unwrap_or("").to_string(),
        key: fm.str("key").unwrap_or("").to_string(),
        layer,
        category: fm.str("category").unwrap_or("").to_string(),
        content: body.replace("\r\n", "\n").trim().to_string(),
        status,
        confidence: fm.str("confidence").unwrap_or("").to_string(),
        last_verified: fm.str("lastVerified").unwrap_or(GO_ZERO_TIME).to_string(),
        ttl_days: fm.i64("ttlDays"),
        sources: fm.list("sources"),
        merged_into: fm.str("mergedInto").unwrap_or("").to_string(),
        rejected_reason: fm.str("rejectedReason").unwrap_or("").to_string(),
        tags: fm.list("tags"),
        created_at: fm.str("createdAt").unwrap_or(GO_ZERO_TIME).to_string(),
        updated_at: fm.str("updatedAt").unwrap_or(GO_ZERO_TIME).to_string(),
    })
}

fn extract_markdown_h2(body: &str, heading: &str) -> String {
    let target = format!("## {heading}");
    let lines: Vec<&str> = body.lines().collect();
    let Some(start_idx) = lines
        .iter()
        .position(|l| l.trim().eq_ignore_ascii_case(&target))
    else {
        return String::new();
    };
    let mut end_idx = lines.len();
    for (idx, line) in lines.iter().enumerate().skip(start_idx + 1) {
        if line.trim_start().starts_with("## ") {
            end_idx = idx;
            break;
        }
    }
    lines[start_idx + 1..end_idx].join("\n").trim().to_string()
}

fn parse_decision(path: &Path, raw: &str) -> Option<DecisionRecord> {
    let (yaml, body) = split_frontmatter(raw);
    let fm = parse_frontmatter(yaml);
    let id = fm
        .str("id")
        .map(String::from)
        .unwrap_or_else(|| path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string());
    if id.is_empty() {
        return None;
    }
    let normalized_body = body.replace("\r\n", "\n");
    Some(DecisionRecord {
        id,
        title: fm.str("title").unwrap_or("").to_string(),
        status: fm.str("status").unwrap_or("draft").to_string(),
        supersedes: fm.list("supersedes"),
        superseded_by: fm.list("supersededBy"),
        tags: fm.list("tags"),
        sources: fm.list("sources"),
        related_docs: fm.list("relatedDocs"),
        related_tasks: fm.list("relatedTasks"),
        verified_at: fm.str("verifiedAt").map(String::from),
        review_state: fm.str("reviewState").unwrap_or("").to_string(),
        review_blockers: fm.list("reviewBlockers"),
        review_allowed_resolutions: fm.list("reviewAllowedResolutions"),
        review_evaluated_at: fm.str("reviewEvaluatedAt").map(String::from),
        review_evaluated_hash: fm.str("reviewEvaluatedHash").unwrap_or("").to_string(),
        created_at: fm.str("createdAt").unwrap_or(GO_ZERO_TIME).to_string(),
        updated_at: fm.str("updatedAt").unwrap_or(GO_ZERO_TIME).to_string(),
        context: extract_markdown_h2(&normalized_body, "Context"),
        decision: extract_markdown_h2(&normalized_body, "Decision"),
        alternatives_considered: extract_markdown_h2(&normalized_body, "Alternatives Considered"),
        consequences: extract_markdown_h2(&normalized_body, "Consequences"),
        content: normalized_body.trim().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    fn temp_project(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("knowns-store-{label}-{nanos}"));
        fs::create_dir_all(dir.join(".knowns").join("tasks")).unwrap();
        fs::create_dir_all(dir.join(".knowns").join("docs").join("guides")).unwrap();
        fs::create_dir_all(dir.join(".knowns").join("memory")).unwrap();
        fs::create_dir_all(dir.join(".knowns").join("decisions")).unwrap();
        fs::write(
            dir.join(".knowns").join("config.json"),
            r#"{"name":"Demo","settings":{"statuses":["todo","in-progress","done"],"semanticSearch":{"enabled":false}}}"#,
        )
        .unwrap();
        dir
    }

    #[test]
    fn parses_task_doc_memory_decision_and_detects_external_edits() {
        let dir = temp_project("fresh");
        let task_file = dir.join(".knowns/tasks/KN-1.md");
        fs::write(
            &task_file,
            "---\nid: KN-1\ntitle: First task\nstatus: todo\npriority: high\nlabels:\n  - rust\ncreatedAt: '2026-12-09T00:00:00Z'\nupdatedAt: '2026-12-09T00:00:00Z'\ntimeSpent: 15\n---\n<!-- SECTION:DESCRIPTION:BEGIN -->\nHello desc\n<!-- SECTION:DESCRIPTION:END -->\n<!-- AC:BEGIN -->\n- [x] #1 Done item\n- [ ] #2 Open item\n<!-- AC:END -->\n",
        )
        .unwrap();
        fs::write(
            dir.join(".knowns/docs/guides/setup.md"),
            "---\nid: doc-1\ntitle: Setup Guide\ndescription: How to setup\ntags: [guide, onboarding]\ncreatedAt: '2026-12-09T00:00:00Z'\nupdatedAt: '2026-12-09T00:00:00Z'\n---\n# Setup\nBody text\n",
        )
        .unwrap();
        fs::write(
            dir.join(".knowns/memory/memory-m1.md"),
            "---\nid: m1\ntitle: Fast cache\nlayer: project\ncategory: pattern\nstatus: active\ntags:\n  - rust\ncreatedAt: '2026-12-09T00:00:00Z'\nupdatedAt: '2026-12-09T00:00:00Z'\n---\nKeep RAM tiny.\n",
        )
        .unwrap();
        fs::write(
            dir.join(".knowns/decisions/20261209-0100-use-rust.md"),
            "---\nid: 20261209-0100-use-rust\ntitle: Use Rust\nstatus: accepted\nverifiedAt: '2026-12-09T01:00:00Z'\ntags: [rust]\ncreatedAt: '2026-12-09T01:00:00Z'\nupdatedAt: '2026-12-09T01:00:00Z'\n---\n## Context\nHigh RAM.\n## Decision\nUse Rust fast-path.\n",
        )
        .unwrap();

        let cache = KnowledgeCache::new();
        let (cfg, tasks) = cache.list_tasks(&dir, false).unwrap();
        assert_eq!(cfg.name, "Demo");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].status, "todo");
        assert_eq!(tasks[0].acceptance_criteria.len(), 2);
        assert!(tasks[0].acceptance_criteria[0].completed);

        // External edit on disk changes size & mtime -> next read must reflect it immediately.
        fs::write(
            &task_file,
            "---\nid: KN-1\ntitle: First task updated\nstatus: done\npriority: high\nlabels: [rust]\ncreatedAt: '2026-12-09T00:00:00Z'\nupdatedAt: '2026-12-09T00:05:00Z'\ntimeSpent: 30\n---\n",
        )
        .unwrap();
        let (_, tasks2) = cache.list_tasks(&dir, false).unwrap();
        assert_eq!(tasks2[0].status, "done");
        assert_eq!(tasks2[0].title, "First task updated");

        let docs = cache.list_docs(&dir).unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0].path, "guides/setup");
        assert_eq!(docs[0].folder, "guides");

        let mems = cache.list_memories(&dir, "project").unwrap();
        assert_eq!(mems.len(), 1);
        assert_eq!(mems[0].id, "m1");

        let decs = cache.list_decisions(&dir).unwrap();
        assert_eq!(decs.len(), 1);
        assert_eq!(decs[0].decision, "Use Rust fast-path.");

        // TTL eviction clears cached projects.
        std::thread::sleep(Duration::from_millis(20));
        assert!(cache.evict_expired(Duration::from_millis(5)) >= 1);
        assert_eq!(cache.cached_project_count(), 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
