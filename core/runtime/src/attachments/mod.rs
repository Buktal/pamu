//! Managed two-phase turn attachment store (`attachments/staged/` and `attachments/<thread_id>/`).
//! Enforces count (8), total size (50 MiB), per-scope staging concurrency (2) with bounded tracked scopes (64),
//! cancellation cleanup, single transient I/O retry, atomic claim/rollback, lightweight previews, quota byte accounting,
//! and startup/periodic expiration sweeps (1h `.part` / 24h unclaimed staged files).

mod claim;
pub(crate) mod encoding;
mod service;
mod staging;
mod types;

#[cfg(test)]
mod tests;

use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, SystemTime},
};

use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::RuntimeError;

pub use self::service::{AttachmentGateFuture, AttachmentService, AttachmentWriteGate};
pub use self::types::{AttachmentSweepReport, StageAttachmentInput, StagedAttachment};

use self::encoding::{
    detect_mime_type, encode_base64, is_native_inline_image, is_safe_attachment_id,
};

/// Maximum number of attachments permitted in a single turn submission.
pub const MAX_TURN_ATTACHMENTS: usize = 8;

/// Maximum combined attachment byte size permitted in a single turn submission (50 MiB).
pub const MAX_TURN_ATTACHMENTS_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// UTF-8 byte threshold at which pasted plain text automatically converts to a `.txt` attachment (15 KiB).
pub const OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES: usize = 15 * 1024;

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

/// Maximum image file size served by on-demand `read_preview` IPC (10 MiB).
const MAX_ON_DEMAND_PREVIEW_BYTES: u64 = 10 * 1024 * 1024;

/// Subdirectory under `<db_parent>/attachments/` holding pending staged uploads and `.part` fragments.
const STAGED_DIR_NAME: &str = "staged";

/// Suffix for lightweight JSON sidecar metadata accompanying each committed staged file.
pub(super) const META_SUFFIX: &str = ".meta.json";

/// Manages two-phase attachment staging, cancellation, claiming, rollback, previews, and O(1) quota byte accounting.
#[derive(Clone)]
pub(crate) struct AttachmentManager {
    root_dir: PathBuf,
    pub(super) scope_semaphores: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
    pub(super) in_flight: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    claimed_bytes_total: Arc<AtomicU64>,
    claimed_bytes_by_dir: Arc<Mutex<HashMap<String, u64>>>,
}

