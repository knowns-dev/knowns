use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

const VERSION_STAMP_FILENAME: &str = ".knowns-version";
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncStatus {
    /// Destination was created or updated atomically.
    Synced,
    /// Destination already matched the current version and source metadata; copy skipped.
    UpToDate,
    /// Destination already existed and could not be replaced because another process (e.g., an
    /// active MCP client on Windows) held a file lock on it. Existing binary path is returned.
    SkippedLocked { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncOutcome {
    pub path: PathBuf,
    pub status: SyncStatus,
}

#[derive(Debug)]
pub enum SyncError {
    MissingHomeDir,
    SourceMissing(PathBuf),
    Io {
        context: &'static str,
        path: PathBuf,
        source: io::Error,
    },
}

impl fmt::Display for SyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingHomeDir => write!(f, "could not determine user home / local app data directory"),
            Self::SourceMissing(path) => {
                write!(f, "bundled sidecar binary not found at {}", path.display())
            }
            Self::Io {
                context,
                path,
                source,
            } => write!(f, "{context} ({}): {source}", path.display()),
        }
    }
}

impl std::error::Error for SyncError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io { source, .. } => Some(source),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct VersionStamp {
    app_version: String,
    source_len: u64,
    source_mtime_secs: u64,
    source_mtime_nanos: u32,
}

/// Executable filename inside the stable sync directory.
pub fn binary_filename() -> &'static str {
    if cfg!(windows) {
        "knowns.exe"
    } else {
        "knowns"
    }
}

/// Deterministic per-user bin directory for stable MCP binary provisioning (Spec D1 / FR-3):
/// - macOS / Linux: `~/.knowns/bin`
/// - Windows: `%LOCALAPPDATA%\knowns\bin` (fallback `%USERPROFILE%\AppData\Local\knowns\bin`)
pub fn default_sync_dir() -> Result<PathBuf, SyncError> {
    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            if !local_app_data.is_empty() {
                return Ok(PathBuf::from(local_app_data).join("knowns").join("bin"));
            }
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return Ok(PathBuf::from(profile)
                    .join("AppData")
                    .join("Local")
                    .join("knowns")
                    .join("bin"));
            }
        }
        Err(SyncError::MissingHomeDir)
    }

    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return Ok(PathBuf::from(home).join(".knowns").join("bin"));
            }
        }
        Err(SyncError::MissingHomeDir)
    }
}

/// Synchronizes `source` into the default per-user bin directory.
pub fn sync_binary(source: &Path, app_version: &str) -> Result<SyncOutcome, SyncError> {
    let dest_dir = default_sync_dir()?;
    sync_binary_to(source, &dest_dir, app_version)
}

/// Synchronizes `source` into `dest_dir` using atomic temp-file + rename and a version stamp.
pub fn sync_binary_to(
    source: &Path,
    dest_dir: &Path,
    app_version: &str,
) -> Result<SyncOutcome, SyncError> {
    sync_binary_with_renamer(source, dest_dir, app_version, |from, to| fs::rename(from, to))
}

