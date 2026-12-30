//! Phase-2 attachment claiming (`attachments/<thread_id>/`): validates staged count/size limits,
//! copies files atomically with provider delivery negotiation, and commits or rolls back with SQLite.

use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use pamu_platform::fs_atomic::{rename_with_retry, write_bytes_atomic};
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
    staging::{StagedSidecar, build_lightweight_thumbnail, read_sidecar},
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
    /// Phase 2: validates staged attachments against count (32), total bytes (50 MiB), and disk integrity,
    /// then claims them into `attachments/<thread_id>/` with provider-specific delivery metadata.
    pub(crate) fn claim_for_turn(
        &self,
        thread_id: Uuid,
        requested: &[TurnAttachmentMeta],
        capabilities: ProviderCapabilities,
    ) -> Result<ClaimedBatch, RuntimeError> {
        self.claim_staged_into_thread(thread_id, requested, Some(capabilities), 0)
    }

    /// Claims staged attachments for a persisted queued follow-up so they survive the 24h staged sweep
    /// until the follow-up is dispatched, updated, removed, or deleted with its thread.
    pub(crate) fn claim_for_followup(
        &self,
        thread_id: Uuid,
        requested: &[TurnAttachmentMeta],
    ) -> Result<ClaimedBatch, RuntimeError> {
        self.claim_staged_into_thread(thread_id, requested, None, 0)
    }

    /// Updates a queued follow-up's claimed attachment set by keeping surviving thread-owned files,
    /// claiming newly staged additions, and returning obsolete claimed IDs for post-commit cleanup.
    pub(crate) fn claim_for_followup_update(
        &self,
        thread_id: Uuid,
        existing: &[TurnAttachmentMeta],
        requested: &[TurnAttachmentMeta],
    ) -> Result<(ClaimedBatch, Vec<String>), RuntimeError> {
        if requested.len() > MAX_TURN_ATTACHMENTS {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::CountLimitExceeded,
            ));
        }
        let thread_dir = self.thread_dir(thread_id);
        let existing_by_id: HashMap<&str, &TurnAttachmentMeta> = existing
            .iter()
            .map(|item| (item.id.as_str(), item))
            .collect();
        let mut seen_ids = std::collections::HashSet::with_capacity(requested.len());
        let mut kept_ids = std::collections::HashSet::with_capacity(existing.len());
        let mut kept_total_bytes = 0u64;
        let mut plan: Vec<Result<TurnAttachmentMeta, TurnAttachmentMeta>> =
            Vec::with_capacity(requested.len());
        let mut new_staged = Vec::new();

        for req in requested {
            if !seen_ids.insert(req.id.as_str()) {
                return Err(RuntimeError::Attachment(
                    crate::error::AttachmentError::Invalid(
                        "Duplicate attachment identifier".into(),
                    ),
                ));
            }
            if let Some(prev) = existing_by_id.get(req.id.as_str()) {
                let verified = verify_claimed_file(&thread_dir, prev, &mut kept_total_bytes)?;
                kept_ids.insert(prev.id.as_str());
                plan.push(Ok(verified));
            } else {
                new_staged.push(req.clone());
                plan.push(Err(req.clone()));
            }
        }

        let staged_batch =
            self.claim_staged_into_thread(thread_id, &new_staged, None, kept_total_bytes)?;
        let mut claimed_iter = staged_batch.attachments.into_iter();
        let mut merged_attachments = Vec::with_capacity(plan.len());
        for slot in plan {
            match slot {
                Ok(kept) => merged_attachments.push(kept),
                Err(_) => {
                    if let Some(claimed) = claimed_iter.next() {
                        merged_attachments.push(claimed);
                    }
                }
            }
        }
        let removed_claimed_ids: Vec<String> = existing
            .iter()
            .filter(|item| !kept_ids.contains(item.id.as_str()))
            .map(|item| item.id.clone())
            .collect();
        Ok((
            ClaimedBatch {
                attachments: merged_attachments,
                claimed_files: staged_batch.claimed_files,
                consumed_staged_ids: staged_batch.consumed_staged_ids,
            },
            removed_claimed_ids,
        ))
    }

    /// Re-verifies already-claimed follow-up attachments on disk and computes delivery mode against
    /// the target turn's effective `ProviderCapabilities`.
    pub(crate) fn resolve_claimed_for_turn(
        &self,
        thread_id: Uuid,
        claimed: &[TurnAttachmentMeta],
        capabilities: ProviderCapabilities,
    ) -> Result<Vec<TurnAttachmentMeta>, RuntimeError> {
        if claimed.is_empty() {
            return Ok(Vec::new());
        }
        if claimed.len() > MAX_TURN_ATTACHMENTS {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::CountLimitExceeded,
            ));
        }
        let thread_dir = self.thread_dir(thread_id);
        let mut seen_ids = std::collections::HashSet::with_capacity(claimed.len());
        let mut total_bytes = 0u64;
        let mut inline_used_bytes = 0u64;
        let mut resolved = Vec::with_capacity(claimed.len());
        for item in claimed {
            if !seen_ids.insert(item.id.as_str()) {
                return Err(RuntimeError::Attachment(
                    crate::error::AttachmentError::Invalid(
                        "Duplicate attachment identifier".into(),
                    ),
                ));
            }
            let mut verified = verify_claimed_file(&thread_dir, item, &mut total_bytes)?;
            verified.delivery = resolve_delivery(
                &verified.mime_type,
                verified.size_bytes,
                capabilities,
                &mut inline_used_bytes,
            );
            resolved.push(verified);
        }
        Ok(resolved)
    }

    /// Removes specific claimed attachment files from `attachments/<thread_id>/`.
    pub(crate) fn delete_claimed_files(&self, thread_id: Uuid, attachment_ids: &[String]) {
        if attachment_ids.is_empty() {
            return;
        }
        let thread_dir = self.thread_dir(thread_id);
        for id in attachment_ids {
            if is_safe_attachment_id(id) {
                remove_if_exists(&thread_dir.join(id));
            }
        }
    }

    /// Validates staged files against remaining count/size budgets and copies them into `attachments/<thread_id>/`.
    fn claim_staged_into_thread(
        &self,
        thread_id: Uuid,
        requested: &[TurnAttachmentMeta],
        capabilities: Option<ProviderCapabilities>,
        initial_total_bytes: u64,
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
        let verified = verify_staged_requests(&staged_dir, requested, initial_total_bytes)?;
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
                // Roll back any files already copied for this claim before propagating error.
                for path in &claimed_files {
                    remove_if_exists(path);
                }
                return Err(err);
            }
            let delivery = match capabilities {
                Some(caps) => resolve_delivery(
                    &entry.mime_type,
                    entry.size_bytes,
                    caps,
                    &mut inline_used_bytes,
                ),
                None => TurnAttachmentDelivery::PathReference,
            };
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

    /// Clones claimed attachments from a historical turn on `source_thread_id` into fresh staged
    /// files under `attachments/staged/` so a rewound child thread's composer can pre-fill them.
    pub(crate) fn stage_claimed_attachments(
        &self,
        source_thread_id: Uuid,
        attachments: &[TurnAttachmentMeta],
    ) -> (Vec<super::StagedAttachment>, u32) {
        if attachments.is_empty() {
            return (Vec::new(), 0);
        }
        let source_dir = self.thread_dir(source_thread_id);
        let staged_dir = self.staged_dir();
        if fs::create_dir_all(&staged_dir).is_err() {
            return (Vec::new(), attachments.len() as u32);
        }
        let mut staged = Vec::new();
        let mut skipped = 0u32;
        for att in attachments {
            if let Some(entry) = stage_one_claimed_attachment(&source_dir, &staged_dir, att) {
                staged.push(entry);
            } else {
                skipped = skipped.saturating_add(1);
            }
        }
        (staged, skipped)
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

/// Verifies a single thread-owned claimed attachment file and accumulates its size against the 50 MiB limit.
fn verify_claimed_file(
    thread_dir: &Path,
    item: &TurnAttachmentMeta,
    total_bytes: &mut u64,
) -> Result<TurnAttachmentMeta, RuntimeError> {
    if !is_safe_attachment_id(&item.id) {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::Invalid("Invalid attachment identifier".into()),
        ));
    }
    let path = thread_dir.join(&item.id);
    let sym_meta = fs::symlink_metadata(&path).map_err(|err| match err.kind() {
        ErrorKind::NotFound => RuntimeError::Attachment(crate::error::AttachmentError::NotFound),
        _ => RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
            "Unable to read claimed attachment".into(),
        )),
    })?;
    if pamu_platform::paths::is_symlink_or_name_surrogate(&path, &sym_meta).unwrap_or(true)
        || !sym_meta.file_type().is_file()
    {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::Invalid("Attachment is not a regular file".into()),
        ));
    }
    let disk_size = sym_meta.len();
    *total_bytes = total_bytes.saturating_add(disk_size);
    if *total_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return Err(RuntimeError::Attachment(
            crate::error::AttachmentError::SizeLimitExceeded,
        ));
    }
    let canonical = dunce::canonicalize(&path).unwrap_or(path);
    let mut updated = item.clone();
    updated.size_bytes = disk_size;
    updated.claimed_path = Some(canonical.to_string_lossy().into_owned());
    Ok(updated)
}