impl AttachmentManager {
    /// Derives `<db_parent>/attachments/` as the managed attachment root and seeds incremental claimed-byte accounting once.
    pub(crate) fn for_database(database_path: &Path) -> Self {
        let root_dir = database_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .join("attachments");
        let (total_bytes, per_dir) = scan_claimed_bytes(&root_dir);
        Self {
            root_dir,
            scope_semaphores: Arc::new(Mutex::new(HashMap::new())),
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            claimed_bytes_total: Arc::new(AtomicU64::new(total_bytes)),
            claimed_bytes_by_dir: Arc::new(Mutex::new(per_dir)),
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
        let mut map = self
            .scope_semaphores
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.len() >= MAX_TRACKED_STAGING_SCOPES && !map.contains_key(scope_key) {
            prune_idle_semaphores_locked(&mut map);
        }
        map.entry(scope_key.to_string())
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_STAGING_CONCURRENCY_PER_SCOPE)))
            .clone()
    }

    /// Prunes idle scope semaphores if the tracked map exceeds `MAX_TRACKED_STAGING_SCOPES`.
    pub(super) fn prune_idle_scope_semaphores(&self) {
        let mut map = self
            .scope_semaphores
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.len() > MAX_TRACKED_STAGING_SCOPES {
            prune_idle_semaphores_locked(&mut map);
        }
    }

    /// Registers an in-flight cancellation flag for `staged_id`, replacing any prior stale handle.
    pub(super) fn register_in_flight(&self, staged_id: &str) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut map = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.insert(staged_id.to_string(), cancel.clone());
        cancel
    }

    /// Removes the in-flight cancellation flag once staging finishes or aborts.
    pub(super) fn clear_in_flight(&self, staged_id: &str) {
        let mut map = self
            .in_flight
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.remove(staged_id);
    }

    /// Reads an image preview as a `data:<mime>;base64,...` URL from either a claimed thread file or `staged/`.
    pub(crate) fn read_preview(
        &self,
        thread_id: Option<Uuid>,
        attachment_id: &str,
    ) -> Result<Option<String>, RuntimeError> {
        if !is_safe_attachment_id(attachment_id) {
            return Err(RuntimeError::Attachment(
                crate::error::AttachmentError::Invalid("无效的附件标识符".into()),
            ));
        }
        let path = match thread_id {
            Some(tid) => self.thread_dir(tid).join(attachment_id),
            None => self.staged_dir().join(attachment_id),
        };
        let meta = match fs::metadata(&path) {
            Ok(meta) if meta.is_file() => meta,
            Ok(_) => return Ok(None),
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(RuntimeError::Storage(crate::error::StorageError::Io(err))),
        };
        if meta.len() > MAX_ON_DEMAND_PREVIEW_BYTES {
            return Ok(None);
        }
        let bytes = fs::read(&path)?;
        let mime = detect_mime_type(attachment_id, None, &bytes);
        if !is_native_inline_image(&mime) {
            return Ok(None);
        }
        Ok(Some(format!(
            "data:{mime};base64,{}",
            encode_base64(&bytes)
        )))
    }

    /// Returns cached disk bytes of all claimed attachments across `attachments/<thread_id>/` in O(1) without filesystem I/O.
    pub(crate) fn claimed_bytes(&self) -> u64 {
        self.claimed_bytes_total.load(Ordering::Acquire)
    }

    /// Adds newly claimed attachment bytes for `thread_id` into the incremental quota accounting cache.
    pub(super) fn add_claimed_bytes(&self, thread_id: Uuid, bytes: u64) {
        if bytes == 0 {
            return;
        }
        let mut by_dir = self
            .claimed_bytes_by_dir
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = by_dir.entry(thread_id.to_string()).or_insert(0);
        *entry = entry.saturating_add(bytes);
        let next_total = self
            .claimed_bytes_total
            .load(Ordering::Relaxed)
            .saturating_add(bytes);
        self.claimed_bytes_total
            .store(next_total, Ordering::Release);
    }

    /// Subtracts rolled-back attachment bytes for `thread_id` from the incremental quota accounting cache.
    pub(super) fn subtract_claimed_bytes(&self, thread_id: Uuid, bytes: u64) {
        if bytes == 0 {
            return;
        }
        let key = thread_id.to_string();
        let mut by_dir = self
            .claimed_bytes_by_dir
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous = by_dir.get(&key).copied().unwrap_or(0);
        let actual_removed = previous.min(bytes);
        let remaining = previous - actual_removed;
        if remaining == 0 {
            by_dir.remove(&key);
        } else {
            by_dir.insert(key, remaining);
        }
        let next_total = self
            .claimed_bytes_total
            .load(Ordering::Relaxed)
            .saturating_sub(actual_removed);
        self.claimed_bytes_total
            .store(next_total, Ordering::Release);
    }

    /// Permanently removes a thread's claimed attachment directory (`attachments/<thread_id>/`),
    /// updates incremental claimed-byte accounting, and evicts its per-thread staging semaphore entry.
    pub(crate) fn delete_thread_dir(&self, thread_id: Uuid) {
        let dir = self.thread_dir(thread_id);
        let removed_all = if dir.exists() {
            fs::remove_dir_all(&dir).is_ok() || !dir.exists()
        } else {
            true
        };
        let key = thread_id.to_string();
        {
            let mut by_dir = self
                .claimed_bytes_by_dir
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let previous = by_dir.remove(&key).unwrap_or(0);
            let remaining = if removed_all { 0 } else { sum_dir_bytes(&dir) };
            if remaining > 0 {
                by_dir.insert(key.clone(), remaining);
            }
            let current_total = self.claimed_bytes_total.load(Ordering::Relaxed);
            let next_total = current_total
                .saturating_sub(previous)
                .saturating_add(remaining);
            self.claimed_bytes_total
                .store(next_total, Ordering::Release);
        }
        let mut map = self
            .scope_semaphores
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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
        let now = SystemTime::now();
        let mut report = AttachmentSweepReport::default();

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.ends_with(META_SUFFIX) {
                // Remove orphaned sidecars whose backing staged file is already gone.
                let stem = name.trim_end_matches(META_SUFFIX);
                if !staged_dir.join(stem).exists() {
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
            if name.ends_with(".part") {
                if age >= part_ttl {
                    remove_if_exists(&path);
                    report.removed_parts += 1;
                }
            } else if name.starts_with("pending-") && age >= staged_ttl {
                remove_if_exists(&path);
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

/// Scans `attachments/<thread_id>/` once on initialization, excluding `staged/`, to seed incremental byte totals.
fn scan_claimed_bytes(root_dir: &Path) -> (u64, HashMap<String, u64>) {
    let Ok(entries) = fs::read_dir(root_dir) else {
        return (0, HashMap::new());
    };
    let mut total = 0u64;
    let mut per_dir = HashMap::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name == STAGED_DIR_NAME {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            let dir_bytes = sum_dir_bytes(&entry.path());
            if dir_bytes > 0 {
                total = total.saturating_add(dir_bytes);
                per_dir.insert(name.to_string_lossy().into_owned(), dir_bytes);
            }
        }
    }
    (total, per_dir)
}

/// Recursively sums regular file sizes inside `dir`, skipping symlinks and unreadable entries.
fn sum_dir_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut sum = 0u64;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_file() {
            if let Ok(meta) = entry.metadata() {
                sum = sum.saturating_add(meta.len());
            }
        } else if file_type.is_dir() {
            sum = sum.saturating_add(sum_dir_bytes(&entry.path()));
        }
    }
    sum
}

/// Removes a file path silently if it exists.
pub(super) fn remove_if_exists(path: &Path) {
    let _ = fs::remove_file(path);
}
