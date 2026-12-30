//! Core `AttachmentManager` handle coordinating per-scope staging concurrency semaphores,
//! in-flight cancellation flags, on-demand image previews, thread cleanup, and expiration sweeps.

use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, atomic::AtomicBool},
    time::{Duration, SystemTime},
};

use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::RuntimeError;

use super::{
    encoding::{detect_mime_type, encode_base64, is_native_inline_image, is_safe_attachment_id},
    types::AttachmentSweepReport,
};

/// Maximum number of attachments permitted in a single turn submission.
pub const MAX_TURN_ATTACHMENTS: usize = 32;

/// Maximum combined attachment byte size permitted in a single turn submission (50 MiB).
pub const MAX_TURN_ATTACHMENTS_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// UTF-8 byte threshold at which pasted plain text automatically converts to a `.txt` attachment (32 KiB).
pub const OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES: usize = 32 * 1024;

/// Maximum UTF-8 bytes permitted when bypassing oversized-paste conversion or expanding a text attachment inline (128 KiB).
pub const MAX_INLINE_EXPAND_TEXT_BYTES: usize = 128 * 1024;

/// Maximum concurrent attachment staging operations permitted per composer/thread scope.
pub const MAX_STAGING_CONCURRENCY_PER_SCOPE: usize = 2;

/// Upper bound on retained idle per-scope staging semaphores before idle entries are pruned.
pub const MAX_TRACKED_STAGING_SCOPES: usize = 64;

/// Expiration age for abandoned `.part` staging fragments (1 hour).
pub const STAGED_PART_TTL: Duration = Duration::from_secs(60 * 60);

/// Expiration age for unclaimed staged attachments (24 hours).
pub const STAGED_FILE_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Background sweep cadence for cleaning expired staging fragments and unclaimed attachments.
pub(crate) const PERIODIC_SWEEP_INTERVAL: Duration = Duration::from_secs(15 * 60);

/// Maximum raw image bytes embedded directly as a lightweight `thumbnail_data_url` inside SQLite metadata.
/// Larger images keep `thumbnail_data_url = None` in SQLite and serve previews on demand via IPC.
pub(super) const MAX_INLINE_THUMBNAIL_BYTES: u64 = 32 * 1024;

/// Upper bound on on-demand attachment preview reads (25 MiB matching workspace documents).
const MAX_ON_DEMAND_PREVIEW_BYTES: u64 = crate::WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES;

/// Returns whether a detected attachment MIME type supports on-demand renderer previewing.
fn is_previewable_attachment_mime(mime: &str) -> bool {
    let lower = mime.to_ascii_lowercase();
    is_native_inline_image(&lower)
        || lower == "image/svg+xml"
        || matches!(
            lower.as_str(),
            "application/pdf"
                | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                | "application/vnd.ms-excel.sheet.macroenabled.12"
                | "application/vnd.ms-excel"
                | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        )
}

/// Subdirectory under `<db_parent>/attachments/` holding pending staged uploads and `.part` fragments.
const STAGED_DIR_NAME: &str = "staged";

/// Suffix for lightweight JSON sidecar metadata accompanying each committed staged file.
pub(super) const META_SUFFIX: &str = ".meta.json";

/// Manages two-phase attachment staging, cancellation, claiming, rollback, previews, and expiration sweeps.
#[derive(Clone)]
pub(crate) struct AttachmentManager {
    root_dir: PathBuf,
    pub(super) scope_semaphores: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
    pub(super) in_flight: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl AttachmentManager {
    /// Derives `<db_parent>/attachments/` as the managed attachment root.
    pub(crate) fn for_database(database_path: &Path) -> Self {
        let root_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .join("attachments");
        Self {
            root_dir,
            scope_semaphores: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Returns the managed staging directory path (`<root>/staged`).
    pub(super) fn staged_dir(&self) -> PathBuf {
        self.root_dir.join(STAGED_DIR_NAME)
    }

    /// Returns the claimed attachments directory path for one thread (`<root>/<thread_id>`).
    pub(super) fn thread_dir(&self, thread_id: Uuid) -> PathBuf {
        self.root_dir.join(thread_id.to_string())
    }

    /// Returns or creates the per-scope semaphore enforcing at most 2 concurrent staging jobs,
    /// pruning idle entries whenever tracked scopes exceed `MAX_TRACKED_STAGING_SCOPES`.
    pub(super) fn scope_semaphore(&self, scope_key: &str) -> Arc<Semaphore> {
        let mut map = self.scope_semaphores.lock().expect("lock poisoned");
        if map.len() >= MAX_TRACKED_STAGING_SCOPES && !map.contains_key(scope_key) {
            prune_idle_semaphores_locked(&mut map);
        }
        map.entry(scope_key.to_string())
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_STAGING_CONCURRENCY_PER_SCOPE)))
            .clone()
    }

    /// Prunes idle scope semaphores if the tracked map exceeds `MAX_TRACKED_STAGING_SCOPES`.
    pub(super) fn prune_idle_scope_semaphores(&self) {
        let mut map = self.scope_semaphores.lock().expect("lock poisoned");
        if map.len() > MAX_TRACKED_STAGING_SCOPES {
            prune_idle_semaphores_locked(&mut map);
        }
    }