fn sync_binary_with_renamer<F>(
    source: &Path,
    dest_dir: &Path,
    app_version: &str,
    rename_fn: F,
) -> Result<SyncOutcome, SyncError>
where
    F: FnOnce(&Path, &Path) -> io::Result<()>,
{
    let source_meta = fs::metadata(source).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            SyncError::SourceMissing(source.to_path_buf())
        } else {
            SyncError::Io {
                context: "stat source binary",
                path: source.to_path_buf(),
                source: err,
            }
        }
    })?;

    if !source_meta.is_file() {
        return Err(SyncError::SourceMissing(source.to_path_buf()));
    }

    let expected_stamp = build_stamp(&source_meta, app_version);

    fs::create_dir_all(dest_dir).map_err(|err| SyncError::Io {
        context: "create sync directory",
        path: dest_dir.to_path_buf(),
        source: err,
    })?;

    let dest_path = dest_dir.join(binary_filename());
    let stamp_path = dest_dir.join(VERSION_STAMP_FILENAME);

    if is_up_to_date(&dest_path, &stamp_path, &expected_stamp) {
        return Ok(SyncOutcome {
            path: dest_path,
            status: SyncStatus::UpToDate,
        });
    }

    // Write to a uniquely named temporary file in the same directory so rename stays on the same
    // filesystem and is atomic.
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(".knowns.sync.{}.{}.tmp", std::process::id(), counter);
    let temp_path = dest_dir.join(temp_name);

    if let Err(err) = fs::copy(source, &temp_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(SyncError::Io {
            context: "copy bundled binary to temp path",
            path: temp_path,
            source: err,
        });
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o755)) {
            let _ = fs::remove_file(&temp_path);
            return Err(SyncError::Io {
                context: "set executable permissions on synced binary",
                path: temp_path,
                source: err,
            });
        }
    }

    match rename_fn(&temp_path, &dest_path) {
        Ok(()) => {
            if let Err(err) = write_stamp_atomic(dest_dir, &stamp_path, &expected_stamp) {
                // Non-fatal: the binary itself is already atomically in place.
                eprintln!("[knowns-desktop] warning: failed to write version stamp: {err}");
            }
            Ok(SyncOutcome {
                path: dest_path,
                status: SyncStatus::Synced,
            })
        }
        Err(err) => {
            let _ = fs::remove_file(&temp_path);
            if dest_path.is_file() && is_lock_or_sharing_error(&err) {
                let reason = err.to_string();
                eprintln!(
                    "[knowns-desktop] warning: synced binary {} appears to be in use ({}); keeping existing copy until next restart",
                    dest_path.display(),
                    reason
                );
                return Ok(SyncOutcome {
                    path: dest_path,
                    status: SyncStatus::SkippedLocked { reason },
                });
            }
            Err(SyncError::Io {
                context: "rename synced binary into place",
                path: dest_path,
                source: err,
            })
        }
    }
}

fn build_stamp(meta: &fs::Metadata, app_version: &str) -> VersionStamp {
    let (secs, nanos) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));

    VersionStamp {
        app_version: app_version.to_string(),
        source_len: meta.len(),
        source_mtime_secs: secs,
        source_mtime_nanos: nanos,
    }
}

fn is_up_to_date(dest_path: &Path, stamp_path: &Path, expected: &VersionStamp) -> bool {
    let Ok(dest_meta) = fs::metadata(dest_path) else {
        return false;
    };
    if !dest_meta.is_file() || dest_meta.len() != expected.source_len {
        return false;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if dest_meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }

    let Ok(raw) = fs::read_to_string(stamp_path) else {
        return false;
    };
    let Ok(existing) = serde_json::from_str::<VersionStamp>(&raw) else {
        return false;
    };
    existing == *expected
}

