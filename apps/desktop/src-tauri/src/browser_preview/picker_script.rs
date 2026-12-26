//! Self-contained cross-origin DOM element picker scripts, poll-output decoder, and Rust
//! boundary sanitizer enforcing bounds on untrusted page-supplied `PickedWebElement` payloads.

use std::collections::BTreeMap;

use pamu_agent_runtime::host_contracts::{
    MAX_WEB_ELEMENT_HTML_CHARS, MAX_WEB_ELEMENT_TEXT_CHARS, PickedWebElement,
};
use serde::Deserialize;

use super::url_policy::validate_browser_preview_url;

const MAX_PAGE_TITLE_CHARS: usize = 200;
const MAX_SELECTOR_CHARS: usize = 300;
const MAX_ELEMENT_ID_CHARS: usize = 120;
const MAX_CLASSES: usize = 16;
const MAX_CLASS_CHARS: usize = 80;
const MAX_ROLE_CHARS: usize = 80;
const MAX_ARIA_LABEL_CHARS: usize = 200;
const MAX_ATTRS: usize = 8;
const MAX_ATTR_VALUE_CHARS: usize = 200;
const MAX_COLOR_CHARS: usize = 80;
const MAX_FONT_SIZE_CHARS: usize = 40;
const MAX_FONT_FAMILY_CHARS: usize = 120;

/// Parsed status returned by `POLL_ELEMENT_PICKER_SCRIPT`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum PickerPollStatus {
    Active,
    Picked { element: Box<PickedWebElement> },
    Cancelled,
}

