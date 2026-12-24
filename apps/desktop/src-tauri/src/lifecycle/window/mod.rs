//! Primary window construction, pre-paint theme injection, navigation guard, native macOS menu,
//! and multi-monitor window bounds restoration facade.

pub(super) mod builder;
mod macos_menu;
pub(super) mod placement;

pub(crate) use crate::host_store::settings::resolve_is_english;

pub(super) use self::builder::build_main_window;
pub(crate) use self::builder::{MAIN_WINDOW, persist_current_window_state};
pub use self::builder::{attach_window_state_listener, to_tauri_theme};
#[cfg(target_os = "macos")]
pub(super) use self::macos_menu::install_macos_menu;
pub(crate) use self::macos_menu::refresh_macos_menu_language;
pub(super) use self::placement::{
    available_monitor_work_areas, resolve_monitor_work_area_placement,
};