fn write_stamp_atomic(
    dest_dir: &Path,
    stamp_path: &Path,
    stamp: &VersionStamp,
) -> io::Result<()> {
    let payload = serde_json::to_vec_pretty(stamp).map_err(io::Error::other)?;
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = dest_dir.join(format!(
        ".knowns-version.{}.{}.tmp",
        std::process::id(),
        counter
    ));
    fs::write(&tmp, payload)?;
    if let Err(err) = fs::rename(&tmp, stamp_path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// Identifies OS errors caused by another process holding an open lock on the target binary
/// (most notably Windows `ERROR_ACCESS_DENIED` (5), `ERROR_SHARING_VIOLATION` (32), and
/// `ERROR_LOCK_VIOLATION` (33), as well as Unix `ETXTBSY` (26)).
pub(crate) fn is_lock_or_sharing_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::PermissionDenied {
        return true;
    }
    matches!(err.raw_os_error(), Some(5 | 26 | 32 | 33))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write_source(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, bytes).expect("write source binary");
        path
    }

    #[test]
    fn fresh_sync_copies_sets_executable_and_writes_stamp() {
        let tmp = TempDir::new().unwrap();
        let src = write_source(tmp.path(), "knowns-src", b"#!/bin/sh\necho v1\n");
        let dest_dir = tmp.path().join("bin");

        let outcome = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        assert_eq!(outcome.status, SyncStatus::Synced);
        assert_eq!(outcome.path, dest_dir.join(binary_filename()));
        assert_eq!(fs::read(&outcome.path).unwrap(), b"#!/bin/sh\necho v1\n");
        assert!(dest_dir.join(VERSION_STAMP_FILENAME).is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&outcome.path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }
    }

    #[test]
    fn unchanged_launch_skips_redundant_copy() {
        let tmp = TempDir::new().unwrap();
        let src = write_source(tmp.path(), "knowns-src", b"binary-payload-v1");
        let dest_dir = tmp.path().join("bin");

        let first = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        assert_eq!(first.status, SyncStatus::Synced);

        let second = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        assert_eq!(second.status, SyncStatus::UpToDate);
        assert_eq!(second.path, first.path);
    }

    #[test]
    fn version_change_triggers_resync() {
        let tmp = TempDir::new().unwrap();
        let src = write_source(tmp.path(), "knowns-src", b"binary-payload");
        let dest_dir = tmp.path().join("bin");

        assert_eq!(
            sync_binary_to(&src, &dest_dir, "0.1.0").unwrap().status,
            SyncStatus::Synced
        );
        assert_eq!(
            sync_binary_to(&src, &dest_dir, "0.2.0").unwrap().status,
            SyncStatus::Synced
        );

        let stamp: VersionStamp = serde_json::from_str(
            &fs::read_to_string(dest_dir.join(VERSION_STAMP_FILENAME)).unwrap(),
        )
        .unwrap();
        assert_eq!(stamp.app_version, "0.2.0");
    }

    #[test]
    fn source_size_change_triggers_resync_even_with_same_version() {
        let tmp = TempDir::new().unwrap();
        let src = write_source(tmp.path(), "knowns-src", b"short");
        let dest_dir = tmp.path().join("bin");

        assert_eq!(
            sync_binary_to(&src, &dest_dir, "0.1.0").unwrap().status,
            SyncStatus::Synced
        );

        fs::write(&src, b"longer-binary-content").unwrap();
        let res = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        assert_eq!(res.status, SyncStatus::Synced);
        assert_eq!(fs::read(&res.path).unwrap(), b"longer-binary-content");
    }

    #[test]
    fn missing_destination_or_corrupt_stamp_resyncs() {
        let tmp = TempDir::new().unwrap();
        let src = write_source(tmp.path(), "knowns-src", b"payload");
        let dest_dir = tmp.path().join("bin");

        let first = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        fs::remove_file(&first.path).unwrap();

        let second = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        assert_eq!(second.status, SyncStatus::Synced);

        fs::write(dest_dir.join(VERSION_STAMP_FILENAME), "not-json").unwrap();
        let third = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        assert_eq!(third.status, SyncStatus::Synced);
    }

    #[test]
    fn windows_sharing_violation_keeps_existing_binary_without_crashing() {
        let tmp = TempDir::new().unwrap();
        let src = write_source(tmp.path(), "knowns-src", b"v1-binary");
        let dest_dir = tmp.path().join("bin");

        let first = sync_binary_to(&src, &dest_dir, "0.1.0").unwrap();
        assert_eq!(first.status, SyncStatus::Synced);

        // Simulate a newer version while an MCP client holds a lock on the destination binary.
        fs::write(&src, b"v2-binary-updated").unwrap();
        let locked = sync_binary_with_renamer(&src, &dest_dir, "0.2.0", |_from, _to| {
            Err(io::Error::from_raw_os_error(32)) // ERROR_SHARING_VIOLATION
        })
        .unwrap();

        assert_eq!(locked.path, first.path);
        assert!(matches!(locked.status, SyncStatus::SkippedLocked { .. }));
        // Original binary stays intact, and no stray temp files remain.
        assert_eq!(fs::read(&locked.path).unwrap(), b"v1-binary");
        let leftover_tmps: Vec<_> = fs::read_dir(&dest_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty());
    }

    #[test]
    fn missing_source_returns_error() {
        let tmp = TempDir::new().unwrap();
        let err = sync_binary_to(&tmp.path().join("does-not-exist"), tmp.path(), "0.1.0")
            .unwrap_err();
        assert!(matches!(err, SyncError::SourceMissing(_)));
    }
}
