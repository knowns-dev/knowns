use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::time::{Duration, Instant};

const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/knowns-dev/knowns/releases/latest";
const FALLBACK_RELEASES_PAGE_URL: &str = "https://github.com/knowns-dev/knowns/releases/latest";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB hard cap

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checksum_url: Option<String>,
    #[serde(default)]
    pub can_auto_install: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_install_reason: Option<String>,
}

impl UpdateCheckResult {
    pub fn silent_no_update(current_version: impl Into<String>) -> Self {
        Self {
            has_update: false,
            current_version: current_version.into(),
            latest_version: None,
            release_url: None,
            release_notes: None,
            asset_name: None,
            asset_url: None,
            checksum_url: None,
            can_auto_install: false,
            manual_install_reason: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub stage: String, // "downloading" | "verifying" | "installing" | "failed" | "cancelled"
    pub received: u64,
    pub total: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallUpdateRequest {
    pub version: String,
    pub asset_name: String,
    pub asset_url: String,
    #[serde(default)]
    pub checksum_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: Option<String>,
    browser_download_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: Option<String>,
    html_url: Option<String>,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Vec<PreIdent>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            // SemVer 2.0.0 §11.4.4: numeric identifiers always have lower precedence than non-numeric.
            (Self::Numeric(_), Self::AlphaNumeric(_)) => Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                // A normal release has higher precedence than a pre-release of the same version.
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(other.pre.iter()) {
                        match a.cmp(b) {
                            Ordering::Equal => continue,
                            ord => return ord,
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Parses a SemVer string with optional leading `v`/`V`, pre-release identifiers, and build metadata.
pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim();
    let without_prefix = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);

    // Strip build metadata (+...) per SemVer 2.0.0 §10.
    let without_build = without_prefix.split('+').next()?;
    let (core, pre_part) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };

    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }

    let mut pre = Vec::new();
    if let Some(pre_str) = pre_part {
        if pre_str.is_empty() {
            return None;
        }
        for ident in pre_str.split('.') {
            if ident.is_empty() {
                return None;
            }
            if ident.bytes().all(|b| b.is_ascii_digit()) {
                pre.push(PreIdent::Numeric(ident.parse::<u64>().ok()?));
            } else {
                pre.push(PreIdent::AlphaNumeric(ident.to_string()));
            }
        }
    }

    Some(SemVer {
        major,
        minor,
        patch,
        pre,
    })
}

/// Returns true iff `latest` is strictly newer than `current` according to SemVer 2.0.0.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

fn normalize_version_tag(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
        .to_string()
}

fn sanitize_release_url(url: Option<&str>) -> String {
    match url.map(str::trim) {
        Some(u) if u.starts_with("https://") || u.starts_with("http://") => u.to_string(),
        _ => FALLBACK_RELEASES_PAGE_URL.to_string(),
    }
}

fn sanitize_https_url(url: Option<&str>) -> Option<String> {
    let u = url?.trim();
    if u.starts_with("https://") {
        Some(u.to_string())
    } else {
        None
    }
}

/// Matches the platform-specific Desktop installer asset from a GitHub Release asset list.
pub(crate) fn select_platform_asset_for<'a>(
    assets: &'a [(String, String)],
    os: &str,
    arch: &str,
) -> Option<(&'a str, &'a str, Option<&'a str>)> {
    let matched = assets.iter().find(|(name, _)| {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".sha256") || lower.ends_with(".sig") {
            return false;
        }
        match (os, arch) {
            ("macos", "aarch64") => {
                lower.ends_with("_aarch64.dmg") || lower.ends_with("_arm64.dmg")
            }
            ("macos", "x86_64") => lower.ends_with("_x64.dmg") || lower.ends_with("_x86_64.dmg"),
            ("windows", "x86_64") => {
                lower.ends_with("_x64-setup.exe") || lower.ends_with("-setup.exe")
            }
            _ => false,
        }
    })?;

    let exact_sha_name = format!("{}.sha256", matched.0);
    let checksum = assets
        .iter()
        .find(|(name, _)| {
            name.eq_ignore_ascii_case(&exact_sha_name) || name.eq_ignore_ascii_case("SHA256SUMS")
        })
        .map(|(_, url)| url.as_str());

    Some((matched.0.as_str(), matched.1.as_str(), checksum))
}

