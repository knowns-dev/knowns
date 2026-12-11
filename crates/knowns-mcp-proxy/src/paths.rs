use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::protocol::EndpointDescriptor;

/// Replaces every character outside `[A-Za-z0-9._+-]` with `_`, matching
/// `cli/src/runtime/mcp-endpoint.ts` (`versionToken`).
pub fn version_token(version: &str) -> String {
    version
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Resolves the user's home directory (`$HOME`, then Windows `USERPROFILE`/`HOMEDRIVE+HOMEPATH`, then temp dir).
pub fn home_dir() -> PathBuf {
    if let Ok(home) = env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(profile) = env::var("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile);
            }
        }
        if let (Ok(drive), Ok(path)) = (env::var("HOMEDRIVE"), env::var("HOMEPATH")) {
            if !drive.is_empty() && !path.is_empty() {
                return PathBuf::from(format!("{drive}{path}"));
            }
        }
    }
    env::temp_dir()
}

/// Mirrors `cli/src/runtime/queue.ts` (`globalRoot`) and `proxy/paths.go`:
/// `$HOME` first, then platform home (`USERPROFILE` on Windows), then temp dir.
pub fn global_root() -> PathBuf {
    home_dir().join(".knowns")
}

/// Mirrors `runtimeRoot`: `$KNOWNS_RUNTIME_ROOT` when non-empty, else `<global_root>/runtime`.
pub fn runtime_root() -> PathBuf {
    if let Ok(v) = env::var("KNOWNS_RUNTIME_ROOT") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    global_root().join("runtime")
}

pub fn mcp_dir() -> PathBuf {
    runtime_root().join("mcp")
}

pub fn descriptor_path_with_prefix(dir: &Path, prefix: &str, version: &str) -> PathBuf {
    dir.join(format!("{prefix}-{}.json", version_token(version)))
}

pub fn read_descriptor_file(path: &Path) -> Option<EndpointDescriptor> {
    let data = fs::read_to_string(path).ok()?;
    let desc: EndpointDescriptor = serde_json::from_str(&data).ok()?;
    if desc.address.is_empty() || desc.token.is_empty() || desc.version.is_empty() {
        return None;
    }
    Some(desc)
}

/// Writes an endpoint descriptor atomically (`tmp` + rename) with owner-only permissions on Unix.
pub fn write_descriptor_atomic(
    dir: &Path,
    prefix: &str,
    desc: &EndpointDescriptor,
) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let path = descriptor_path_with_prefix(dir, prefix, &desc.version);
    let tmp = dir.join(format!(
        "{prefix}-{}.{}.tmp",
        version_token(&desc.version),
        std::process::id()
    ));
    let mut payload = serde_json::to_vec(desc).map_err(io::Error::other)?;
    payload.push(b'\n');
    fs::write(&tmp, payload)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    // On Windows `rename` can fail if destination exists and a reader holds it briefly;
    // remove + rename fallback handles replacement cleanly.
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&path);
        fs::rename(&tmp, &path)?;
    }
    Ok(path)
}

/// Removes `prefix-<version>.json` only if its stored token still matches `token`.
pub fn remove_descriptor_if_owned(dir: &Path, prefix: &str, version: &str, token: &str) {
    let path = descriptor_path_with_prefix(dir, prefix, version);
    if let Some(cur) = read_descriptor_file(&path) {
        if cur.token != token {
            return;
        }
    }
    let _ = fs::remove_file(&path);
}

/// Deterministic pipe / Unix socket address for the Rust Hub scoped to `(runtime_root, version)`.
pub fn hub_endpoint_address(rt_root: &Path, version: &str) -> String {
    let root_norm = {
        let s = rt_root.to_string_lossy().into_owned();
        #[cfg(windows)]
        {
            s.to_ascii_lowercase()
        }
        #[cfg(not(windows))]
        {
            s
        }
    };
    let hash = fnv1a64_hex(&format!("{root_norm}\0{version}\0hub"));
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\knowns-mcp-hub-{hash}")
    }
    #[cfg(unix)]
    {
        let uid = unsafe { libc_getuid() };
        let dir = env::temp_dir().join(format!("knowns-mcp-{uid}"));
        dir.join(format!("hub-{}.sock", &hash[..12]))
            .to_string_lossy()
            .into_owned()
    }
}

