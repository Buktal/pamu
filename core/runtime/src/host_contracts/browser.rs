//! Host-independent contracts for the right-pane native child WebView browser preview and
//! cross-origin DOM element picker events pushed from the desktop host to the main window.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Tauri event channel pushing browser preview navigation, title, and element-picker events.
pub const BROWSER_PREVIEW_EVENT: &str = "pamu://browser-preview-event";

/// Maximum number of concurrent right-pane browser preview child WebViews (LRU eviction).
pub const MAX_OPEN_BROWSER_TABS: usize = 4;

/// Maximum UTF-16/char length retained for a picked web element's readable text preview.
pub const MAX_WEB_ELEMENT_TEXT_CHARS: usize = 2_000;

/// Maximum UTF-16/char length retained for a picked web element's outer HTML snippet.
pub const MAX_WEB_ELEMENT_HTML_CHARS: usize = 4_000;

/// Maximum accepted length of a browser preview URL in bytes/chars.
pub const MAX_BROWSER_URL_CHARS: usize = 4_096;

/// Maximum single static asset size served by the loopback local-HTML preview server (32 MiB).
pub const MAX_BROWSER_LOCAL_ASSET_BYTES: u64 = 33_554_432;

/// Logical viewport rectangle (relative to the main window client area) positioning a child WebView.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserViewportBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
}

/// Bounding client rectangle reported for a picked DOM element in CSS pixels.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PickedWebElementRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Subset of computed CSS style properties captured for a picked DOM element.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PickedWebElementStyle {
    pub color: String,
    pub background_color: String,
    pub font_size: String,
    pub font_family: String,
}

/// Bounded DOM inspection payload captured by the cross-origin element picker and quoted into chat.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PickedWebElement {
    pub page_url: String,
    pub page_title: String,
    pub selector: String,
    pub tag_name: String,
    pub element_id: Option<String>,
    pub classes: Vec<String>,
    pub role: Option<String>,
    pub aria_label: Option<String>,
    pub text_preview: String,
    pub outer_html_preview: String,
    pub attributes: BTreeMap<String, String>,
    pub rect: PickedWebElementRect,
    pub computed_style: PickedWebElementStyle,
}

/// Action identifier for an item in the right-pane browser toolbar's native "more actions" menu.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum BrowserMoreMenuAction {
    ViewSource,
    OpenExternal,
    RevealFile,
}

impl BrowserMoreMenuAction {
    /// Returns the stable wire identifier used inside native popup menu item IDs.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ViewSource => "view_source",
            Self::OpenExternal => "open_external",
            Self::RevealFile => "reveal_file",
        }
    }

    /// Parses a wire identifier back into a `BrowserMoreMenuAction`.
    pub fn from_str_id(value: &str) -> Option<Self> {
        match value {
            "view_source" => Some(Self::ViewSource),
            "open_external" => Some(Self::OpenExternal),
            "reveal_file" => Some(Self::RevealFile),
            _ => None,
        }
    }
}

/// One localized menu item passed from the frontend to the native browser toolbar popup menu.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserMoreMenuItem {
    pub action: BrowserMoreMenuAction,
    pub label: String,
    pub enabled: bool,
    pub separator_before: bool,
}

/// Backend push event emitted on `pamu://browser-preview-event` for one browser preview tab.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BrowserPreviewEventPayload {
    #[serde(rename_all = "camelCase")]
    Navigated {
        tab_id: String,
        url: String,
        is_loading: bool,
    },
    #[serde(rename_all = "camelCase")]
    TitleChanged { tab_id: String, title: String },
    #[serde(rename_all = "camelCase")]
    ElementPicked {
        tab_id: String,
        element: Box<PickedWebElement>,
    },
    #[serde(rename_all = "camelCase")]
    PickerCancelled { tab_id: String },
    #[serde(rename_all = "camelCase")]
    MoreMenuAction {
        tab_id: String,
        action: BrowserMoreMenuAction,
    },
    #[serde(rename_all = "camelCase")]
    NewWindowRequested { tab_id: String, url: String },
    #[serde(rename_all = "camelCase")]
    Evicted { tab_id: String },
}