/// Parses a 64-char hex SHA-256 digest from either a single-file `.sha256` or multi-line `SHA256SUMS`.
pub fn parse_sha256_sum(text: &str, asset_name: &str) -> Option<String> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }

    // First look for a line that explicitly names `asset_name`.
    for line in &lines {
        let mut parts = line.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(file) = parts.next() else {
            continue;
        };
        let clean_file = file.trim_start_matches('*');
        if (clean_file.eq_ignore_ascii_case(asset_name)
            || clean_file
                .rsplit(['/', '\\'])
                .next()
                .is_some_and(|base| base.eq_ignore_ascii_case(asset_name)))
            && is_hex_sha256(hash)
        {
            return Some(hash.to_ascii_lowercase());
        }
    }

    // Fallback for single-line `<64-hex>` or `<64-hex>  <name>` `.sha256` files.
    if lines.len() == 1 {
        let first_token = lines[0].split_whitespace().next()?;
        if is_hex_sha256(first_token) {
            return Some(first_token.to_ascii_lowercase());
        }
    }

    None
}

fn is_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Returns true only when a macOS `.app` bundle sits at a real, writable on-disk location
/// (not a dev build, not mounted from `/Volumes/`, not quarantined in `/AppTranslocation/`).
pub fn is_macos_bundle_replaceable(bundle_path: &str) -> bool {
    bundle_path.ends_with(".app")
        && !bundle_path.starts_with("/Volumes/")
        && !bundle_path.contains("/AppTranslocation/")
}

