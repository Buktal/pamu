//! Shared attachment delivery helpers for Rust protocol adapters (Codex, Pi, OpenCode, and ACP).
//! Formats appended local file path notes without breaking leading native `/command` prefixes,
//! and reads/base64-encodes natively inlineable raster images within provider byte caps.

use std::{collections::HashSet, path::Path};

use pamu_provider_api::{
    TurnAttachmentMeta,
    util::{encode_base64, is_native_inline_image},
};

/// One raster image attachment read from disk and base64-encoded within provider byte caps.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedInlineImage {
    pub file_name: String,
    pub mime_type: String,
    pub base64: String,
}

impl PreparedInlineImage {
    /// Formats this image as an RFC 2397 `data:<mime>;base64,<data>` URI.
    pub fn data_uri(&self) -> String {
        format!("data:{};base64,{}", self.mime_type, self.base64)
    }
}

/// Prompt text with appended local file path notes paired with all inlined raster images.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedPromptAttachments {
    pub prompt_text: String,
    pub inline_images: Vec<PreparedInlineImage>,
}

/// Reads natively inlineable raster images within `max_single_bytes` and `max_total_bytes` when
/// `allow_inline` is true, and appends claimed local file path notes after `prompt`.
pub fn prepare_prompt_attachments(
    prompt: &str,
    attachments: &[TurnAttachmentMeta],
    allow_inline: bool,
    max_single_bytes: u64,
    max_total_bytes: u64,
) -> PreparedPromptAttachments {
    let mut remaining_inline = max_total_bytes;
    let mut inlined_ids: HashSet<&str> = HashSet::new();
    let mut inline_images = Vec::new();

    if allow_inline {
        for attachment in attachments {
            if let Some((mime_type, base64)) =
                read_inline_image_base64(attachment, max_single_bytes, &mut remaining_inline)
            {
                inlined_ids.insert(attachment.id.as_str());
                inline_images.push(PreparedInlineImage {
                    file_name: attachment.file_name.clone(),
                    mime_type,
                    base64,
                });
            }
        }
    }

    let prompt_text = append_attachment_paths(prompt, attachments, &inlined_ids);
    PreparedPromptAttachments {
        prompt_text,
        inline_images,
    }
}

/// Offloads raster image disk reading and base64 encoding onto Tokio's blocking pool so async
/// adapter session loops never stall worker threads on up to 50 MiB attachment payloads.
pub async fn prepare_prompt_attachments_async(
    prompt: String,
    attachments: Vec<TurnAttachmentMeta>,
    allow_inline: bool,
    max_single_bytes: u64,
    max_total_bytes: u64,
) -> PreparedPromptAttachments {
    if attachments.is_empty() {
        return PreparedPromptAttachments {
            prompt_text: prompt,
            inline_images: Vec::new(),
        };
    }
    tokio::task::spawn_blocking(move || {
        prepare_prompt_attachments(
            &prompt,
            &attachments,
            allow_inline,
            max_single_bytes,
            max_total_bytes,
        )
    })
    .await
    .expect("attachment preparation blocking task panicked")
}

/// Reads and base64-encodes a claimed raster image if it fits within single-file and remaining total caps.
fn read_inline_image_base64(
    attachment: &TurnAttachmentMeta,
    max_single_bytes: u64,
    remaining_total_bytes: &mut u64,
) -> Option<(String, String)> {
    if !is_native_inline_image(&attachment.mime_type) {
        return None;
    }
    let limit = max_single_bytes.min(*remaining_total_bytes);
    if attachment.size_bytes > limit {
        return None;
    }
    let path = attachment.claimed_path.as_deref()?;
    let bytes = pamu_platform::fs_atomic::read_bounded_regular_file(Path::new(path), limit).ok()?;
    let actual_len = bytes.len() as u64;
    if actual_len == 0 {
        return None;
    }
    *remaining_total_bytes = remaining_total_bytes.saturating_sub(actual_len);
    Some((attachment.mime_type.clone(), encode_base64(&bytes)))
}

/// Appends claimed attachment local file paths cleanly AFTER `prompt` so leading `/command` tokens stay intact.
fn append_attachment_paths(
    prompt: &str,
    attachments: &[TurnAttachmentMeta],
    inlined_ids: &HashSet<&str>,
) -> String {
    if attachments.is_empty() {
        return prompt.to_string();
    }
    let mut lines = Vec::with_capacity(attachments.len() + 1);
    lines.push("Attached files:".to_string());
    for attachment in attachments {
        let Some(path) = attachment.claimed_path.as_deref() else {
            continue;
        };
        let suffix = if inlined_ids.contains(attachment.id.as_str()) {
            ""
        } else {
            " (path reference)"
        };
        lines.push(format!(
            "- {} ({}, {} bytes): {}{}",
            attachment.file_name, attachment.mime_type, attachment.size_bytes, path, suffix
        ));
    }
    if lines.len() == 1 {
        return prompt.to_string();
    }
    let block = lines.join("\n");
    if prompt.trim().is_empty() {
        block
    } else {
        format!("{prompt}\n\n{block}")
    }
}
