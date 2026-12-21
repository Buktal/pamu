//! Phase-1 attachment staging (`attachments/staged/`): streaming `.part` writes with cancellation,
//! single transient I/O retry, atomic rename, lightweight thumbnails, and sidecar persistence.

use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use pamu_provider_api::TurnAttachmentSource;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    RuntimeError,
    support::{fs_atomic::rename_with_retry, now_epoch_millis},
};

use super::{
    AttachmentManager, MAX_INLINE_THUMBNAIL_BYTES, MAX_TURN_ATTACHMENTS_TOTAL_BYTES, META_SUFFIX,
    StageAttachmentInput, StagedAttachment,
    encoding::{
        decode_base64, detect_mime_type, encode_base64, is_native_inline_image,
        is_safe_attachment_id, sanitize_file_name,
    },
    remove_if_exists,
};

/// Chunk size used during streaming `.part` staging copies so cancellation interrupts I/O promptly.
const COPY_CHUNK_BYTES: usize = 64 * 1024;

/// Sidecar metadata stored alongside each committed file under `attachments/staged/`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StagedSidecar {
    pub(super) id: String,
    pub(super) file_name: String,
    pub(super) mime_type: String,
    pub(super) size_bytes: u64,
    pub(super) source: TurnAttachmentSource,
    pub(super) thumbnail_data_url: Option<String>,
}

/// Intermediate metadata returned after writing a `.part` staging file.
struct StagedPartMeta {
    file_name: String,
    mime_type: String,
    size_bytes: u64,
    source: TurnAttachmentSource,
    thumbnail_data_url: Option<String>,
}

/// RAII guard cleaning up `in_flight` staging tracking and idle per-scope semaphores on return, cancel, or panic.
struct InFlightStageGuard<'a> {
    manager: &'a AttachmentManager,
    staged_id: &'a str,
}

impl Drop for InFlightStageGuard<'_> {
    /// Clears the in-flight cancellation flag and prunes idle semaphores when leaving `stage`.
    fn drop(&mut self) {
        self.manager.clear_in_flight(self.staged_id);
        self.manager.prune_idle_scope_semaphores();
    }
}

impl AttachmentManager {
    /// Stages one attachment asynchronously (max concurrency 2 per scope) via `.part` write and atomic rename.
    /// Automatically retries once on transient I/O errors and cleans up `.part` on cancellation or failure.
    pub(crate) async fn stage(
        &self,
        scope_key: String,
        requested_id: Option<String>,
        input: StageAttachmentInput,
    ) -> Result<StagedAttachment, RuntimeError> {
        let staged_id = normalize_staged_id(requested_id)?;
        let semaphore = self.scope_semaphore(&scope_key);
        let cancel_flag = self.register_in_flight(&staged_id);
        let _in_flight_guard = InFlightStageGuard {
            manager: self,
            staged_id: &staged_id,
        };
        let permit = semaphore
            .acquire_owned()
            .await
            .map_err(|_| RuntimeError::Attachment(crate::error::AttachmentError::Cancelled))?;

        if cancel_flag.load(Ordering::Acquire) {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Cancelled,
            ));
        }

        let staged_dir = self.staged_dir();
        let id_for_task = staged_id.clone();
        let cancel_for_task = cancel_flag.clone();
        let result = tokio::task::spawn_blocking(move || {
            stage_with_single_transient_retry(&staged_dir, &id_for_task, input, &cancel_for_task)
        })
        .await
        .map_err(|_| {
            RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                "附件暂存任务意外中止".into(),
            ))
        })?;

        drop(permit);
        result
    }

    /// Aborts any in-flight staging job for `attachment_id` and deletes its `.part`, staged file, and sidecar.
    pub(crate) fn cancel_staged(&self, attachment_id: &str) -> Result<(), RuntimeError> {
        if !is_safe_attachment_id(attachment_id) {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid("无效的附件标识符".into()),
            ));
        }
        {
            let map = self.in_flight.lock().expect("lock poisoned");
            if let Some(flag) = map.get(attachment_id) {
                flag.store(true, Ordering::Release);
            }
        }
        let staged_dir = self.staged_dir();
        remove_if_exists(&staged_dir.join(format!("{attachment_id}.part")));
        remove_if_exists(&staged_dir.join(attachment_id));
        remove_if_exists(&staged_dir.join(format!("{attachment_id}{META_SUFFIX}")));
        Ok(())
    }
}

/// Reads optional sidecar metadata for a staged attachment if present and valid JSON.
pub(super) fn read_sidecar(staged_dir: &Path, staged_id: &str) -> Option<StagedSidecar> {
    let raw = fs::read(staged_dir.join(format!("{staged_id}{META_SUFFIX}"))).ok()?;
    serde_json::from_slice(&raw).ok()
}