#[cfg(target_os = "macos")]
pub fn current_macos_bundle_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    // `<Bundle>.app/Contents/MacOS/<exe>` -> walk up 3 levels to `.app`
    let macos_dir = exe.parent()?;
    let contents_dir = macos_dir.parent()?;
    let bundle_dir = contents_dir.parent()?;
    if bundle_dir.extension().and_then(|e| e.to_str()) == Some("app") {
        Some(bundle_dir.to_path_buf())
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn check_auto_install_capability(has_asset: bool) -> (bool, Option<String>) {
    if !has_asset {
        return (
            false,
            Some("No macOS installer was attached to this release.".to_string()),
        );
    }
    let Some(bundle) = current_macos_bundle_path() else {
        return (
            false,
            Some(
                "In-app updates are only available when running the installed Knowns.app bundle."
                    .to_string(),
            ),
        );
    };
    let bundle_str = bundle.to_string_lossy();
    if !is_macos_bundle_replaceable(&bundle_str) {
        return (
            false,
            Some(
                "Move Knowns.app into Applications first to enable one-click updates.".to_string(),
            ),
        );
    }
    let writable_bundle = fs::metadata(&bundle)
        .map(|m| !m.permissions().readonly())
        .unwrap_or(false);
    let writable_parent = bundle
        .parent()
        .and_then(|p| fs::metadata(p).ok())
        .map(|m| !m.permissions().readonly())
        .unwrap_or(false);
    if !writable_bundle || !writable_parent {
        return (
            false,
            Some("Knowns.app is in a read-only folder; download the update manually.".to_string()),
        );
    }
    (true, None)
}

#[cfg(target_os = "windows")]
fn check_auto_install_capability(has_asset: bool) -> (bool, Option<String>) {
    if has_asset {
        (true, None)
    } else {
        (
            false,
            Some("No Windows setup installer was attached to this release.".to_string()),
        )
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn check_auto_install_capability(_has_asset: bool) -> (bool, Option<String>) {
    (
        false,
        Some("Automatic installation is supported on macOS and Windows.".to_string()),
    )
}

pub(crate) fn evaluate_release_json_for(
    current_version: &str,
    body: &str,
    os: &str,
    arch: &str,
) -> UpdateCheckResult {
    let Ok(release) = serde_json::from_str::<GithubRelease>(body) else {
        return UpdateCheckResult::silent_no_update(current_version);
    };

    let Some(raw_tag) = release.tag_name.as_deref() else {
        return UpdateCheckResult::silent_no_update(current_version);
    };

    if parse_semver(raw_tag).is_none() {
        return UpdateCheckResult::silent_no_update(current_version);
    }

    let latest_clean = normalize_version_tag(raw_tag);
    let has_update = is_newer_version(current_version, raw_tag);
    let release_url = Some(sanitize_release_url(release.html_url.as_deref()));
    let release_notes = release
        .body
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty());

    let safe_assets: Vec<(String, String)> = release
        .assets
        .iter()
        .filter_map(|a| {
            let name = a.name.as_deref()?.trim().to_string();
            let url = sanitize_https_url(a.browser_download_url.as_deref())?;
            Some((name, url))
        })
        .collect();

    let (asset_name, asset_url, checksum_url) =
        match select_platform_asset_for(&safe_assets, os, arch) {
            Some((name, url, sha)) => (
                Some(name.to_string()),
                Some(url.to_string()),
                sha.map(str::to_string),
            ),
            None => (None, None, None),
        };

    let (can_auto_install, manual_install_reason) = if has_update {
        check_auto_install_capability(asset_url.is_some())
    } else {
        (false, None)
    };

    UpdateCheckResult {
        has_update,
        current_version: normalize_version_tag(current_version),
        latest_version: Some(latest_clean),
        release_url,
        release_notes,
        asset_name,
        asset_url,
        checksum_url,
        can_auto_install,
        manual_install_reason,
    }
}

pub(crate) fn evaluate_release_json(current_version: &str, body: &str) -> UpdateCheckResult {
    evaluate_release_json_for(
        current_version,
        body,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

/// Non-blocking GitHub Releases latest check with timeout.
/// Silently returns `hasUpdate: false` when offline, rate-limited, or on any network/parse error.
pub async fn check_latest_release(current_version: &str) -> UpdateCheckResult {
    let normalized_current = normalize_version_tag(current_version);
    let user_agent = format!("Knowns-Desktop/{normalized_current}");

    let client = match reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .user_agent(user_agent)
        .build()
    {
        Ok(c) => c,
        Err(_) => return UpdateCheckResult::silent_no_update(normalized_current),
    };

    let response = match client
        .get(GITHUB_LATEST_RELEASE_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(_) => return UpdateCheckResult::silent_no_update(normalized_current),
    };

    if !response.status().is_success() {
        return UpdateCheckResult::silent_no_update(normalized_current);
    }

    let Ok(body) = response.text().await else {
        return UpdateCheckResult::silent_no_update(normalized_current);
    };

    evaluate_release_json(&normalized_current, &body)
}

#[cfg(target_os = "macos")]
const MACOS_SWAP_SCRIPT: &str = r#"
exec >>"$5" 2>&1
echo "$(date) knowns-update: $2"
i=0
while kill -0 "$1" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.2; i=$((i+1)); done
if kill -0 "$1" 2>/dev/null; then echo "app still running after 20s, aborting swap"; rm -rf "$4"; exit 1; fi
rm -rf "$2.old"
if mv "$2" "$2.old"; then
  if ditto "$3" "$2"; then
    rm -rf "$2.old"
    echo "replaced cleanly"
  else
    echo "ditto failed, restoring previous bundle"
    rm -rf "$2"
    mv "$2.old" "$2"
  fi
else
  echo "could not move existing app aside"
fi
open "$2"
rm -rf "$4"
"#;

/// Downloads the release installer, verifies its SHA-256 checksum (when provided by the release),
/// stages the replacement bundle/installer, and schedules swap-and-relaunch upon exit.
/// Returns `Ok(())` when the handoff succeeded and the caller should now quit the app cleanly.
pub async fn download_and_prepare_update<F>(
    req: &InstallUpdateRequest,
    current_version: &str,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(UpdateProgressEvent),
{
    let asset_url = sanitize_https_url(Some(&req.asset_url))
        .ok_or_else(|| "Update download URL must use https://".to_string())?;
    let checksum_url = match req.checksum_url.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            sanitize_https_url(Some(raw))
                .ok_or_else(|| "Update checksum URL must use https://".to_string())?,
        ),
        _ => None,
    };

    let safe_name = Path::new(&req.asset_name)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| "Invalid update asset filename".to_string())?;

    let client = reqwest::Client::builder()
        .timeout(DOWNLOAD_TIMEOUT)
        .user_agent(format!("Knowns-Desktop/{current_version}"))
        .build()
        .map_err(|err| format!("failed to initialize HTTP client: {err}"))?;

    // Create an isolated temp directory; cleaned up automatically unless handed off to swapper.
    let work_dir = std::env::temp_dir().join(format!(
        "knowns-update-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    fs::create_dir_all(&work_dir)
        .map_err(|err| format!("failed to create update temp dir: {err}"))?;

    struct TempGuard {
        dir: PathBuf,
        keep: bool,
    }
    impl Drop for TempGuard {
        fn drop(&mut self) {
            if !self.keep {
                let _ = fs::remove_dir_all(&self.dir);
            }
        }
    }
    let mut guard = TempGuard {
        dir: work_dir.clone(),
        keep: false,
    };

    on_progress(UpdateProgressEvent {
        stage: "downloading".to_string(),
        received: 0,
        total: 0,
        message: None,
    });

    // Optional SHA-256 manifest fetched upfront so corrupt downloads fail fast.
    let expected_sha = if let Some(url) = checksum_url {
        let resp = client
            .get(&url)
            .send()
            .await
            .map_err(|err| format!("failed to fetch checksum file: {err}"))?;
        if !resp.status().is_success() {
            return Err(format!("checksum download returned HTTP {}", resp.status()));
        }
        let body = resp
            .text()
            .await
            .map_err(|err| format!("failed to read checksum file: {err}"))?;
        let digest = parse_sha256_sum(&body, safe_name)
            .ok_or_else(|| format!("checksum file does not contain SHA-256 for {safe_name}"))?;
        Some(digest)
    } else {
        None
    };

    if cancel_flag.load(AtomicOrdering::SeqCst) {
        return Err("Update cancelled".to_string());
    }

    // Stream download to disk while computing SHA-256.
    let mut resp = client
        .get(&asset_url)
        .send()
        .await
        .map_err(|err| format!("failed to download update: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("update download returned HTTP {}", resp.status()));
    }

    let total = resp.content_length().unwrap_or(0);
    if total > MAX_DOWNLOAD_BYTES {
        return Err("Update archive exceeds maximum allowed size".to_string());
    }

    let download_path = work_dir.join(safe_name);
    let mut file = File::create(&download_path)
        .map_err(|err| format!("failed to create installer file: {err}"))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit = Instant::now();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|err| format!("download interrupted: {err}"))?
    {
        if cancel_flag.load(AtomicOrdering::SeqCst) {
            return Err("Update cancelled".to_string());
        }
        received = received.saturating_add(chunk.len() as u64);
        if received > MAX_DOWNLOAD_BYTES {
            return Err("Update archive exceeded maximum allowed size".to_string());
        }
        file.write_all(&chunk)
            .map_err(|err| format!("failed writing update file: {err}"))?;
        hasher.update(&chunk);

        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            on_progress(UpdateProgressEvent {
                stage: "downloading".to_string(),
                received,
                total,
                message: None,
            });
        }
    }
    file.flush()
        .map_err(|err| format!("failed flushing update file: {err}"))?;
    drop(file);

    on_progress(UpdateProgressEvent {
        stage: "verifying".to_string(),
        received,
        total,
        message: None,
    });

    let actual_sha: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if let Some(want) = expected_sha {
        if actual_sha != want {
            return Err(format!(
                "SHA-256 checksum mismatch for {safe_name} (expected {want}, got {actual_sha})"
            ));
        }
    }

    on_progress(UpdateProgressEvent {
        stage: "installing".to_string(),
        received,
        total,
        message: None,
    });

    handoff_platform_install(&download_path, &work_dir)?;
    guard.keep = true;
    Ok(())
}

#[cfg(target_os = "macos")]
fn handoff_platform_install(dmg_path: &Path, work_dir: &Path) -> Result<(), String> {
    use std::process::{Command, Stdio};

    let bundle = current_macos_bundle_path()
        .ok_or_else(|| "Cannot locate running Knowns.app bundle".to_string())?;
    let bundle_str = bundle.to_string_lossy().to_string();
    if !is_macos_bundle_replaceable(&bundle_str) {
        return Err("Move Knowns.app into Applications before running in-app updates.".to_string());
    }

    let mount_dir = work_dir.join("mnt");
    fs::create_dir_all(&mount_dir)
        .map_err(|err| format!("failed to create DMG mount point: {err}"))?;

    let attach = Command::new("/usr/bin/hdiutil")
        .args([
            "attach",
            "-nobrowse",
            "-readonly",
            "-noautoopen",
            "-quiet",
            "-mountpoint",
        ])
        .arg(&mount_dir)
        .arg(dmg_path)
        .output()
        .map_err(|err| format!("failed to run hdiutil attach: {err}"))?;
    if !attach.status.success() {
        return Err(format!(
            "failed to mount DMG: {}",
            String::from_utf8_lossy(&attach.stderr).trim()
        ));
    }

    let staged_app = work_dir.join("Knowns.app");
    let copy_result = Command::new("/usr/bin/ditto")
        .arg(mount_dir.join("Knowns.app"))
        .arg(&staged_app)
        .output();

    // Always detach the mounted DMG regardless of copy outcome.
    let _ = Command::new("/usr/bin/hdiutil")
        .args(["detach", "-quiet", "-force"])
        .arg(&mount_dir)
        .output();

    let copy_out = copy_result.map_err(|err| format!("failed to run ditto: {err}"))?;
    if !copy_out.status.success() {
        return Err(format!(
            "failed to extract Knowns.app from DMG: {}",
            String::from_utf8_lossy(&copy_out.stderr).trim()
        ));
    }

    if !staged_app.join("Contents").join("Info.plist").is_file() {
        return Err("Downloaded DMG did not contain a valid Knowns.app bundle".to_string());
    }

    let log_file = crate::settings::logs_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("desktop-update.log");
    if let Some(parent) = log_file.parent() {
        let _ = fs::create_dir_all(parent);
    }

    Command::new("/usr/bin/nohup")
        .args(["/bin/sh", "-c", MACOS_SWAP_SCRIPT, "sh"])
        .arg(std::process::id().to_string())
        .arg(&bundle)
        .arg(&staged_app)
        .arg(work_dir)
        .arg(&log_file)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("failed to launch update swapper: {err}"))?;

    Ok(())
}

#[cfg(target_os = "windows")]
fn handoff_platform_install(installer_path: &Path, _work_dir: &Path) -> Result<(), String> {
    use std::process::{Command, Stdio};

    // Tauri NSIS installers support silent upgrade via `/S` and relaunch the updated app.
    Command::new(installer_path)
        .arg("/S")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("failed to launch installer: {err}"))?;

    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn handoff_platform_install(_installer_path: &Path, _work_dir: &Path) -> Result<(), String> {
    Err("Automatic installation is not supported on this platform.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_semver_with_prefixes_prerelease_and_build_metadata() {
        let v = parse_semver("v1.2.3").unwrap();
        assert_eq!((v.major, v.minor, v.patch), (1, 2, 3));
        assert!(v.pre.is_empty());

        let v_upper = parse_semver("V0.36.1+build.42").unwrap();
        assert_eq!((v_upper.major, v_upper.minor, v_upper.patch), (0, 36, 1));
        assert!(v_upper.pre.is_empty());

        let pre = parse_semver("v1.0.0-rc.2+sha.abc").unwrap();
        assert_eq!(
            pre.pre,
            vec![
                PreIdent::AlphaNumeric("rc".to_string()),
                PreIdent::Numeric(2),
            ]
        );

        assert!(parse_semver("not-a-version").is_none());
        assert!(parse_semver("1.2").is_none());
        assert!(parse_semver("1.2.3.4").is_none());
        assert!(parse_semver("1.2.3-").is_none());
    }

    #[test]
    fn compares_semver_versions_correctly() {
        assert!(is_newer_version("0.1.0", "v0.2.0"));
        assert!(is_newer_version("0.9.9", "0.10.0"));
        assert!(is_newer_version("0.36.0", "1.0.0"));
        assert!(!is_newer_version("0.36.0", "v0.36.0"));
        assert!(!is_newer_version("0.36.1", "v0.36.0"));

        // Pre-release vs stable and pre-release ordering
        assert!(is_newer_version("1.0.0-rc.1", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.0-rc.1"));
        assert!(is_newer_version("1.0.0-alpha.2", "1.0.0-alpha.10"));
        assert!(is_newer_version("1.0.0-alpha", "1.0.0-beta"));
        assert!(is_newer_version("1.0.0-1", "1.0.0-alpha"));
        assert!(!is_newer_version("1.0.0-beta", "1.0.0-alpha"));

        // Build metadata does not affect precedence
        assert!(!is_newer_version("1.0.0+build.1", "1.0.0+build.2"));
    }

    #[test]
    fn evaluates_github_release_payloads_and_platform_assets_safely() {
        let release_json = r###"{
            "tag_name": "v0.38.0",
            "html_url": "https://github.com/knowns-dev/knowns/releases/tag/v0.38.0",
            "body": "## What's New\n- In-app updater\n",
            "assets": [
                {"name": "Knowns_0.38.0_aarch64.dmg", "browser_download_url": "https://github.com/knowns-dev/knowns/releases/download/v0.38.0/Knowns_0.38.0_aarch64.dmg"},
                {"name": "Knowns_0.38.0_aarch64.dmg.sha256", "browser_download_url": "https://github.com/knowns-dev/knowns/releases/download/v0.38.0/Knowns_0.38.0_aarch64.dmg.sha256"},
                {"name": "Knowns_0.38.0_x64-setup.exe", "browser_download_url": "https://github.com/knowns-dev/knowns/releases/download/v0.38.0/Knowns_0.38.0_x64-setup.exe"}
            ]
        }"###;

        let mac = evaluate_release_json_for("0.37.2", release_json, "macos", "aarch64");
        assert!(mac.has_update);
        assert_eq!(mac.current_version, "0.37.2");
        assert_eq!(mac.latest_version.as_deref(), Some("0.38.0"));
        assert_eq!(mac.asset_name.as_deref(), Some("Knowns_0.38.0_aarch64.dmg"));
        assert!(mac
            .checksum_url
            .as_deref()
            .unwrap()
            .ends_with("Knowns_0.38.0_aarch64.dmg.sha256"));
        assert!(mac.release_notes.as_deref().unwrap().contains("In-app updater"));

        let win = evaluate_release_json_for("0.37.2", release_json, "windows", "x86_64");
        assert_eq!(win.asset_name.as_deref(), Some("Knowns_0.38.0_x64-setup.exe"));
        assert_eq!(win.checksum_url, None);

        let same = evaluate_release_json(
            "0.2.0",
            r#"{"tag_name":"v0.2.0","html_url":"https://github.com/knowns-dev/knowns/releases/tag/v0.2.0"}"#,
        );
        assert!(!same.has_update);
        assert_eq!(same.latest_version.as_deref(), Some("0.2.0"));

        let unsafe_url = evaluate_release_json(
            "0.1.0",
            r#"{"tag_name":"v0.2.0","html_url":"javascript:alert(1)"}"#,
        );
        assert!(unsafe_url.has_update);
        assert_eq!(
            unsafe_url.release_url.as_deref(),
            Some(FALLBACK_RELEASES_PAGE_URL)
        );

        let corrupt = evaluate_release_json("0.1.0", "not json");
        assert!(!corrupt.has_update);
        assert!(corrupt.latest_version.is_none());

        let bad_tag = evaluate_release_json("0.1.0", r#"{"tag_name":"nightly"}"#);
        assert!(!bad_tag.has_update);
        assert!(bad_tag.latest_version.is_none());
    }

    #[test]
    fn parses_single_and_multiline_sha256_files() {
        let digest = "a".repeat(64);
        let single = format!("{digest}  Knowns_0.38.0_aarch64.dmg\n");
        assert_eq!(
            parse_sha256_sum(&single, "Knowns_0.38.0_aarch64.dmg").as_deref(),
            Some(digest.as_str())
        );

        let digest_b = "b".repeat(64);
        let multi = format!(
            "{digest}  *Knowns_0.38.0_x64.dmg\n{digest_b}  Knowns_0.38.0_aarch64.dmg\n"
        );
        assert_eq!(
            parse_sha256_sum(&multi, "Knowns_0.38.0_aarch64.dmg").as_deref(),
            Some(digest_b.as_str())
        );
        assert_eq!(parse_sha256_sum(&multi, "missing.dmg"), None);
    }

    #[test]
    fn validates_macos_bundle_replaceability() {
        assert!(is_macos_bundle_replaceable("/Applications/Knowns.app"));
        assert!(is_macos_bundle_replaceable("/Users/alice/Applications/Knowns.app"));
        assert!(!is_macos_bundle_replaceable("/Volumes/Knowns/Knowns.app"));
        assert!(!is_macos_bundle_replaceable(
            "/private/var/folders/xx/AppTranslocation/1234/d/Knowns.app"
        ));
        assert!(!is_macos_bundle_replaceable("/Users/alice/dev/knowns-desktop"));
    }
}
