//! Pure projection of trailing `pamu-quote` fenced JSON blocks on `TurnInput.prompt` into
//! structured `<attached_context>` blocks for agent providers.
//! Persisted SQLite `Turn.prompt` remains unchanged so UI bubbles, trace views, and automatic
//! thread title derivation continue to inspect the original quote payload.

use serde::Deserialize;

const QUOTE_FENCE_OPEN: &str = "```pamu-quote";
const QUOTE_FENCE_CLOSE: &str = "```";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuoteRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebElementStyle {
    color: String,
    background_color: String,
    font_size: String,
    font_family: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebElementMeta {
    page_url: String,
    page_title: String,
    selector: String,
    tag_name: String,
    element_id: Option<String>,
    #[serde(default)]
    classes: Vec<String>,
    role: Option<String>,
    aria_label: Option<String>,
    #[serde(default)]
    outer_html_preview: String,
    rect: QuoteRect,
    computed_style: WebElementStyle,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PptxElementMeta {
    slide_number: u64,
    slide_part: String,
    node_id: String,
    node_name: String,
    node_type: String,
    row_index: Option<u64>,
    cell_index: Option<u64>,
    bounds: QuoteRect,
    comment: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectionQuotePayload {
    text: String,
    source_kind: String,
    path: Option<String>,
    pptx_element: Option<PptxElementMeta>,
    web_element: Option<WebElementMeta>,
}

/// Classified quote source kind determining provider XML projection format.
enum QuoteSourceKind {
    Web,
    Pptx,
    Other,
}

impl QuoteSourceKind {
    /// Classifies a serialized quote `sourceKind` string.
    fn from_raw(raw: &str) -> Self {
        match raw.trim() {
            "web" => Self::Web,
            "pptx" => Self::Pptx,
            _ => Self::Other,
        }
    }
}

/// Formats rounded element geometry bounds as `WxH at (X, Y)`.
fn format_bounds(rect: &QuoteRect) -> String {
    format!(
        "Bounds: {}x{} at ({}, {})",
        rect.width.round() as i64,
        rect.height.round() as i64,
        rect.x.round() as i64,
        rect.y.round() as i64
    )
}

/// Neutralizes closing reserved XML tags inside untrusted quote bodies to prevent delimiter breakout.
fn escape_reserved_closing_tags(text: &str) -> String {
    const RESERVED_TAGS: [&str; 4] = [
        "quoted_context",
        "attached_context",
        "web_element",
        "pptx_element",
    ];
    if !text.contains("</") {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(idx) = rest.find("</") {
        out.push_str(&rest[..idx]);
        let after_open = &rest[idx + 2..];
        let matched = RESERVED_TAGS.iter().any(|tag| {
            let Some(tail) = after_open.get(tag.len()..) else {
                return false;
            };
            after_open[..tag.len()].eq_ignore_ascii_case(tag)
                && (tail.is_empty()
                    || tail.starts_with(['>', '/'])
                    || tail.starts_with(char::is_whitespace))
        });
        if matched {
            out.push_str("&lt;/");
        } else {
            out.push_str("</");
        }
        rest = after_open;
    }
    out.push_str(rest);
    out
}

/// Escapes XML attribute metacharacters in quoted context headers.
fn escape_xml_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Splits a prompt into its visible text prefix and parsed trailing `pamu-quote` JSON items.
fn split_trailing_quote_block(raw_prompt: &str) -> Option<(&str, Vec<SelectionQuotePayload>)> {
    let fence_idx = raw_prompt.rfind(QUOTE_FENCE_OPEN)?;
    let prefix_before_fence = &raw_prompt[..fence_idx];
    if !prefix_before_fence.is_empty() && !prefix_before_fence.ends_with('\n') {
        return None;
    }
    let after_open = &raw_prompt[fence_idx + QUOTE_FENCE_OPEN.len()..];
    let body_with_close = after_open
        .strip_prefix("\r\n")
        .or_else(|| after_open.strip_prefix('\n'))?;
    let trimmed_end = body_with_close.trim_end();
    let without_close = trimmed_end.strip_suffix(QUOTE_FENCE_CLOSE)?;
    let json_body = without_close
        .strip_suffix("\r\n")
        .or_else(|| without_close.strip_suffix('\n'))?;
    let items: Vec<SelectionQuotePayload> = serde_json::from_str(json_body.trim()).ok()?;
    if items.is_empty() {
        return None;
    }
    Some((prefix_before_fence.trim_end(), items))
}

/// Formats a picked web DOM element quote as a structured `<web_element>` context block.
fn format_web_element(text: &str, web: &WebElementMeta) -> String {
    let mut tag = format!("<{}>", web.tag_name.trim());
    if let Some(id) = web
        .element_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        tag.push('#');
        tag.push_str(id);
    }
    for cls in web
        .classes
        .iter()
        .map(|c| c.trim())
        .filter(|c| !c.is_empty())
    {
        tag.push('.');
        tag.push_str(cls);
    }
    let page = if web.page_title.trim().is_empty() {
        web.page_url.trim().to_string()
    } else {
        format!("{} ({})", web.page_title.trim(), web.page_url.trim())
    };
    let mut lines = vec![
        format!("Tag: {tag}"),
        format!("Selector: {}", web.selector.trim()),
        format!("Page: {page}"),
    ];
    if let Some(role) = web.role.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("Role: {role}"));
    }
    if let Some(label) = web
        .aria_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("Aria-Label: {label}"));
    }
    lines.push(format_bounds(&web.rect));
    lines.push(format!(
        "Computed-Style: font={} {}; color={}; background={}",
        web.computed_style.font_size.trim(),
        web.computed_style.font_family.trim(),
        web.computed_style.color.trim(),
        web.computed_style.background_color.trim()
    ));
    let trimmed_text = text.trim();
    if !trimmed_text.is_empty() && trimmed_text != web.selector.trim() {
        lines.push(format!("Visible-Text: {trimmed_text}"));
    }
    let html = web.outer_html_preview.trim();
    if !html.is_empty() {
        lines.push(format!("HTML: {html}"));
    }
    let body = escape_reserved_closing_tags(&lines.join("\n"));
    format!("<web_element>\n{body}\n</web_element>")
}