/// Installs the hover-highlight overlay, compact style HUD, and capture-phase click/Escape picker.
pub(crate) const INSTALL_ELEMENT_PICKER_SCRIPT: &str = r##"(() => {
  const prev = window.__pamuPickerState;
  if (prev && typeof prev.cleanup === "function") {
    prev.cleanup();
  }
  const MAX_TEXT = 2000;
  const MAX_HTML = 4000;
  const MAX_ATTR_VAL = 200;
  const MAX_ATTRS = 8;
  const MAX_CLASSES = 16;
  const ATTR_KEYS = ["id", "name", "type", "href", "src", "placeholder", "data-testid", "title"];
  const overlay = document.createElement("div");
  overlay.setAttribute("data-pamu-picker-overlay", "true");
  overlay.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,0.10);border-radius:4px;display:none;box-sizing:border-box;";
  const hud = document.createElement("div");
  hud.style.cssText = "position:fixed;pointer-events:none;max-width:340px;padding:6px 8px;border-radius:6px;background:rgba(24,24,27,0.94);color:#f4f4f5;font:12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;box-shadow:0 4px 16px rgba(0,0,0,0.35);display:none;white-space:pre-line;word-break:break-all;";
  overlay.appendChild(box);
  overlay.appendChild(hud);
  const styleTag = document.createElement("style");
  styleTag.setAttribute("data-pamu-picker-style", "true");
  styleTag.textContent = "*,*::before,*::after{cursor:crosshair!important;}";
  (document.documentElement || document.body).appendChild(styleTag);
  (document.body || document.documentElement).appendChild(overlay);

  const clampStr = (value, max) => {
    const s = String(value == null ? "" : value).trim();
    return s.length > max ? s.slice(0, max - 1) + "\u2026" : s;
  };
  const escapeCss = (ident) => {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(ident);
    return String(ident).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  };
  const buildSelector = (el) => {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(tag + "#" + escapeCss(cur.id));
        break;
      }
      const cls = Array.from(cur.classList || []).slice(0, 2).map((c) => "." + escapeCss(c)).join("");
      let seg = tag + cls;
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter((s) => s.tagName === cur.tagName);
        if (siblings.length > 1) {
          seg += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(" > ");
  };
  const isPasswordField = (el) => el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password";
  const redactedOuterHtml = (el) => {
    if (isPasswordField(el)) return "<input type=\"password\" value=\"[REDACTED]\">";
    if (typeof el.cloneNode !== "function") return el.outerHTML || "";
    const clone = el.cloneNode(true);
    if (clone && typeof clone.querySelectorAll === "function") {
      clone.querySelectorAll("input[type='password' i]").forEach((pw) => {
        pw.setAttribute("value", "[REDACTED]");
      });
    }
    return clone && clone.outerHTML ? clone.outerHTML : (el.outerHTML || "");
  };
  const updateHud = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) {
      box.style.display = "none";
      hud.style.display = "none";
      return;
    }
    box.style.display = "block";
    box.style.left = r.left + "px";
    box.style.top = r.top + "px";
    box.style.width = r.width + "px";
    box.style.height = r.height + "px";
    const cs = window.getComputedStyle(el);
    const idPart = el.id ? "#" + el.id : "";
    const clsList = Array.from(el.classList || []).slice(0, 2).map((c) => "." + c).join("");
    const head = "<" + el.tagName.toLowerCase() + idPart + clsList + ">  " + Math.round(r.width) + "x" + Math.round(r.height);
    hud.textContent = head + "\nColor: " + cs.color + "\nBg: " + cs.backgroundColor + "\nFont: " + cs.fontSize + " " + clampStr(cs.fontFamily, 36);
    hud.style.display = "block";
    const top = r.top > 76 ? r.top - 72 : Math.min(window.innerHeight - 76, r.bottom + 8);
    const left = Math.max(8, Math.min(window.innerWidth - 348, r.left));
    hud.style.top = Math.max(8, top) + "px";
    hud.style.left = left + "px";
  };
  const captureElement = (el) => {
    const r = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const masked = isPasswordField(el);
    const attrs = {};
    for (const key of ATTR_KEYS) {
      if (Object.keys(attrs).length >= MAX_ATTRS) break;
      const raw = el.getAttribute(key);
      if (raw != null && raw !== "") {
        attrs[key] = clampStr(raw, MAX_ATTR_VAL);
      }
    }
    const textSource = masked ? "[REDACTED]" : (el.innerText || el.textContent || "");
    return {
      pageUrl: String(window.location.href || ""),
      pageTitle: clampStr(document.title || "", 200),
      selector: clampStr(buildSelector(el), 300),
      tagName: el.tagName.toLowerCase(),
      elementId: el.id ? clampStr(el.id, 120) : null,
      classes: Array.from(el.classList || []).slice(0, MAX_CLASSES).map((c) => clampStr(c, 80)),
      role: el.getAttribute("role") ? clampStr(el.getAttribute("role"), 80) : null,
      ariaLabel: el.getAttribute("aria-label") ? clampStr(el.getAttribute("aria-label"), 200) : null,
      textPreview: clampStr(textSource.replace(/\s+/g, " "), MAX_TEXT),
      outerHtmlPreview: clampStr(redactedOuterHtml(el), MAX_HTML),
      attributes: attrs,
      rect: { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 },
      computedStyle: {
        color: clampStr(cs.color, 80),
        backgroundColor: clampStr(cs.backgroundColor, 80),
        fontSize: clampStr(cs.fontSize, 40),
        fontFamily: clampStr(cs.fontFamily, 120),
      },
    };
  };
  let active = true;
  const swallow = (e) => {
    if (!active) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const onMove = (e) => {
    if (!active) return;
    const target = document.elementFromPoint(e.clientX, e.clientY);
    if (!target || overlay.contains(target)) return;
    updateHud(target);
  };
  const onClick = (e) => {
    if (!active) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const target = document.elementFromPoint(e.clientX, e.clientY);
    if (!target || overlay.contains(target)) return;
    const element = captureElement(target);
    cleanup();
    window.__pamuPickerState = { status: "picked", element };
  };
  const onKeyDown = (e) => {
    if (!active) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      cleanup();
      window.__pamuPickerState = { status: "cancelled" };
    }
  };
  const cleanup = () => {
    active = false;
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("mousedown", swallow, true);
    document.removeEventListener("pointerdown", swallow, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    overlay.remove();
    styleTag.remove();
  };
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("mousedown", swallow, true);
  document.addEventListener("pointerdown", swallow, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.__pamuPickerState = { status: "active", cleanup };
})();"##;

/// Tears down any active picker overlay and resets `window.__pamuPickerState`.
pub(crate) const CANCEL_ELEMENT_PICKER_SCRIPT: &str = r#"(() => {
  const state = window.__pamuPickerState;
  if (state && typeof state.cleanup === "function") {
    state.cleanup();
  }
  delete window.__pamuPickerState;
})();"#;

