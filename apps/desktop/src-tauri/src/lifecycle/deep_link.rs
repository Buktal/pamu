//! OS-level `pamu://` deep-link plugin integration, dev/release scheme isolation,
//! redacted diagnostic logging (stripping `?query` and `#fragment`), and host dispatch.

use pamu_agent_runtime::{
    ACTIVE_DEEP_LINK_SCHEME, DeepLinkRoute,
    diagnostics::{self, LOG_TARGET, stage},
    parse_deep_link_url, redact_deep_link_for_log,
};
use tauri::AppHandle;
use tauri_plugin_deep_link::DeepLinkExt;

use crate::lifecycle::startup;

/// Returns whether the desktop host should register its URL scheme with the OS at runtime
/// on Windows/Linux (`false` in debug builds so dev debugging never overwrites release `pamu://`).
pub const fn should_register_runtime_deep_link_scheme(debug_build: bool) -> bool {
    !debug_build
}

/// Registers the active release URL scheme on Windows/Linux when running a release build,
/// skipping system registration in debug builds to prevent overwriting an installed release handler.
pub fn register_runtime_deep_link_scheme(app: &AppHandle) {
    #[cfg(any(windows, target_os = "linux"))]
    {
        if !should_register_runtime_deep_link_scheme(cfg!(debug_assertions)) {
            return;
        }
        if app.deep_link().register(ACTIVE_DEEP_LINK_SCHEME).is_err() {
            diagnostics::failure(stage::STARTUP, "无法向操作系统注册 pamu:// 协议处理器");
        }
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = app;
    }
}

/// Installs the runtime `tauri-plugin-deep-link` URL listener and registers the OS scheme in release.
pub fn install_deep_link_listener(app: &AppHandle) {
    register_runtime_deep_link_scheme(app);
    let host = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            receive_deep_link_url(&host, url.as_str());
        }
    });
}

/// Validates one incoming deep-link URL against the active build scheme and pre-stat security rules,
/// emitting strictly query/fragment-redacted diagnostics before returning any accepted route.
pub fn validate_incoming_deep_link_url(raw_url: &str) -> Option<DeepLinkRoute> {
    let redacted = redact_deep_link_for_log(raw_url);
    match parse_deep_link_url(raw_url, ACTIVE_DEEP_LINK_SCHEME) {
        Ok(route) => {
            log::info!(
                target: LOG_TARGET,
                stage = stage::ACTIVATION,
                deep_link = redacted.as_str();
                "已接收安全深链请求"
            );
            Some(route)
        }
        Err(_) => {
            log::warn!(
                target: LOG_TARGET,
                stage = stage::ACTIVATION,
                deep_link = redacted.as_str();
                "已拒绝非法或不安全的深链请求"
            );
            None
        }
    }
}

/// Records a strictly redacted diagnostic warning for a blocked protocol argv-injection attempt.
pub fn log_rejected_deep_link_argv(redacted: &str) {
    let safe = redact_deep_link_for_log(redacted);
    log::warn!(
        target: LOG_TARGET,
        stage = stage::ACTIVATION,
        deep_link = safe.as_str();
        "已拦截包含额外参数或不匹配协议前缀的深链调用"
    );
}

/// Validates an incoming runtime deep link and delivers it to the monotonic host `peek`/`ack` queue.
pub fn receive_deep_link_url(app: &AppHandle, raw_url: &str) {
    if let Some(route) = validate_incoming_deep_link_url(raw_url) {
        startup::deliver_deep_link(app, route);
    }
}
