//! URL and tab-identifier allowlists enforced for right-pane native child WebViews.

pub(crate) use pamu_agent_runtime::host_contracts::MAX_BROWSER_URL_CHARS;
use tauri::Url;

const TAB_ID_PREFIX: &str = "browser:";
const MAX_TAB_SUFFIX_LEN: usize = 64;
const CHILD_WEBVIEW_LABEL_PREFIX: &str = "browser-preview-";

/// Validates a frontend browser tab identifier and derives a non-main child WebView label.
pub(crate) fn tab_id_to_webview_label(tab_id: &str) -> Result<String, &'static str> {
    let Some(suffix) = tab_id.strip_prefix(TAB_ID_PREFIX) else {
        return Err("Browser tab ID must use the browser: prefix");
    };
    if suffix.is_empty() || suffix.len() > MAX_TAB_SUFFIX_LEN {
        return Err("Browser tab ID suffix length is out of bounds");
    }
    if !suffix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Browser tab ID suffix contains invalid characters");
    }
    Ok(format!("{CHILD_WEBVIEW_LABEL_PREFIX}{suffix}"))
}

/// Returns `true` if `host` identifies Tauri's privileged bundle origin.
fn is_tauri_bundle_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "tauri.localhost" || lower.ends_with(".tauri.localhost")
}

/// Checks whether a parsed URL is safe for navigation inside an unprivileged child WebView.
pub(crate) fn is_allowed_child_navigation(url: &Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if url.as_str().len() > MAX_BROWSER_URL_CHARS {
        return false;
    }
    if url.as_str().bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    match url.scheme() {
        "http" | "https" => match url.host_str() {
            Some(host) if !host.is_empty() => !is_tauri_bundle_host(host),
            _ => false,
        },
        _ => false,
    }
}

/// Validates a child-WebView `on_new_window` URL, allowing only non-blank `http:`/`https:` targets.
pub(crate) fn validate_new_window_url(url: &Url) -> Option<String> {
    if url.as_str() == "about:blank" {
        return None;
    }
    if !is_allowed_child_navigation(url) {
        return None;
    }
    Some(url.to_string())
}

/// Parses and validates an incoming URL string for right-pane browser navigation.
pub(crate) fn validate_browser_preview_url(raw: &str) -> Result<Url, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Browser URL cannot be empty");
    }
    if trimmed.len() > MAX_BROWSER_URL_CHARS {
        return Err("Browser URL exceeds maximum length");
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Browser URL contains invalid control characters");
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Browser URL is malformed")?;
    if !is_allowed_child_navigation(&parsed) {
        return Err("Browser URL scheme or host is not allowed");
    }
    Ok(parsed)
}