/// Verifies every staged attachment exists on disk, matches size metadata, and fits within the 50 MiB total limit.
fn verify_staged_requests(
    staged_dir: &Path,
    requested: &[TurnAttachmentMeta],
    initial_total_bytes: u64,
) -> Result<Vec<VerifiedStaged>, RuntimeError> {
    let mut verified = Vec::with_capacity(requested.len());
    let mut seen_ids = std::collections::HashSet::with_capacity(requested.len());
    let mut total_bytes = initial_total_bytes;

    for item in requested {
        if !super::encoding::is_safe_staged_attachment_id(&item.id)
            || !seen_ids.insert(item.id.as_str())
        {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid("Invalid attachment identifier".into()),
            ));
        }
        let staged_path = staged_dir.join(&item.id);
        let meta = fs::metadata(&staged_path).map_err(|err| match err.kind() {
            ErrorKind::NotFound => {
                RuntimeError::Attachment(crate::error::AttachmentError::NotFound)
            }
            _ => RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                "Failed to read staged attachment".into(),
            )),
        })?;
        if !meta.is_file() {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid(
                    "Staged attachment is not a regular file".into(),
                ),
            ));
        }
        let disk_size = meta.len();
        if item.size_bytes > 0 && item.size_bytes != disk_size {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid(
                    "Staged attachment size mismatch; please re-attach the file".into(),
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

/// Clones one claimed attachment file from `source_dir` into `staged_dir` with a fresh `pending-*`
/// ID and `.meta.json` sidecar so it can be edited and submitted in a rewound child thread.
fn stage_one_claimed_attachment(
    source_dir: &Path,
    staged_dir: &Path,
    att: &TurnAttachmentMeta,
) -> Option<super::StagedAttachment> {
    if !is_safe_attachment_id(&att.id) {
        return None;
    }
    let src = source_dir.join(&att.id);
    let meta = fs::symlink_metadata(&src).ok()?;
    if pamu_platform::paths::is_symlink_or_name_surrogate(&src, &meta).unwrap_or(true)
        || !meta.file_type().is_file()
    {
        return None;
    }
    let size_bytes = meta.len();
    if size_bytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES {
        return None;
    }
    let staged_id = format!("pending-{}", Uuid::new_v4());
    let dest = staged_dir.join(&staged_id);
    claim_copy_atomic(&src, &dest).ok()?;

    let thumbnail_data_url = att.thumbnail_data_url.clone().or_else(|| {
        if size_bytes <= MAX_INLINE_THUMBNAIL_BYTES && is_native_inline_image(&att.mime_type) {
            let bytes = fs::read(&dest).ok()?;
            build_lightweight_thumbnail(&att.mime_type, &bytes, size_bytes)
        } else {
            None
        }
    });
    let file_name = sanitize_file_name(&att.file_name, "attachment");
    let sidecar = StagedSidecar {
        id: staged_id.clone(),
        file_name: file_name.clone(),
        mime_type: att.mime_type.clone(),
        size_bytes,
        source: att.source,
        thumbnail_data_url: thumbnail_data_url.clone(),
    };
    let sidecar_bytes = serde_json::to_vec(&sidecar).ok()?;
    let sidecar_path = staged_dir.join(format!("{staged_id}{META_SUFFIX}"));
    if write_bytes_atomic(&sidecar_path, &sidecar_bytes).is_err() {
        remove_if_exists(&dest);
        return None;
    }
    Some(super::StagedAttachment {
        id: staged_id,
        file_name,
        mime_type: att.mime_type.clone(),
        size_bytes,
        source: att.source,
        thumbnail_data_url,
    })
}