/// Polls `window.__pamuPickerState`, always returning a JSON string (never `undefined`).
pub(crate) const POLL_ELEMENT_PICKER_SCRIPT: &str = r#"(() => {
  try {
    const state = window.__pamuPickerState;
    if (!state) return JSON.stringify({ status: "cancelled" });
    if (state.status === "picked") {
      delete window.__pamuPickerState;
      return JSON.stringify({ status: "picked", element: state.element });
    }
    if (state.status === "cancelled") {
      delete window.__pamuPickerState;
      return JSON.stringify({ status: "cancelled" });
    }
    return JSON.stringify({ status: "active" });
  } catch {
    return JSON.stringify({ status: "cancelled" });
  }
})()"#;

/// Truncates a string to at most `max_chars` Unicode scalar values.
fn clamp_chars(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Sanitizes untrusted page-supplied picker payloads against Rust URL and size invariants.
pub(crate) fn sanitize_picked_element(mut el: PickedWebElement) -> Option<PickedWebElement> {
    let validated_url = validate_browser_preview_url(&el.page_url).ok()?;
    el.page_url = validated_url.to_string();
    el.page_title = clamp_chars(&el.page_title, MAX_PAGE_TITLE_CHARS);
    el.selector = clamp_chars(&el.selector, MAX_SELECTOR_CHARS);
    el.tag_name = clamp_chars(&el.tag_name, 64).to_ascii_lowercase();
    if el.selector.is_empty() || el.tag_name.is_empty() {
        return None;
    }
    el.element_id = el
        .element_id
        .map(|id| clamp_chars(&id, MAX_ELEMENT_ID_CHARS));
    el.classes = el
        .classes
        .into_iter()
        .take(MAX_CLASSES)
        .map(|cls| clamp_chars(&cls, MAX_CLASS_CHARS))
        .collect();
    el.role = el.role.map(|r| clamp_chars(&r, MAX_ROLE_CHARS));
    el.aria_label = el.aria_label.map(|l| clamp_chars(&l, MAX_ARIA_LABEL_CHARS));
    el.text_preview = clamp_chars(&el.text_preview, MAX_WEB_ELEMENT_TEXT_CHARS);
    el.outer_html_preview = clamp_chars(&el.outer_html_preview, MAX_WEB_ELEMENT_HTML_CHARS);
    let attrs: BTreeMap<String, String> = el
        .attributes
        .into_iter()
        .take(MAX_ATTRS)
        .map(|(k, v)| (clamp_chars(&k, 64), clamp_chars(&v, MAX_ATTR_VALUE_CHARS)))
        .collect();
    el.attributes = attrs;
    el.rect.x = if el.rect.x.is_finite() {
        el.rect.x
    } else {
        0.0
    };
    el.rect.y = if el.rect.y.is_finite() {
        el.rect.y
    } else {
        0.0
    };
    el.rect.width = if el.rect.width.is_finite() {
        el.rect.width.max(0.0)
    } else {
        0.0
    };
    el.rect.height = if el.rect.height.is_finite() {
        el.rect.height.max(0.0)
    } else {
        0.0
    };
    el.computed_style.color = clamp_chars(&el.computed_style.color, MAX_COLOR_CHARS);
    el.computed_style.background_color =
        clamp_chars(&el.computed_style.background_color, MAX_COLOR_CHARS);
    el.computed_style.font_size = clamp_chars(&el.computed_style.font_size, MAX_FONT_SIZE_CHARS);
    el.computed_style.font_family =
        clamp_chars(&el.computed_style.font_family, MAX_FONT_FAMILY_CHARS);
    Some(el)
}

/// Decodes and sanitizes `eval_with_callback` payloads across string and object encodings.
pub(crate) fn parse_picker_poll_output(raw: &str) -> Option<PickerPollStatus> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let outer: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let decoded: PickerPollStatus = match outer {
        serde_json::Value::String(inner) => serde_json::from_str(&inner).ok()?,
        serde_json::Value::Object(_) => serde_json::from_value(outer).ok()?,
        _ => return None,
    };
    match decoded {
        PickerPollStatus::Picked { element } => Some(PickerPollStatus::Picked {
            element: Box::new(sanitize_picked_element(*element)?),
        }),
        other => Some(other),
    }
}
