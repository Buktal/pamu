//! Physical-pixel bounds math, transition planning, and drain-work state for native child WebViews.

use pamu_agent_runtime::host_contracts::BrowserViewportBounds;
use tauri::{PhysicalPosition, PhysicalSize, Rect, Webview};

const MIN_VISIBLE_DIMENSION: f64 = 2.0;

/// Physical pixel rectangle snapped by rounded outer edges to prevent 1px HiDPI drift.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct PhysicalBoundsRect {
    pub(super) x: i32,
    pub(super) y: i32,
    pub(super) width: u32,
    pub(super) height: u32,
}

/// Last bounds and visibility state successfully sent to the native child WebView.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(super) struct AppliedWebviewState {
    pub(super) rect: Option<PhysicalBoundsRect>,
    pub(super) visible: bool,
}

/// Minimal native WebView operations needed to transition from `applied` to `desired`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct WebviewBoundsOps {
    pub(super) set_bounds: Option<PhysicalBoundsRect>,
    pub(super) show: bool,
    pub(super) hide: bool,
    pub(super) next_state: AppliedWebviewState,
}

/// Snapshot passed to the single-flight off-lock bounds drain loop.
pub(super) struct BoundsDrainWork {
    pub(super) webview: Webview,
    pub(super) applied_ver: u64,
    pub(super) bounds: BrowserViewportBounds,
    pub(super) scale: f64,
    pub(super) window_hidden: bool,
    pub(super) force_reapply: bool,
    pub(super) applied_state: AppliedWebviewState,
}

/// Computes effective physical bounds, returning `None` whenever the host window is minimized or hidden.
pub(super) fn effective_physical_bounds(
    bounds: &BrowserViewportBounds,
    scale_factor: f64,
    window_hidden: bool,
) -> Option<PhysicalBoundsRect> {
    if window_hidden {
        return None;
    }
    compute_physical_bounds(bounds, scale_factor)
}

/// Converts logical bounds to edge-snapped physical pixels, returning `None` when hidden or degenerate.
pub(super) fn compute_physical_bounds(
    bounds: &BrowserViewportBounds,
    scale_factor: f64,
) -> Option<PhysicalBoundsRect> {
    if !bounds.visible
        || !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
        || bounds.width < MIN_VISIBLE_DIMENSION
        || bounds.height < MIN_VISIBLE_DIMENSION
    {
        return None;
    }
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let left = (bounds.x * scale).round() as i32;
    let top = (bounds.y * scale).round() as i32;
    let right = ((bounds.x + bounds.width) * scale).round() as i32;
    let bottom = ((bounds.y + bounds.height) * scale).round() as i32;
    Some(PhysicalBoundsRect {
        x: left,
        y: top,
        width: right.saturating_sub(left).max(1) as u32,
        height: bottom.saturating_sub(top).max(1) as u32,
    })
}

/// Computes minimal native ops, gating `force_reapply` on visible targets so a rapid
/// hide-restore-hide sequence never skips `webview.hide()` without mutating recorded native state.
pub(super) fn plan_effective_bounds_ops(
    bounds: &BrowserViewportBounds,
    scale: f64,
    window_hidden: bool,
    applied_state: AppliedWebviewState,
    force_reapply: bool,
) -> WebviewBoundsOps {
    let desired = effective_physical_bounds(bounds, scale, window_hidden);
    let effective_applied = if force_reapply && desired.is_some() {
        AppliedWebviewState::default()
    } else {
        applied_state
    };
    plan_webview_bounds_ops(effective_applied, desired)
}

/// Computes the minimal hide, set_bounds, and show operations required without redundant native calls.
pub(super) fn plan_webview_bounds_ops(
    applied: AppliedWebviewState,
    desired: Option<PhysicalBoundsRect>,
) -> WebviewBoundsOps {
    match desired {
        None => WebviewBoundsOps {
            set_bounds: None,
            show: false,
            hide: applied.visible,
            next_state: AppliedWebviewState {
                rect: None,
                visible: false,
            },
        },
        Some(rect) => WebviewBoundsOps {
            // Re-apply bounds whenever transitioning from hidden to visible so native WebView controllers re-composite.
            set_bounds: (!applied.visible || applied.rect != Some(rect)).then_some(rect),
            show: !applied.visible,
            hide: false,
            next_state: AppliedWebviewState {
                rect: Some(rect),
                visible: true,
            },
        },
    }
}

/// Applies minimal native WebView bounds/visibility transitions, advancing `prev` only for succeeded calls.
pub(super) fn apply_bounds_ops(
    webview: &Webview,
    prev: AppliedWebviewState,
    ops: WebviewBoundsOps,
) -> AppliedWebviewState {
    if ops.hide {
        return if webview.hide().is_ok() {
            AppliedWebviewState {
                rect: None,
                visible: false,
            }
        } else {
            prev
        };
    }
    let mut next = prev;
    if let Some(rect) = ops.set_bounds {
        let native_rect = Rect {
            position: PhysicalPosition::new(rect.x, rect.y).into(),
            size: PhysicalSize::new(rect.width, rect.height).into(),
        };
        if webview.set_bounds(native_rect).is_ok() {
            next.rect = Some(rect);
        }
    }
    if ops.show && webview.show().is_ok() {
        next.visible = true;
    }
    next
}
