//! Lightweight read-only browser preview perception helpers and `DesktopHostToolkitProvider`
//! implementing `pamu_agent_runtime::mcp::HostToolkitProvider` via `Webview::eval_with_callback`
//! without requiring frontend viewport bounds.

use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::mcp::{
    BrowserPreviewConsoleError, BrowserPreviewConsoleErrorsSnapshot, BrowserPreviewDomSummary,
    BrowserPreviewTabInfo, HostToolkitProvider, MCP_BROWSER_CONSOLE_HARD_LIMIT,
    MCP_BROWSER_DOM_HARD_MAX_CHARS,
};
use serde_json::Value;
use tauri::Webview;
use tokio::sync::oneshot;

use super::{BrowserPreviewManager, BrowserPreviewState};

/// Bounded timeout waiting for `Webview::eval_with_callback` to reply.
const PERCEPTION_EVAL_TIMEOUT: Duration = Duration::from_secs(2);

/// Initialization script installed on child browser preview WebViews to record console errors
/// and uncaught runtime errors into a bounded ring buffer without mutating page layout.
pub(super) const INSTALL_CONSOLE_ERROR_CAPTURE_SCRIPT: &str = r#"(function(){
  if (window.__pamuConsoleCaptureInstalled) return;
  window.__pamuConsoleCaptureInstalled = true;
  var MAX = 50;
  var buf = Array.isArray(window.__pamuConsoleErrors) ? window.__pamuConsoleErrors : [];
  window.__pamuConsoleErrors = buf;
  function pushEntry(level, msg, source) {
    try {
      var text = String(msg == null ? "" : msg).slice(0, 512);
      var src = source ? String(source).slice(0, 256) : null;
      buf.push({ level: level, message: text, source: src, timestamp_ms: Date.now() });
      if (buf.length > MAX) buf.splice(0, buf.length - MAX);
    } catch (_) {}
  }
  var origError = console && typeof console.error === "function" ? console.error.bind(console) : null;
  if (origError) {
    console.error = function() {
      try {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) {
          var arg = arguments[i];
          if (arg instanceof Error) parts.push(arg.message || String(arg));
          else if (typeof arg === "object" && arg !== null) {
            try { parts.push(JSON.stringify(arg)); } catch (_) { parts.push(String(arg)); }
          } else { parts.push(String(arg)); }
        }
        pushEntry("error", parts.join(" "), null);
      } catch (_) {}
      return origError.apply(console, arguments);
    };
  }
  window.addEventListener("error", function(ev) {
    var msg = (ev && ev.message) || "Uncaught error";
    var src = ev && ev.filename ? (ev.filename + (ev.lineno ? ":" + ev.lineno : "")) : null;
    pushEntry("uncaught_error", msg, src);
  });
  window.addEventListener("unhandledrejection", function(ev) {
    var reason = ev && ev.reason;
    var msg = reason instanceof Error ? (reason.message || String(reason)) : String(reason || "Unhandled rejection");
    pushEntry("unhandled_rejection", msg, null);
  });
})();"#;

/// Target WebView and cached metadata selected for a read-only perception query.
struct ResolvedPreviewTarget {
    tab_id: String,
    webview: Webview,
    fallback_url: String,
    fallback_title: Option<String>,
}

/// Evaluates `script` inside `webview` using `eval_with_callback` with a bounded timeout.
async fn eval_webview_with_timeout(webview: Webview, script: String) -> Result<String, String> {
    let (tx, rx) = oneshot::channel::<String>();
    let callback_tx = Mutex::new(Some(tx));
    webview
        .eval_with_callback(&script, move |result| {
            if let Some(sender) = callback_tx
                .lock()
                .expect("browser perception callback lock poisoned")
                .take()
            {
                let _ = sender.send(result);
            }
        })
        .map_err(|_| "Failed to evaluate read-only browser preview script.".to_string())?;
    tokio::time::timeout(PERCEPTION_EVAL_TIMEOUT, rx)
        .await
        .map_err(|_| "Timed out reading browser preview snapshot.".to_string())?
        .map_err(|_| "Browser preview callback channel closed.".to_string())
}

/// Builds the read-only JS expression extracting URL, title, readyState, and bounded DOM text.
fn build_read_dom_summary_script(max_chars: usize) -> String {
    let limit = max_chars.clamp(100, MCP_BROWSER_DOM_HARD_MAX_CHARS);
    format!(
        r#"(function(){{
  var cap = {limit};
  var raw = (document.body && typeof document.body.innerText === "string") ? document.body.innerText : "";
  var normalized = raw.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{{3,}}/g, "\n\n").trim();
  var truncated = normalized.length > cap;
  return JSON.stringify({{
    url: String(window.location && window.location.href || ""),
    title: String(document.title || ""),
    ready_state: String(document.readyState || "unknown"),
    text_summary: truncated ? normalized.slice(0, cap) : normalized,
    truncated: truncated
  }});
}})()"#
    )
}

