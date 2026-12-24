//! Phase-2 attachment claiming (`attachments/<thread_id>/`): validates staged count/size limits,
//! copies files atomically with provider delivery negotiation, and commits or rolls back with SQLite.

use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use pamu_platform::fs_atomic::rename_with_retry;
use pamu_provider_api::{
    ProviderCapabilities, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
};
use uuid::Uuid;

use crate::{RuntimeError, model::Turn, support::sanitize_file_name};

use super::{
    AttachmentManager, MAX_INLINE_THUMBNAIL_BYTES, MAX_TURN_ATTACHMENTS,
    MAX_TURN_ATTACHMENTS_TOTAL_BYTES, META_SUFFIX,
    encoding::{is_native_inline_image, is_safe_attachment_id, safe_extension},
    remove_if_exists,
    staging::read_sidecar,
};

/// Tracks claimed files written during Phase 2 so a failed SQLite commit rolls back cleanly.
pub(crate) struct ClaimedBatch {
    pub attachments: Vec<TurnAttachmentMeta>,
    claimed_files: Vec<PathBuf>,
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
        let mut claimed_files: Vec<PathBuf> = Vec::with_capacity(verified.len());
        let mut consumed_staged_ids = Vec::with_capacity(verified.len());
        let mut inline_used_bytes = 0u64;

        for entry in verified {
            let ext = safe_extension(&entry.file_name, &entry.mime_type);
            let claimed_id = match ext {
                Some(ref extension) => format!("{}.{extension}", Uuid::new_v4()),
                None => Uuid::new_v4().to_string(),
            };
            let dest_path = thread_dir.join(&claimed_id);
            if let Err(err) = claim_copy_atomic(&entry.staged_path, &dest_path) {
                // Roll back any files already copied for this turn before propagating error.
                for path in &claimed_files {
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
            claimed_files.push(dest_path);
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

        Ok(ClaimedBatch {
            attachments: claimed_attachments,
            claimed_files,
            consumed_staged_ids,
        })
    }

    /// Clones claimed thread attachment files from `source_thread_id` to `child_thread_id` and
    /// rewrites each `TurnAttachmentMeta.claimed_path` on `turns`, rolling back the child directory on failure.
    pub(crate) fn clone_thread_attachments(
        &self,
        source_thread_id: Uuid,
        child_thread_id: Uuid,
        turns: &mut [Turn],
    ) -> Result<(), RuntimeError> {
        let source_dir = self.thread_dir(source_thread_id);
        let child_dir = self.thread_dir(child_thread_id);
        let mut child_dir_created = false;
        let mut cloned_paths: HashMap<String, String> = HashMap::new();

        for turn in turns.iter_mut() {
            for att in &mut turn.attachments {
                if !is_safe_attachment_id(&att.id) {
                    att.claimed_path = None;
                    continue;
                }
                if let Some(existing_dest) = cloned_paths.get(&att.id) {
                    att.claimed_path = Some(existing_dest.clone());
                    continue;
                }
                let src = source_dir.join(&att.id);
                if !src.is_file() {
                    att.claimed_path = None;
                    continue;
                }
                if !child_dir_created {
                    if let Err(err) = fs::create_dir_all(&child_dir) {
                        self.delete_thread_dir(child_thread_id);
                        return Err(RuntimeError::Storage(crate::error::StorageError::Io(err)));
                    }
                    child_dir_created = true;
                }
                let dest = child_dir.join(&att.id);
                if let Err(err) = claim_copy_atomic(&src, &dest) {
                    self.delete_thread_dir(child_thread_id);
                    return Err(err);
                }
                let canonical = dunce::canonicalize(&dest).unwrap_or(dest);
                let canonical_str = canonical.to_string_lossy().into_owned();
                cloned_paths.insert(att.id.clone(), canonical_str.clone());
                att.claimed_path = Some(canonical_str);
            }
        }
        Ok(())
    }

    /// Removes staged originals after SQLite turn persistence commits successfully.
    pub(crate) fn commit_claimed(&self, batch: &ClaimedBatch) {
        let staged_dir = self.staged_dir();
        for staged_id in &batch.consumed_staged_ids {
            remove_if_exists(&staged_dir.join(staged_id));
            remove_if_exists(&staged_dir.join(format!("{staged_id}{META_SUFFIX}")));
        }
    }

    /// Deletes all claimed copies written for a turn when SQLite persistence fails before commit.
    pub(crate) fn rollback_claimed(&self, batch: &ClaimedBatch) {
        for path in &batch.claimed_files {
            remove_if_exists(path);
        }
    }
}

/// Verifies every staged attachment exists on disk, matches size metadata, and fits within the 50 MiB total limit.
fn verify_staged_requests(
    staged_dir: &Path,
    requested: &[TurnAttachmentMeta],
) -> Result<Vec<VerifiedStaged>, RuntimeError> {
    let mut verified = Vec::with_capacity(requested.len());
    let mut seen_ids = std::collections::HashSet::with_capacity(requested.len());
    let mut total_bytes = 0u64;

    for item in requested {
        if !super::encoding::is_safe_staged_attachment_id(&item.id)
            || !seen_ids.insert(item.id.as_str())
        {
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
                    .filter(|url| {
                        url.len() <= (MAX_INLINE_THUMBNAIL_BYTES as usize * 2)
                            && matches!(
                                url.split_once(";base64,").map(|(prefix, _)| prefix),
                                Some(
                                    "data:image/png"
                                        | "data:image/jpeg"
                                        | "data:image/gif"
                                        | "data:image/webp"
                                )
                            )
                    })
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
    if let Err(err) = rename_with_retry(&tmp_dest, dest) {
        remove_if_exists(&tmp_dest);
        return Err(RuntimeError::Storage(crate::error::StorageError::Io(err)));
    }
    Ok(())
}
