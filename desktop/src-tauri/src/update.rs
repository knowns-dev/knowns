use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::time::Duration;

const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/knowns-dev/knowns/releases/latest";
const FALLBACK_RELEASES_PAGE_URL: &str = "https://github.com/knowns-dev/knowns/releases/latest";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_url: Option<String>,
}

impl UpdateCheckResult {
    pub fn silent_no_update(current_version: impl Into<String>) -> Self {
        Self {
            has_update: false,
            current_version: current_version.into(),
            latest_version: None,
            release_url: None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: Option<String>,
    html_url: Option<String>,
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

pub(crate) fn evaluate_release_json(current_version: &str, body: &str) -> UpdateCheckResult {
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

    UpdateCheckResult {
        has_update,
        current_version: normalize_version_tag(current_version),
        latest_version: Some(latest_clean),
        release_url,
    }
}

/// Non-blocking GitHub Releases latest check with 5s timeout.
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
    fn evaluates_github_release_payloads_safely() {
        let newer = evaluate_release_json(
            "0.1.0",
            r#"{"tag_name":"v0.2.0","html_url":"https://github.com/knowns-dev/knowns/releases/tag/v0.2.0"}"#,
        );
        assert!(newer.has_update);
        assert_eq!(newer.current_version, "0.1.0");
        assert_eq!(newer.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(
            newer.release_url.as_deref(),
            Some("https://github.com/knowns-dev/knowns/releases/tag/v0.2.0")
        );

        let same = evaluate_release_json(
            "0.2.0",
            r#"{"tag_name":"v0.2.0","html_url":"https://github.com/knowns-dev/knowns/releases/tag/v0.2.0"}"#,
        );
        assert!(!same.has_update);
        assert_eq!(same.latest_version.as_deref(), Some("0.2.0"));

        // Malicious or missing release URL falls back safely to official releases page.
        let unsafe_url = evaluate_release_json(
            "0.1.0",
            r#"{"tag_name":"v0.2.0","html_url":"javascript:alert(1)"}"#,
        );
        assert!(unsafe_url.has_update);
        assert_eq!(
            unsafe_url.release_url.as_deref(),
            Some(FALLBACK_RELEASES_PAGE_URL)
        );

        // Corrupt JSON or bad tag returns silent no-update.
        let corrupt = evaluate_release_json("0.1.0", "not json");
        assert!(!corrupt.has_update);
        assert!(corrupt.latest_version.is_none());

        let bad_tag = evaluate_release_json("0.1.0", r#"{"tag_name":"nightly"}"#);
        assert!(!bad_tag.has_update);
        assert!(bad_tag.latest_version.is_none());
    }
}
