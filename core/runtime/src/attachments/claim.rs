//! Phase-2 attachment claiming (`attachments/<thread_id>/`): validates staged count/size limits,
//! copies files atomically with provider delivery negotiation, and commits or rolls back with SQLite.

use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use pamu_provider_api::{
    ProviderCapabilities, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
};
use uuid::Uuid;

use crate::RuntimeError;

use super::{
    AttachmentManager, MAX_INLINE_THUMBNAIL_BYTES, MAX_TURN_ATTACHMENTS,
    MAX_TURN_ATTACHMENTS_TOTAL_BYTES, META_SUFFIX,
    encoding::{is_native_inline_image, is_safe_attachment_id, safe_extension, sanitize_file_name},
    remove_if_exists,
    staging::read_sidecar,
};

/// Tracks claimed files written during Phase 2 so a failed SQLite commit rolls back cleanly.
pub(crate) struct ClaimedBatch {
    pub attachments: Vec<TurnAttachmentMeta>,
    thread_id: Uuid,
    claimed_files: Vec<(PathBuf, u64)>,
    consumed_staged_ids: Vec<String>,
}

/// Verified staged attachment record ready to be copied into thread-owned storage.
struct VerifiedStaged {
    staged_id: String,
    staged_path: PathBuf,
    file_name: String,
    mime_type: String,
    size_bytes: u64,
    source: TurnAttachmentSource,
    thumbnail_data_url: Option<String>,
}

impl AttachmentManager {
    /// Phase 2: validates staged attachments against count (8), total bytes (50 MiB), and disk integrity,
    /// then claims them into `attachments/<thread_id>/` with provider-specific delivery metadata.
    pub(crate) fn claim_for_turn(
        &self,
        thread_id: Uuid,
        requested: &[TurnAttachmentMeta],
        capabilities: ProviderCapabilities,
    ) -> Result<ClaimedBatch, RuntimeError> {
        if requested.is_empty() {
            return Ok(ClaimedBatch {
                attachments: Vec::new(),
                thread_id,
                claimed_files: Vec::new(),
                consumed_staged_ids: Vec::new(),
            });
        }
        if requested.len() > MAX_TURN_ATTACHMENTS {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::CountLimitExceeded,
            ));
        }

        let staged_dir = self.staged_dir();
        let verified = verify_staged_requests(&staged_dir, requested)?;
        let thread_dir = self.thread_dir(thread_id);
        fs::create_dir_all(&thread_dir)?;

        let mut claimed_attachments = Vec::with_capacity(verified.len());
        let mut claimed_files: Vec<(PathBuf, u64)> = Vec::with_capacity(verified.len());
        let mut consumed_staged_ids = Vec::with_capacity(verified.len());
        let mut inline_used_bytes = 0u64;
        let mut batch_claimed_bytes = 0u64;

        for entry in verified {
            let ext = safe_extension(&entry.file_name, &entry.mime_type);
            let claimed_id = match ext {
                Some(ref extension) => format!("{}.{extension}", Uuid::new_v4()),
                None => Uuid::new_v4().to_string(),
            };
            let dest_path = thread_dir.join(&claimed_id);
            if let Err(err) = claim_copy_atomic(&entry.staged_path, &dest_path) {
                // Roll back any files already copied for this turn before propagating error.
                for (path, _) in &claimed_files {
                    remove_if_exists(path);
                }
                return Err(err);
            }
            let delivery = resolve_delivery(
                &entry.mime_type,
                entry.size_bytes,
                capabilities,
                &mut inline_used_bytes,
            );
            let canonical_dest =
                dunce::canonicalize(&dest_path).unwrap_or_else(|_| dest_path.clone());
            batch_claimed_bytes = batch_claimed_bytes.saturating_add(entry.size_bytes);
            claimed_files.push((dest_path, entry.size_bytes));
            consumed_staged_ids.push(entry.staged_id);
            claimed_attachments.push(TurnAttachmentMeta {
                id: claimed_id,
                file_name: entry.file_name,
                mime_type: entry.mime_type,
                size_bytes: entry.size_bytes,
                source: entry.source,
                delivery,
                claimed_path: Some(canonical_dest.to_string_lossy().into_owned()),
                thumbnail_data_url: entry.thumbnail_data_url,
            });
        }

        self.add_claimed_bytes(thread_id, batch_claimed_bytes);

        Ok(ClaimedBatch {
            attachments: claimed_attachments,
            thread_id,
            claimed_files,
            consumed_staged_ids,
        })
    }

    /// Removes staged originals after SQLite turn persistence commits successfully.
    pub(crate) fn commit_claimed(&self, batch: &ClaimedBatch) {
        let staged_dir = self.staged_dir();
        for staged_id in &batch.consumed_staged_ids {
            remove_if_exists(&staged_dir.join(staged_id));
            remove_if_exists(&staged_dir.join(format!("{staged_id}{META_SUFFIX}")));
        }
    }

    /// Deletes all claimed copies written for a turn when SQLite persistence fails before commit
    /// and reconciles the incremental claimed-byte accounting cache.
    pub(crate) fn rollback_claimed(&self, batch: &ClaimedBatch) {
        let mut removed_bytes = 0u64;
        for (path, size_bytes) in &batch.claimed_files {
            match fs::remove_file(path) {
                Ok(()) => removed_bytes = removed_bytes.saturating_add(*size_bytes),
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    removed_bytes = removed_bytes.saturating_add(*size_bytes);
                }
                Err(_) => {}
            }
        }
        self.subtract_claimed_bytes(batch.thread_id, removed_bytes);
    }
}

