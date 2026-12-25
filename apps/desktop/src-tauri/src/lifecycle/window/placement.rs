//! Multi-monitor logical and mixed-DPI physical window placement resolution and work-area discovery.

use tauri::AppHandle;

use crate::host_store::settings::WindowState;

/// Default window width in logical pixels on first launch.
pub const DEFAULT_WIDTH: u32 = 1200;
/// Default window height in logical pixels on first launch.
pub const DEFAULT_HEIGHT: u32 = 800;
/// Minimum allowed window width in logical pixels.
pub const MIN_WIDTH: u32 = 800;
/// Minimum allowed window height in logical pixels.
pub const MIN_HEIGHT: u32 = 560;

// Require a reachable titlebar strip inside an available monitor before reusing saved coordinates.
const TITLEBAR_PROBE_WIDTH: i32 = 100;
const TITLEBAR_PROBE_HEIGHT: i32 = 24;

/// Logical work area rectangle of one connected display monitor.
/// Used to verify saved window coordinates remain reachable after display changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Physical work area rectangle paired with its display DPI scale factor for mixed-DPI Windows placement.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PhysicalMonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

/// Platform-appropriate monitor work areas collected from the desktop windowing layer.
pub(in crate::lifecycle) enum MonitorWorkAreas {
    Logical(Vec<MonitorRect>),
    Physical(Vec<PhysicalMonitorRect>),
}

/// Validated window placement applied when constructing the primary desktop window.
/// A `None` position instructs the builder to center the window on the active monitor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowPlacement {
    pub width: u32,
    pub height: u32,
    pub position: Option<(i32, i32)>,
    pub maximized: bool,
}

/// Fits the full window inside a connected work area, centering when its saved display is unavailable.
pub fn resolve_window_placement(
    saved: Option<WindowState>,
    monitors: &[MonitorRect],
) -> WindowPlacement {
    let physical: Vec<PhysicalMonitorRect> = monitors
        .iter()
        .map(|m| PhysicalMonitorRect {
            x: m.x,
            y: m.y,
            width: m.width,
            height: m.height,
            scale_factor: 1.0,
        })
        .collect();
    resolve_physical_window_placement(saved, &physical)
}

/// Fits the full window inside a mixed-DPI physical work area on Windows without cross-monitor overlap,
/// returning physical virtual-screen position and logical dimensions clamped to the matched monitor.
pub fn resolve_physical_window_placement(
    saved: Option<WindowState>,
    monitors: &[PhysicalMonitorRect],
) -> WindowPlacement {
    let mut placement = match saved {
        Some(state) => WindowPlacement {
            width: state.width.max(MIN_WIDTH),
            height: state.height.max(MIN_HEIGHT),
            position: Some((state.x, state.y)),
            maximized: state.maximized,
        },
        None => WindowPlacement {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            position: None,
            maximized: false,
        },
    };
    let saved_monitor = placement.position.and_then(|(x, y)| {
        monitors
            .iter()
            .filter(|monitor| monitor.width > 0 && monitor.height > 0)
            .find(|monitor| is_physical_titlebar_reachable(x, y, monitor))
    });
    let Some(monitor) = saved_monitor.or_else(|| {
        monitors
            .iter()
            .find(|monitor| monitor.width > 0 && monitor.height > 0)
    }) else {
        placement.position = None;
        return placement;
    };
    let scale = monitor.scale_factor.max(1.0);
    let phys_width =
        ((f64::from(placement.width) * scale).round().max(1.0) as u32).min(monitor.width);
    let phys_height =
        ((f64::from(placement.height) * scale).round().max(1.0) as u32).min(monitor.height);
    placement.width = (f64::from(phys_width) / scale).round().max(1.0) as u32;
    placement.height = (f64::from(phys_height) / scale).round().max(1.0) as u32;
    let free_width = i32::try_from(monitor.width - phys_width).unwrap_or(i32::MAX);
    let free_height = i32::try_from(monitor.height - phys_height).unwrap_or(i32::MAX);
    placement.position = Some(match (saved_monitor, placement.position) {
        (Some(_), Some((x, y))) => (
            x.clamp(monitor.x, monitor.x.saturating_add(free_width)),
            y.clamp(monitor.y, monitor.y.saturating_add(free_height)),
        ),
        _ => (
            monitor.x.saturating_add(free_width / 2),
            monitor.y.saturating_add(free_height / 2),
        ),
    });
    placement
}