/// Generates or validates a `pending-<id>` staged attachment identifier.
fn normalize_staged_id(requested: Option<String>) -> Result<String, RuntimeError> {
    let id = match requested {
        Some(raw) if !raw.trim().is_empty() => {
            let trimmed = raw.trim().to_string();
            if trimmed.starts_with("pending-") {
                trimmed
            } else {
                format!("pending-{trimmed}")
            }
        }
        _ => format!("pending-{}", Uuid::new_v4()),
    };
    if !super::encoding::is_safe_staged_attachment_id(&id) {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::Invalid("无效的暂存附件标识符".into()),
        ));
    }
    Ok(id)
}

/// Runs staging with up to one automatic retry when a transient I/O error interrupts reading or writing.
fn stage_with_single_transient_retry(
    staged_dir: &Path,
    staged_id: &str,
    input: StageAttachmentInput,
    cancel: &AtomicBool,
) -> Result<StagedAttachment, RuntimeError> {
    let mut attempt = 0u8;
    loop {
        match stage_once(staged_dir, staged_id, &input, cancel) {
            Ok(staged) => return Ok(staged),
            Err(err) => {
                if attempt == 0 && is_transient_stage_error(&err) && !cancel.load(Ordering::Acquire)
                {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(40));
                    continue;
                }
                return Err(err);
            }
        }
    }
}

/// Executes one staging attempt: validates source, streams into `.part`, atomically renames, and writes sidecar.
fn stage_once(
    staged_dir: &Path,
    staged_id: &str,
    input: &StageAttachmentInput,
    cancel: &AtomicBool,
) -> Result<StagedAttachment, RuntimeError> {
    fs::create_dir_all(staged_dir)?;
    let part_path = staged_dir.join(format!("{staged_id}.part"));
    let final_path = staged_dir.join(staged_id);
    let sidecar_path = staged_dir.join(format!("{staged_id}{META_SUFFIX}"));

    remove_if_exists(&part_path);

    let result = match input {
        StageAttachmentInput::LocalFile { path, source } => {
            stage_local_file(Path::new(path), *source, &part_path, cancel)
        }
        StageAttachmentInput::InlineBytes {
            file_name,
            mime_type,
            data_base64,
            source,
        } => stage_inline_bytes(
            file_name,
            mime_type.as_deref(),
            data_base64,
            *source,
            &part_path,
            cancel,
        ),
        StageAttachmentInput::Text {
            file_name,
            text,
            source,
        } => stage_text_attachment(file_name.as_deref(), text, *source, &part_path, cancel),
    };

    let staged = match result {
        Ok(staged) => staged,
        Err(err) => {
            remove_if_exists(&part_path);
            return Err(err);
        }
    };

    if cancel.load(Ordering::Acquire) {
        remove_if_exists(&part_path);
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::Cancelled,
        ));
    }

    // Replace any previous staged copy of the same ID atomically on rename with Windows lock retry.
    if let Err(err) = rename_with_retry(&part_path, &final_path) {
        remove_if_exists(&part_path);
        return Err(RuntimeError::Storage(crate::error::StorageError::Io(err)));
    }

    let sidecar = StagedSidecar {
        id: staged_id.to_string(),
        file_name: staged.file_name.clone(),
        mime_type: staged.mime_type.clone(),
        size_bytes: staged.size_bytes,
        source: staged.source,
        thumbnail_data_url: staged.thumbnail_data_url.clone(),
    };
    if let Ok(json) = serde_json::to_vec(&sidecar) {
        let _ = crate::support::fs_atomic::write_bytes_atomic(&sidecar_path, &json);
    }

    if cancel.load(Ordering::Acquire) {
        remove_if_exists(&final_path);
        remove_if_exists(&sidecar_path);
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::Cancelled,
        ));
    }

    Ok(StagedAttachment {
        id: staged_id.to_string(),
        file_name: staged.file_name,
        mime_type: staged.mime_type,
        size_bytes: staged.size_bytes,
        source: staged.source,
        thumbnail_data_url: staged.thumbnail_data_url,
    })
}

/// Validates and copies a local file into `part_path` in 64 KiB chunks while checking cancellation.
fn stage_local_file(
    source_path: &Path,
    source: TurnAttachmentSource,
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<StagedPartMeta, RuntimeError> {
    let mut reader = File::open(source_path).map_err(|err| match err.kind() {
        ErrorKind::NotFound => RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
            "所选文件不存在或已被移走".into(),
        )),
        ErrorKind::PermissionDenied => RuntimeError::Attachment(
            crate::error::AttachmentError::Invalid("所选文件不可读".into()),
        ),
        _ => RuntimeError::Storage(crate::error::StorageError::Io(err)),
    })?;
    let meta = reader.metadata()?;
    if !meta.is_file() {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::Invalid("仅支持添加常规文件作为附件".into()),
        ));
    }
    if meta.len() > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::SizeLimitExceeded,
        ));
    }
    let mut writer = File::create(part_path)?;
    let mut buf = vec![0u8; COPY_CHUNK_BYTES];
    let mut head = Vec::with_capacity(64);
    let mut total_written = 0u64;
    let mut small_bytes = Vec::new();
    let capture_small = meta.len() <= MAX_INLINE_THUMBNAIL_BYTES;

    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Cancelled,
            ));
        }
        let read_len = reader.read(&mut buf)?;
        if read_len == 0 {
            break;
        }
        total_written = total_written.saturating_add(read_len as u64);
        if total_written > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::SizeLimitExceeded,
            ));
        }
        if head.len() < 64 {
            let take = (64 - head.len()).min(read_len);
            head.extend_from_slice(&buf[..take]);
        }
        if capture_small && small_bytes.len() + read_len <= MAX_INLINE_THUMBNAIL_BYTES as usize {
            small_bytes.extend_from_slice(&buf[..read_len]);
        }
        writer.write_all(&buf[..read_len])?;
    }
    writer.flush()?;

    let raw_name = source_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment");
    let file_name = sanitize_file_name(raw_name, "attachment");
    let mime_type = detect_mime_type(&file_name, None, &head);
    let thumbnail_data_url = build_lightweight_thumbnail(&mime_type, &small_bytes, total_written);

    Ok(StagedPartMeta {
        file_name,
        mime_type,
        size_bytes: total_written,
        source,
        thumbnail_data_url,
    })
}