#[cfg(unix)]
extern "C" {
    #[link_name = "getuid"]
    fn libc_getuid() -> u32;
}

fn fnv1a64_hex(input: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in input.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Discovers candidate MCP endpoint descriptors in `dir` matching `prefix` (e.g. `"endpoint"` or `"backend"`).
pub fn discover_descriptors_with_prefix(
    dir: &Path,
    prefix: &str,
    pinned_version: Option<&str>,
) -> Vec<(PathBuf, EndpointDescriptor)> {
    if let Some(ver) = pinned_version {
        let path = descriptor_path_with_prefix(dir, prefix, ver);
        return read_descriptor_file(&path)
            .map(|d| vec![(path, d)])
            .unwrap_or_default();
    }

    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };

    let head = format!("{prefix}-");
    let mut found: Vec<(SystemTime, PathBuf, EndpointDescriptor)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.starts_with(&head) || !name.ends_with(".json") {
            continue;
        }
        let Some(desc) = read_descriptor_file(&path) else {
            continue;
        };
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        found.push((mtime, path, desc));
    }

    found.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.2.started_at.cmp(&a.2.started_at))
    });

    found.into_iter().map(|(_, p, d)| (p, d)).collect()
}

pub fn discover_descriptors(
    dir: &Path,
    pinned_version: Option<&str>,
) -> Vec<(PathBuf, EndpointDescriptor)> {
    discover_descriptors_with_prefix(dir, "endpoint", pinned_version)
}

/// Returns a clean absolute current working directory without Windows `\\?\` extended-path prefix.
pub fn current_abs_cwd() -> Result<String, String> {
    let cwd = env::current_dir().map_err(|e| format!("cannot read working directory: {e}"))?;
    let s = cwd.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return Ok(stripped.to_string());
        }
    }
    Ok(s)
}

/// Minimal ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) with zero chrono dependency.
pub fn now_iso8601_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Howard Hinnant's civil_from_days algorithm
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    let hh = sod / 3600;
    let mm = (sod % 3600) / 60;
    let ss = sod % 60;
    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_token_sanitizes_invalid_chars() {
        assert_eq!(version_token("0.36.2"), "0.36.2");
        assert_eq!(version_token("1.0.0-beta.1+build"), "1.0.0-beta.1+build");
        assert_eq!(version_token("0.36.2/dev:test"), "0.36.2_dev_test");
    }

    #[test]
    fn discover_descriptors_sorts_newest_first() {
        let tmp = env::temp_dir().join(format!(
            "knowns-mcp-proxy-test-paths-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let older = r#"{"proxy_protocol":1,"version":"0.34.1","kind":"windows_pipe","address":"\\\\.\\pipe\\a","token":"tok1","pid":111,"started_at":"2026-12-07T10:00:00Z"}"#;
        let newer = r#"{"proxy_protocol":1,"version":"0.36.2","kind":"windows_pipe","address":"\\\\.\\pipe\\b","token":"tok2","pid":222,"started_at":"2026-12-07T15:00:00Z"}"#;
        fs::write(tmp.join("endpoint-0.34.1.json"), older).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(tmp.join("endpoint-0.36.2.json"), newer).unwrap();
        fs::write(tmp.join("backend-0.36.2.json"), newer).unwrap();
        fs::write(tmp.join("ignored.json"), "{}").unwrap();

        let all = discover_descriptors(&tmp, None);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].1.version, "0.36.2");
        assert_eq!(all[1].1.version, "0.34.1");

        let back = discover_descriptors_with_prefix(&tmp, "backend", None);
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].1.version, "0.36.2");

        let pinned = discover_descriptors(&tmp, Some("0.34.1"));
        assert_eq!(pinned.len(), 1);
        assert_eq!(pinned[0].1.version, "0.34.1");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn iso8601_utc_is_well_formed() {
        let ts = now_iso8601_utc();
        assert_eq!(ts.len(), 20);
        assert!(ts.ends_with('Z'));
        assert_eq!(&ts[4..5], "-");
        assert_eq!(&ts[10..11], "T");
    }
}