/// Formats a picked PPTX slide or shape quote as a structured `<pptx_element>` context block.
fn format_pptx_element(path: Option<&str>, text: &str, pptx: &PptxElementMeta) -> String {
    let mut lines = Vec::new();
    if let Some(p) = path.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("File: {p}"));
    }
    lines.push(format!(
        "Slide: {} ({})",
        pptx.slide_number,
        pptx.slide_part.trim()
    ));
    let mut node = format!("{} #{}", pptx.node_type.trim(), pptx.node_id.trim());
    let name = pptx.node_name.trim();
    if !name.is_empty() {
        node.push_str(&format!(" \"{name}\""));
    }
    if let (Some(row), Some(col)) = (pptx.row_index, pptx.cell_index) {
        node.push_str(&format!(" [row {}, col {}]", row + 1, col + 1));
    }
    lines.push(format!("Node: {node}"));
    lines.push(format_bounds(&pptx.bounds));
    if let Some(comment) = pptx
        .comment
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("Note: {comment}"));
    }
    let trimmed_text = text.trim();
    if !trimmed_text.is_empty() {
        lines.push(format!("Excerpt: {trimmed_text}"));
    }
    let body = escape_reserved_closing_tags(&lines.join("\n"));
    format!("<pptx_element>\n{body}\n</pptx_element>")
}

/// Formats one validated quote payload into a provider-facing XML-delimited context block.
fn format_quote_item(item: &SelectionQuotePayload) -> String {
    match QuoteSourceKind::from_raw(&item.source_kind) {
        QuoteSourceKind::Web => {
            if let Some(web) = item.web_element.as_ref() {
                return format_web_element(&item.text, web);
            }
        }
        QuoteSourceKind::Pptx => {
            if let Some(pptx) = item.pptx_element.as_ref() {
                return format_pptx_element(item.path.as_deref(), &item.text, pptx);
            }
        }
        QuoteSourceKind::Other => {}
    }
    let source = escape_xml_attr(item.source_kind.trim());
    let path_attr = item
        .path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| format!(" path=\"{}\"", escape_xml_attr(p)))
        .unwrap_or_default();
    let safe_text = escape_reserved_closing_tags(&item.text);
    format!("<quoted_context source=\"{source}\"{path_attr}>\n{safe_text}\n</quoted_context>")
}

/// Projects any trailing `pamu-quote` JSON fence into structured `<attached_context>` blocks for providers.
pub(in crate::runtime) fn project_prompt_quotes_for_provider(raw_prompt: &str) -> String {
    let Some((visible_prompt, items)) = split_trailing_quote_block(raw_prompt) else {
        return raw_prompt.to_string();
    };
    let rendered = items
        .iter()
        .map(format_quote_item)
        .collect::<Vec<_>>()
        .join("\n\n");
    let attached_block = format!("<attached_context>\n{rendered}\n</attached_context>");
    if visible_prompt.trim().is_empty() {
        attached_block
    } else {
        format!("{visible_prompt}\n\n{attached_block}")
    }
}