/// Builds the read-only JS expression reading recent captured console/runtime errors.
fn build_read_console_errors_script(limit: usize) -> String {
    let cap = limit.clamp(1, MCP_BROWSER_CONSOLE_HARD_LIMIT);
    format!(
        r#"(function(){{
  var list = Array.isArray(window.__pamuConsoleErrors) ? window.__pamuConsoleErrors : [];
  var total = list.length;
  var slice = list.slice(Math.max(0, total - {cap}));
  return JSON.stringify({{
    url: String(window.location && window.location.href || ""),
    errors: slice,
    truncated: total > slice.length
  }});
}})()"#
    )
}

/// Decodes a `Webview::eval_with_callback` string or JSON-encoded string payload into a `Value`.
fn decode_eval_json_value(raw: &str) -> Option<Value> {
    let first: Value = serde_json::from_str(raw.trim()).ok()?;
    match first {
        Value::String(inner) => serde_json::from_str(&inner).ok(),
        other => Some(other),
    }
}

/// Parses and bounds the JSON output returned by `build_read_dom_summary_script`.
pub(crate) fn parse_dom_summary_output(
    raw: &str,
    tab_id: String,
    fallback_url: String,
    fallback_title: Option<String>,
    max_chars: usize,
) -> BrowserPreviewDomSummary {
    let cap = max_chars.clamp(100, MCP_BROWSER_DOM_HARD_MAX_CHARS);
    let parsed = decode_eval_json_value(raw);
    let obj = parsed.as_ref().and_then(Value::as_object);
    let url = obj
        .and_then(|m| m.get("url"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(fallback_url);
    let title = obj
        .and_then(|m| m.get("title"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| fallback_title.unwrap_or_default());
    let ready_state = obj
        .and_then(|m| m.get("ready_state"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| "unknown".to_string());
    let raw_text = obj
        .and_then(|m| m.get("text_summary"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let reported_truncated = obj
        .and_then(|m| m.get("truncated"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let char_count = raw_text.chars().count();
    let text_summary: String = raw_text.chars().take(cap).collect();
    BrowserPreviewDomSummary {
        tab_id,
        url,
        title,
        ready_state,
        text_summary,
        truncated: reported_truncated || char_count > cap,
    }
}

/// Parses and bounds the JSON output returned by `build_read_console_errors_script`.
pub(crate) fn parse_console_errors_output(
    raw: &str,
    tab_id: String,
    fallback_url: String,
    limit: usize,
) -> BrowserPreviewConsoleErrorsSnapshot {
    let cap = limit.clamp(1, MCP_BROWSER_CONSOLE_HARD_LIMIT);
    let parsed = decode_eval_json_value(raw);
    let obj = parsed.as_ref().and_then(Value::as_object);
    let url = obj
        .and_then(|m| m.get("url"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(fallback_url);
    let reported_truncated = obj
        .and_then(|m| m.get("truncated"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let raw_entries = obj
        .and_then(|m| m.get("errors"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total_entries = raw_entries.len();
    let errors: Vec<BrowserPreviewConsoleError> = raw_entries
        .into_iter()
        .take(cap)
        .filter_map(|entry| {
            let map = entry.as_object()?;
            let message = map
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .chars()
                .take(512)
                .collect::<String>();
            if message.is_empty() {
                return None;
            }
            let level = map
                .get("level")
                .and_then(Value::as_str)
                .unwrap_or("error")
                .to_string();
            let source = map
                .get("source")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(256).collect());
            let timestamp_ms = map.get("timestamp_ms").and_then(Value::as_i64);
            Some(BrowserPreviewConsoleError {
                level,
                message,
                source,
                timestamp_ms,
            })
        })
        .collect();
    BrowserPreviewConsoleErrorsSnapshot {
        tab_id,
        url,
        errors,
        truncated: reported_truncated || total_entries > cap,
    }
}

/// Selects the explicit `tab_id` or the most recently active open tab from `BrowserPreviewState`.
fn resolve_preview_target(
    state: &Arc<Mutex<BrowserPreviewState>>,
    requested_tab_id: Option<&str>,
) -> Result<ResolvedPreviewTarget, String> {
    let guard = state.lock().expect("browser preview lock poisoned");
    let selected = match requested_tab_id {
        Some(tid) => guard.tabs.get(tid).map(|entry| (tid.to_string(), entry)),
        None => guard
            .tabs
            .iter()
            .max_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(tid, entry)| (tid.clone(), entry)),
    };
    let Some((tab_id, entry)) = selected else {
        return Err(match requested_tab_id {
            Some(tid) => format!("Browser preview tab `{tid}` is not open."),
            None => "No browser preview tab is currently open in Pamu.".to_string(),
        });
    };
    let fallback_url = entry
        .webview
        .url()
        .map(|u| u.to_string())
        .unwrap_or_else(|_| entry.last_url.clone());
    Ok(ResolvedPreviewTarget {
        tab_id,
        webview: entry.webview.clone(),
        fallback_url,
        fallback_title: entry.last_title.clone(),
    })
}

impl BrowserPreviewManager {
    /// Lists open browser preview tabs and their current URLs without requiring viewport bounds.
    pub(crate) fn list_preview_tabs(&self, tab_id: Option<&str>) -> Vec<BrowserPreviewTabInfo> {
        let guard = self.state.lock().expect("browser preview lock poisoned");
        let active_id = guard
            .tabs
            .iter()
            .max_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(tid, _)| tid.as_str());
        let mut entries: Vec<(u64, BrowserPreviewTabInfo)> = guard
            .tabs
            .iter()
            .filter(|(tid, _)| tab_id.is_none_or(|wanted| wanted == tid.as_str()))
            .map(|(tid, entry)| {
                let url = entry
                    .webview
                    .url()
                    .map(|u| u.to_string())
                    .unwrap_or_else(|_| entry.last_url.clone());
                (
                    entry.last_used_seq,
                    BrowserPreviewTabInfo {
                        tab_id: tid.clone(),
                        url,
                        title: entry.last_title.clone(),
                        is_active: active_id == Some(tid.as_str()),
                    },
                )
            })
            .collect();
        entries.sort_by_key(|a| std::cmp::Reverse(a.0));
        entries.into_iter().map(|(_, info)| info).collect()
    }

    /// Reads a bounded read-only DOM text summary from the target or active preview tab.
    pub(crate) async fn read_dom_summary(
        &self,
        tab_id: Option<&str>,
        max_chars: usize,
    ) -> Result<BrowserPreviewDomSummary, String> {
        let target = resolve_preview_target(&self.state, tab_id)?;
        let script = build_read_dom_summary_script(max_chars);
        let raw = eval_webview_with_timeout(target.webview, script).await?;
        Ok(parse_dom_summary_output(
            &raw,
            target.tab_id,
            target.fallback_url,
            target.fallback_title,
            max_chars,
        ))
    }

    /// Reads bounded console and uncaught runtime errors from the target or active preview tab.
    pub(crate) async fn read_console_errors(
        &self,
        tab_id: Option<&str>,
        limit: usize,
    ) -> Result<BrowserPreviewConsoleErrorsSnapshot, String> {
        let target = resolve_preview_target(&self.state, tab_id)?;
        let script = build_read_console_errors_script(limit);
        let raw = eval_webview_with_timeout(target.webview, script).await?;
        Ok(parse_console_errors_output(
            &raw,
            target.tab_id,
            target.fallback_url,
            limit,
        ))
    }
}

/// Desktop host implementation of `HostToolkitProvider` backed by `BrowserPreviewManager`.
pub struct DesktopHostToolkitProvider {
    browser_preview: BrowserPreviewManager,
}

impl DesktopHostToolkitProvider {
    /// Wraps `browser_preview` for injection into `McpCore`.
    pub fn new(browser_preview: BrowserPreviewManager) -> Arc<Self> {
        Arc::new(Self { browser_preview })
    }
}

impl HostToolkitProvider for DesktopHostToolkitProvider {
    /// Returns currently open browser preview tabs without requiring frontend viewport bounds.
    fn browser_preview_status<'a>(
        &'a self,
        tab_id: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<BrowserPreviewTabInfo>, String>> + Send + 'a>> {
        Box::pin(async move { Ok(self.browser_preview.list_preview_tabs(tab_id)) })
    }

    /// Reads a bounded DOM text summary via `Webview::eval_with_callback`.
    fn browser_preview_dom_summary<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        max_chars: usize,
    ) -> Pin<Box<dyn Future<Output = Result<BrowserPreviewDomSummary, String>> + Send + 'a>> {
        Box::pin(async move {
            self.browser_preview
                .read_dom_summary(tab_id, max_chars)
                .await
        })
    }

    /// Reads bounded captured console/page errors via `Webview::eval_with_callback`.
    fn browser_preview_console_errors<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        limit: usize,
    ) -> Pin<
        Box<dyn Future<Output = Result<BrowserPreviewConsoleErrorsSnapshot, String>> + Send + 'a>,
    > {
        Box::pin(async move {
            self.browser_preview
                .read_console_errors(tab_id, limit)
                .await
        })
    }
}