    /// Registers an in-flight cancellation flag for `staged_id`, replacing any prior stale handle.
    pub(super) fn register_in_flight(&self, staged_id: &str) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut map = self.in_flight.lock().expect("lock poisoned");
        map.insert(staged_id.to_string(), cancel.clone());
        cancel
    }

    /// Removes the in-flight cancellation flag once staging finishes or aborts.
    pub(super) fn clear_in_flight(&self, staged_id: &str) {
        let mut map = self.in_flight.lock().expect("lock poisoned");
        map.remove(staged_id);
    }

    /// Reads an image, SVG, or document preview as a `data:<mime>;base64,...` URL from either a claimed thread file or `staged/`.
    pub(crate) fn read_preview(
        &self,
        thread_id: Option<Uuid>,
        attachment_id: &str,
    ) -> Result<Option<String>, RuntimeError> {
        if !is_safe_attachment_id(attachment_id) {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid("Invalid attachment identifier".into()),
            ));
        }
        let path = match thread_id {
            Some(tid) => self.thread_dir(tid).join(attachment_id),
            None => self.staged_dir().join(attachment_id),
        };
        let sym_meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(RuntimeError::Storage(crate::error::StorageError::Io(err))),
        };
        if pamu_platform::paths::is_symlink_or_name_surrogate(&path, &sym_meta).unwrap_or(true)
            || !sym_meta.file_type().is_file()
        {
            return Ok(None);
        }
        let file = match fs::File::open(&path) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(RuntimeError::Storage(crate::error::StorageError::Io(err))),
        };
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() > MAX_ON_DEMAND_PREVIEW_BYTES {
            return Ok(None);
        }
        let mut bytes = Vec::with_capacity(meta.len().min(MAX_ON_DEMAND_PREVIEW_BYTES) as usize);
        std::io::Read::read_to_end(
            &mut std::io::Read::take(file, MAX_ON_DEMAND_PREVIEW_BYTES + 1),
            &mut bytes,
        )?;
        if bytes.len() as u64 > MAX_ON_DEMAND_PREVIEW_BYTES {
            return Ok(None);
        }
        let (sidecar_name, sidecar_mime) = if thread_id.is_none() {
            let meta_path = self
                .staged_dir()
                .join(format!("{attachment_id}{META_SUFFIX}"));
            fs::read(&meta_path)
                .ok()
                .and_then(|raw| serde_json::from_slice::<super::staging::StagedSidecar>(&raw).ok())
                .map(|meta| (meta.file_name, Some(meta.mime_type)))
                .unwrap_or_else(|| (attachment_id.to_string(), None))
        } else {
            (attachment_id.to_string(), None)
        };
        let mime = detect_mime_type(&sidecar_name, sidecar_mime.as_deref(), &bytes);
        if !is_previewable_attachment_mime(&mime) {
            return Ok(None);
        }
        Ok(Some(format!(
            "data:{mime};base64,{}",
            encode_base64(&bytes)
        )))
    }

    /// Permanently removes a thread's claimed attachment directory (`attachments/<thread_id>/`),
    /// and evicts its per-thread staging semaphore entry.
    pub(crate) fn delete_thread_dir(&self, thread_id: Uuid) {
        let dir = self.thread_dir(thread_id);
        let _ = fs::remove_dir_all(&dir);
        let key = thread_id.to_string();
        let mut map = self.scope_semaphores.lock().expect("lock poisoned");
        map.remove(&key);
    }

    /// Sweeps expired `.part` fragments (> `part_ttl`) and unclaimed staged files (> `staged_ttl`).
    pub(crate) fn sweep_expired(
        &self,
        part_ttl: Duration,
        staged_ttl: Duration,
    ) -> Result<AttachmentSweepReport, RuntimeError> {
        let staged_dir = self.staged_dir();
        let Ok(entries) = fs::read_dir(&staged_dir) else {
            return Ok(AttachmentSweepReport::default());
        };
        let active_in_flight: std::collections::HashSet<String> = self
            .in_flight
            .lock()
            .expect("lock poisoned")
            .keys()
            .cloned()
            .collect();
        let now = SystemTime::now();
        let mut report = AttachmentSweepReport::default();

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if let Some(stem) = name.strip_suffix(META_SUFFIX) {
                // Remove orphaned sidecars whose backing staged file is already gone.
                if !active_in_flight.contains(stem) && !staged_dir.join(stem).exists() {
                    remove_if_exists(&path);
                }
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified = meta.modified().unwrap_or(now);
            let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
            if let Some(stem) = name.strip_suffix(".part") {
                if !active_in_flight.contains(stem) && age >= part_ttl && remove_if_exists(&path) {
                    report.removed_parts += 1;
                }
            } else if name.starts_with("pending-")
                && !active_in_flight.contains(name)
                && age >= staged_ttl
                && remove_if_exists(&path)
            {
                remove_if_exists(&staged_dir.join(format!("{name}{META_SUFFIX}")));
                report.removed_staged += 1;
            }
        }

        Ok(report)
    }
}

/// Drops idle unreferenced per-scope semaphores from `map` to keep session memory bounded.
fn prune_idle_semaphores_locked(map: &mut HashMap<String, Arc<Semaphore>>) {
    map.retain(|_, sem| {
        Arc::strong_count(sem) > 1 || sem.available_permits() < MAX_STAGING_CONCURRENCY_PER_SCOPE
    });
}

/// Removes a file path silently if it exists, returning `true` when deletion succeeded.
pub(super) fn remove_if_exists(path: &Path) -> bool {
    fs::remove_file(path).is_ok()
}
