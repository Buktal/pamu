//! Desktop host commands and pure formatters for OS unread badges (macOS Dock count,
//! Linux best-effort `LauncherEntry` count, Windows 16x16 anti-aliased taskbar dot overlay)
//! and dynamic main window title synchronization.

#[cfg(target_os = "windows")]
use std::sync::OnceLock;

use pamu_agent_runtime::{CommandFailureCode, diagnostics::stage};

use crate::commands::{HostCommandError, HostResult, MainWindow};

/// Canonical fallback title for the primary desktop window when no thread/workspace context is active.
pub const APP_WINDOW_TITLE: &str = "Pamu";

/// Maximum Unicode scalar values retained from a dynamic thread or workspace title segment.
pub const MAX_WINDOW_TITLE_CONTEXT_CHARS: usize = 120;

/// Pixel edge length for the Windows taskbar overlay badge icon (`16x16` RGBA).
pub const UNREAD_OVERLAY_ICON_SIZE: u32 = 16;

// Matches `--destructive` (#e03131) in `apps/desktop/ui/App.css`.
const UNREAD_DOT_RGB: [u8; 3] = [0xE0, 0x31, 0x31];
const UNREAD_DOT_RADIUS: f32 = 6.0;

/// Sanitizes and bounds an optional context label into `<Context> — Pamu`, falling back to `Pamu`.
pub fn format_main_window_title(context_title: Option<&str>) -> String {
    let Some(raw) = context_title else {
        return APP_WINDOW_TITLE.to_string();
    };
    let mut sanitized = String::with_capacity(raw.len().min(MAX_WINDOW_TITLE_CONTEXT_CHARS * 4));
    let mut prev_space = true;
    for ch in raw.chars() {
        let is_space = ch.is_whitespace() || ch.is_control();
        if is_space {
            if !prev_space {
                sanitized.push(' ');
                prev_space = true;
            }
        } else {
            sanitized.push(ch);
            prev_space = false;
        }
    }
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        return APP_WINDOW_TITLE.to_string();
    }
    let mut chars = trimmed.chars();
    let head: String = chars
        .by_ref()
        .take(MAX_WINDOW_TITLE_CONTEXT_CHARS)
        .collect();
    if chars.next().is_some() {
        format!("{}… — {APP_WINDOW_TITLE}", head.trim_end())
    } else {
        format!("{head} — {APP_WINDOW_TITLE}")
    }
}

/// Renders a 16x16 straight-RGBA pixel buffer containing a centered anti-aliased solid status red dot.
pub fn render_unread_dot_rgba() -> Vec<u8> {
    let size = UNREAD_OVERLAY_ICON_SIZE as usize;
    let center = (UNREAD_OVERLAY_ICON_SIZE as f32) * 0.5;
    let mut rgba = vec![0u8; size * size * 4];
    for y in 0..size {
        for x in 0..size {
            let dx = (x as f32 + 0.5) - center;
            let dy = (y as f32 + 0.5) - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let coverage = (UNREAD_DOT_RADIUS + 0.5 - dist).clamp(0.0, 1.0);
            let alpha = (coverage * 255.0).round() as u8;
            if alpha == 0 {
                continue;
            }
            let offset = (y * size + x) * 4;
            rgba[offset] = UNREAD_DOT_RGB[0];
            rgba[offset + 1] = UNREAD_DOT_RGB[1];
            rgba[offset + 2] = UNREAD_DOT_RGB[2];
            rgba[offset + 3] = alpha;
        }
    }
    rgba
}

/// Lazily caches the immutable 16x16 Windows unread-dot RGBA buffer across badge updates.
#[cfg(target_os = "windows")]
fn unread_overlay_rgba() -> &'static [u8] {
    static OVERLAY_RGBA: OnceLock<Vec<u8>> = OnceLock::new();
    OVERLAY_RGBA.get_or_init(render_unread_dot_rgba).as_slice()
}

/// Synchronizes the OS unread/attention badge for the primary window without widening WebView permissions.
/// Uses Dock count on macOS, best-effort `LauncherEntry` count on Linux, and a 16px red dot overlay on Windows.
#[tauri::command]
pub fn shell_set_unread_badge(main: MainWindow, count: u32) -> HostResult<()> {
    let window = main.window();
    #[cfg(target_os = "windows")]
    {
        if count == 0 {
            let _ = window.set_overlay_icon(None);
        } else {
            let icon = tauri::image::Image::new(
                unread_overlay_rgba(),
                UNREAD_OVERLAY_ICON_SIZE,
                UNREAD_OVERLAY_ICON_SIZE,
            );
            let _ = window.set_overlay_icon(Some(icon));
        }
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let badge = (count > 0).then(|| i64::from(count));
        // Best-effort on Linux DEs that do not implement Unity `LauncherEntry`; ignore unsupported errors.
        let _ = window.set_badge_count(badge);
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    let _ = (window, count);
    Ok(())
}

/// Updates the native main window title to `<title> — Pamu` or falls back cleanly to `Pamu`.
#[tauri::command]
pub fn shell_set_window_title(main: MainWindow, title: Option<String>) -> HostResult<()> {
    let formatted = format_main_window_title(title.as_deref());
    main.window().set_title(&formatted).map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::WINDOW,
            "无法更新主窗口标题",
        )
    })
}