/// Decodes inline base64 bytes (e.g. clipboard screenshot) and writes them into `part_path`.
fn stage_inline_bytes(
    raw_name: &str,
    mime_hint: Option<&str>,
    data_base64: &str,
    source: TurnAttachmentSource,
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<StagedPartMeta, RuntimeError> {
    if cancel.load(Ordering::Acquire) {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::Cancelled,
        ));
    }
    let raw_payload = data_base64
        .trim()
        .split_once(";base64,")
        .map_or(data_base64.trim(), |(_, rest)| rest);
    let max_b64_chars = (MAX_TURN_ATTACHMENTS_TOTAL_BYTES as usize).div_ceil(3) * 4;
    if raw_payload
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .count()
        > max_b64_chars
    {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::SizeLimitExceeded,
        ));
    }
    let decoded = decode_base64(data_base64)
        .map_err(|err| RuntimeError::Attachment(crate::error::AttachmentError::Invalid(err)))?;
    let size_bytes = decoded.len() as u64;
    if size_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::SizeLimitExceeded,
        ));
    }
    write_bytes_chunked(&decoded, part_path, cancel)?;

    let file_name = sanitize_file_name(raw_name, "clipboard-attachment");
    let mime_type = detect_mime_type(&file_name, mime_hint, &decoded[..decoded.len().min(64)]);
    let thumbnail_data_url = build_lightweight_thumbnail(&mime_type, &decoded, size_bytes);

    Ok(StagedPartMeta {
        file_name,
        mime_type,
        size_bytes,
        source,
        thumbnail_data_url,
    })
}

/// Stages oversized pasted plain text into a UTF-8 `.txt` file under `staged/`.
fn stage_text_attachment(
    raw_name: Option<&str>,
    text: &str,
    source: TurnAttachmentSource,
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<StagedPartMeta, RuntimeError> {
    let bytes = text.as_bytes();
    let size_bytes = bytes.len() as u64;
    if size_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::SizeLimitExceeded,
        ));
    }
    write_bytes_chunked(bytes, part_path, cancel)?;

    let default_name = format!("pasted-text-{}.txt", now_epoch_millis());
    let mut file_name = sanitize_file_name(raw_name.unwrap_or(&default_name), &default_name);
    if !file_name.to_ascii_lowercase().ends_with(".txt") {
        file_name.push_str(".txt");
    }

    Ok(StagedPartMeta {
        file_name,
        mime_type: "text/plain".to_string(),
        size_bytes,
        source,
        thumbnail_data_url: None,
    })
}

/// Writes an in-memory byte slice to `part_path` in 64 KiB chunks while checking cancellation.
fn write_bytes_chunked(
    bytes: &[u8],
    part_path: &Path,
    cancel: &AtomicBool,
) -> Result<(), RuntimeError> {
    let mut writer = File::create(part_path)?;
    for chunk in bytes.chunks(COPY_CHUNK_BYTES) {
        if cancel.load(Ordering::Acquire) {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Cancelled,
            ));
        }
        writer.write_all(chunk)?;
    }
    writer.flush()?;
    Ok(())
}

/// Builds a lightweight inline `data:` thumbnail only when the raster image fits within `MAX_INLINE_THUMBNAIL_BYTES`.
fn build_lightweight_thumbnail(mime_type: &str, bytes: &[u8], total_bytes: u64) -> Option<String> {
    if !is_native_inline_image(mime_type)
        || total_bytes == 0
        || total_bytes > MAX_INLINE_THUMBNAIL_BYTES
        || bytes.len() as u64 != total_bytes
    {
        return None;
    }
    Some(format!("data:{mime_type};base64,{}", encode_base64(bytes)))
}

/// Returns whether a staging failure looks like a transient I/O error eligible for one automatic retry.
fn is_transient_stage_error(err: &RuntimeError) -> bool {
    let RuntimeError::Storage(crate::error::StorageError::Io(io_err)) = err else {
        return false;
    };
    matches!(
        io_err.kind(),
        ErrorKind::Interrupted | ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Other
    )
}