/// Resolves window placement against either logical (macOS/Linux) or mixed-DPI physical (Windows) work areas.
pub(in crate::lifecycle) fn resolve_monitor_work_area_placement(
    saved: Option<WindowState>,
    areas: &MonitorWorkAreas,
) -> WindowPlacement {
    match areas {
        MonitorWorkAreas::Logical(monitors) => resolve_window_placement(saved, monitors),
        MonitorWorkAreas::Physical(monitors) => resolve_physical_window_placement(saved, monitors),
    }
}

/// Collects monitor work areas in the coordinate space used by the active OS.
pub(in crate::lifecycle) fn available_monitor_work_areas(app: &AppHandle) -> MonitorWorkAreas {
    if cfg!(windows) {
        MonitorWorkAreas::Physical(available_physical_monitor_rects(app))
    } else {
        MonitorWorkAreas::Logical(available_monitor_rects(app))
    }
}

/// Converts a Tauri `Monitor` into its physical work-area rectangle plus scale factor.
fn monitor_to_physical_rect(monitor: &tauri::Monitor) -> PhysicalMonitorRect {
    let area = monitor.work_area();
    PhysicalMonitorRect {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width.max(1),
        height: area.size.height.max(1),
        scale_factor: monitor.scale_factor().max(1.0),
    }
}

/// Collects physical work areas for all monitors on Windows, placing the primary monitor first.
pub fn available_physical_monitor_rects(app: &AppHandle) -> Vec<PhysicalMonitorRect> {
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_to_physical_rect(&monitor));
    let available: Vec<PhysicalMonitorRect> = app
        .available_monitors()
        .map(|monitors| monitors.iter().map(monitor_to_physical_rect).collect())
        .unwrap_or_default();
    order_monitor_rects_by(primary, available, |a, b| {
        a.x == b.x && a.y == b.y && a.width == b.width && a.height == b.height
    })
}

/// Converts a Tauri `Monitor` into its logical work-area rectangle.
fn monitor_to_rect(monitor: &tauri::Monitor) -> MonitorRect {
    let scale = monitor.scale_factor().max(1.0);
    let area = monitor.work_area();
    MonitorRect {
        x: (area.position.x as f64 / scale).round() as i32,
        y: (area.position.y as f64 / scale).round() as i32,
        width: (area.size.width as f64 / scale).round().max(1.0) as u32,
        height: (area.size.height as f64 / scale).round().max(1.0) as u32,
    }
}

/// Orders connected work areas so the primary monitor leads fallback centering without duplicates,
/// comparing monitor identity with `same_monitor` and pushing `primary` upfront in O(1).
fn order_monitor_rects_by<T>(
    primary: Option<T>,
    available: Vec<T>,
    same_monitor: impl Fn(&T, &T) -> bool,
) -> Vec<T> {
    let Some(primary) = primary else {
        return available;
    };
    let mut ordered = Vec::with_capacity(available.len() + 1);
    ordered.push(primary);
    let mut skipped_primary = false;
    for rect in available {
        if !skipped_primary && same_monitor(&rect, &ordered[0]) {
            skipped_primary = true;
            continue;
        }
        ordered.push(rect);
    }
    ordered
}

/// Orders connected logical work areas so the primary monitor leads fallback centering without duplicates.
pub(in crate::lifecycle) fn order_monitor_rects(
    primary: Option<MonitorRect>,
    available: Vec<MonitorRect>,
) -> Vec<MonitorRect> {
    order_monitor_rects_by(primary, available, |a, b| a == b)
}

/// Collects logical work areas for all monitors currently reported by the host windowing layer,
/// placing the primary monitor first so first launch and disconnected-display fallback center on it.
pub fn available_monitor_rects(app: &AppHandle) -> Vec<MonitorRect> {
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_to_rect(&monitor));
    let available = app
        .available_monitors()
        .map(|monitors| monitors.iter().map(monitor_to_rect).collect())
        .unwrap_or_default();
    order_monitor_rects(primary, available)
}

/// Checks whether a scaled draggable strip near the top-left of the saved window sits on a physical monitor.
fn is_physical_titlebar_reachable(x: i32, y: i32, monitor: &PhysicalMonitorRect) -> bool {
    let scale = monitor.scale_factor.max(1.0);
    let probe_w = (f64::from(TITLEBAR_PROBE_WIDTH) * scale).round() as i64;
    let probe_h = (f64::from(TITLEBAR_PROBE_HEIGHT) * scale).round() as i64;
    let (x, y) = (i64::from(x), i64::from(y));
    let (mon_x, mon_y) = (i64::from(monitor.x), i64::from(monitor.y));
    x < mon_x + i64::from(monitor.width)
        && x + probe_w > mon_x
        && y < mon_y + i64::from(monitor.height)
        && y + probe_h > mon_y
}