/// Verifies every staged attachment exists on disk, matches size metadata, and fits within the 50 MiB total limit.
fn verify_staged_requests(
    staged_dir: &Path,
    requested: &[TurnAttachmentMeta],
) -> Result<Vec<VerifiedStaged>, RuntimeError> {
    let mut verified = Vec::with_capacity(requested.len());
    let mut total_bytes = 0u64;

    for item in requested {
        if !is_safe_attachment_id(&item.id) {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid("无效的附件标识符".into()),
            ));
        }
        let staged_path = staged_dir.join(&item.id);
        let meta = fs::metadata(&staged_path).map_err(|err| match err.kind() {
            ErrorKind::NotFound => {
                RuntimeError::Attachment(crate::error::AttachmentError::NotFound)
            }
            _ => RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                "无法读取已暂存的附件".into(),
            )),
        })?;
        if !meta.is_file() {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid("附件不是常规文件".into()),
            ));
        }
        let disk_size = meta.len();
        if item.size_bytes > 0 && item.size_bytes != disk_size {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid(
                    "已暂存附件大小校验不一致，请重新添加".into(),
                ),
            ));
        }
        total_bytes = total_bytes.saturating_add(disk_size);
        if total_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::SizeLimitExceeded,
            ));
        }

        let sidecar = read_sidecar(staged_dir, &item.id);
        let file_name = sidecar
            .as_ref()
            .map(|s| s.file_name.clone())
            .unwrap_or_else(|| sanitize_file_name(&item.file_name, "attachment"));
        let mime_type = sidecar
            .as_ref()
            .map(|s| s.mime_type.clone())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| item.mime_type.clone());
        let source = sidecar.as_ref().map(|s| s.source).unwrap_or(item.source);
        let thumbnail_data_url = sidecar
            .as_ref()
            .and_then(|s| s.thumbnail_data_url.clone())
            .or_else(|| {
                item.thumbnail_data_url
                    .as_ref()
                    .filter(|url| url.len() <= (MAX_INLINE_THUMBNAIL_BYTES as usize * 2))
                    .cloned()
            });

        verified.push(VerifiedStaged {
            staged_id: item.id.clone(),
            staged_path,
            file_name,
            mime_type,
            size_bytes: disk_size,
            source,
            thumbnail_data_url,
        });
    }

    Ok(verified)
}

/// Resolves whether a claimed attachment can be delivered inline or must degrade to a path reference.
fn resolve_delivery(
    mime_type: &str,
    size_bytes: u64,
    capabilities: ProviderCapabilities,
    inline_used_bytes: &mut u64,
) -> TurnAttachmentDelivery {
    let within_single_cap = capabilities
        .max_inline_attachment_bytes
        .is_none_or(|cap| size_bytes <= cap);
    let within_total_cap = capabilities
        .max_inline_total_bytes
        .is_none_or(|cap| inline_used_bytes.saturating_add(size_bytes) <= cap);

    if !within_single_cap || !within_total_cap {
        return TurnAttachmentDelivery::PathReference;
    }
    if capabilities.image_inline && is_native_inline_image(mime_type) {
        *inline_used_bytes = inline_used_bytes.saturating_add(size_bytes);
        return TurnAttachmentDelivery::InlineImage;
    }
    if capabilities.pdf_inline && mime_type == "application/pdf" {
        *inline_used_bytes = inline_used_bytes.saturating_add(size_bytes);
        return TurnAttachmentDelivery::InlinePdf;
    }
    TurnAttachmentDelivery::PathReference
}

/// Copies a staged file to its thread-owned destination via a `.part` sibling and atomic rename so
/// the staged original stays intact until SQLite commits (enabling clean rollback on commit error).
fn claim_copy_atomic(src: &Path, dest: &Path) -> Result<(), RuntimeError> {
    let tmp_dest = dest.with_extension("claim.part");
    remove_if_exists(&tmp_dest);
    if let Err(err) = fs::copy(src, &tmp_dest) {
        remove_if_exists(&tmp_dest);
        return Err(RuntimeError::Storage(crate::error::StorageError::Io(err)));
    }
    if let Err(err) = fs::rename(&tmp_dest, dest) {
        remove_if_exists(&tmp_dest);
        return Err(RuntimeError::Storage(crate::error::StorageError::Io(err)));
    }
    Ok(())
}
