//! Platform-accurate directory identity capture, watch-handle reconciliation, and replacement
//! boundary validation for `WorkspaceDirectoryWatcher`.
//! On Windows, reads `(volume_serial, file_index)` via `GetFileInformationByHandle` on a
//! `FILE_FLAG_BACKUP_SEMANTICS` directory handle so rapid delete+recreate cycles defeat NTFS
//! creation-time tunneling; on Unix, compares `(dev, ino)`.

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use pamu_provider_api::util::is_within_canonical_root;

use super::validate::contains_git_metadata_relative;

/// Shared lookup table mapping normalized canonical directory keys to POSIX relative directory strings.
pub(super) type SharedWatchedMap = Arc<Mutex<HashMap<String, String>>>;

/// Platform-specific filesystem identity of a watched directory for rename/replacement detection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct DirIdentity {
    #[cfg(unix)]
    pub(super) dev: u64,
    #[cfg(unix)]
    pub(super) ino: u64,
    #[cfg(windows)]
    pub(super) volume_serial: Option<u32>,
    #[cfg(windows)]
    pub(super) file_index: Option<u64>,
    #[cfg(windows)]
    creation_time: u64,
    is_dir: bool,
}

#[cfg(windows)]
mod windows_identity {
    //! Minimal Win32 `GetFileInformationByHandle` FFI to read accurate NTFS/ReFS volume serial
    //! and 64-bit file index (including sequence number) without adding external crates.

    use std::{
        ffi::c_void,
        fs::OpenOptions,
        os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
        path::Path,
    };

    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const FILE_SHARE_ALL: u32 = 0x0000_0001 | 0x0000_0002 | 0x0000_0004;

    /// Win32 `FILETIME` layout.
    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    /// Win32 `BY_HANDLE_FILE_INFORMATION` layout.
    #[repr(C)]
    #[derive(Default)]
    struct ByHandleFileInformation {
        dw_file_attributes: u32,
        ft_creation_time: FileTime,
        ft_last_access_time: FileTime,
        ft_last_write_time: FileTime,
        dw_volume_serial_number: u32,
        n_file_size_high: u32,
        n_file_size_low: u32,
        n_number_of_links: u32,
        n_file_index_high: u32,
        n_file_index_low: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(
            h_file: *mut c_void,
            lp_file_information: *mut ByHandleFileInformation,
        ) -> i32;
    }

    /// Reads `(dwVolumeSerialNumber, file_index)` for an existing directory handle via Win32 FFI.
    pub(super) fn read_volume_and_file_index(path: &Path) -> Option<(u32, u64)> {
        let handle = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_ALL)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .ok()?;
        let mut info = ByHandleFileInformation::default();
        // SAFETY: `handle.as_raw_handle()` is a valid open directory handle for the duration of this call,
        // and `&mut info` is a valid, properly aligned writable `BY_HANDLE_FILE_INFORMATION` buffer.
        let ok = unsafe { GetFileInformationByHandle(handle.as_raw_handle(), &mut info) };
        if ok == 0 {
            return None;
        }
        let file_index = ((info.n_file_index_high as u64) << 32) | (info.n_file_index_low as u64);
        Some((info.dw_volume_serial_number, file_index))
    }
}

/// Captures the live filesystem identity of `path` (following symlinks to match `notify`'s bound target).
pub(super) fn capture_dir_identity(path: &Path) -> Option<DirIdentity> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(DirIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
            is_dir: true,
        })
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        let (volume_serial, file_index) = match windows_identity::read_volume_and_file_index(path) {
            Some((serial, index)) => (Some(serial), Some(index)),
            None => (None, None),
        };
        Some(DirIdentity {
            volume_serial,
            file_index,
            creation_time: meta.creation_time(),
            is_dir: true,
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        Some(DirIdentity { is_dir: true })
    }
}

/// Verifies a recreated replacement directory still resolves strictly inside `canonical_root` without `.git`.
pub(super) fn is_valid_replacement_dir(canonical_root: &Path, path: &Path) -> bool {
    let Ok(resolved) = dunce::canonicalize(path) else {
        return false;
    };
    resolved.is_dir()
        && is_within_canonical_root(canonical_root, &resolved)
        && !contains_git_metadata_relative(canonical_root, &resolved)
}

/// Produces a stable platform-normalized comparison key for matching `notify` event paths against watched directories.
pub(super) fn normalize_watch_key(path: &Path) -> String {
    let simplified = dunce::simplified(path);
    let raw = simplified.to_string_lossy();
    let trimmed = raw.trim_end_matches(['/', '\\']);
    #[cfg(windows)]
    {
        trimmed.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

/// Metadata retained per watched canonical directory path.
#[derive(Clone, Debug)]
struct WatchedDirRecord {
    relative_dir: String,
    identity: DirIdentity,
}

/// Mutable watch handle state shared between `ActiveWatchSession::sync_paths` and rename-invalidation flushes.
pub(super) struct WatchHandleState {
    canonical_root: PathBuf,
    watched_paths: HashMap<PathBuf, WatchedDirRecord>,
    lookup_by_key: SharedWatchedMap,
    watcher: RecommendedWatcher,
}

impl WatchHandleState {
    /// Creates an empty watch-handle state bound to `canonical_root` and `watcher`.
    pub(super) fn new(
        canonical_root: PathBuf,
        lookup_by_key: SharedWatchedMap,
        watcher: RecommendedWatcher,
    ) -> Self {
        Self {
            canonical_root,
            watched_paths: HashMap::new(),
            lookup_by_key,
            watcher,
        }
    }

    /// Reconciles registered non-recursive OS watches against `desired` canonical paths.
    pub(super) fn sync_paths(&mut self, desired: HashMap<PathBuf, String>) -> usize {
        let to_remove: Vec<PathBuf> = self
            .watched_paths
            .keys()
            .filter(|path| !desired.contains_key(*path))
            .cloned()
            .collect();
        for old_path in to_remove {
            let _ = self.watcher.unwatch(&old_path);
            self.watched_paths.remove(&old_path);
        }

        for (new_path, relative_dir) in desired {
            if self.watched_paths.contains_key(&new_path) {
                continue;
            }
            let Some(identity) = capture_dir_identity(&new_path) else {
                continue;
            };
            if self
                .watcher
                .watch(&new_path, RecursiveMode::NonRecursive)
                .is_ok()
            {
                self.watched_paths.insert(
                    new_path,
                    WatchedDirRecord {
                        relative_dir,
                        identity,
                    },
                );
            }
        }

        self.rebuild_lookup_map();
        self.watched_paths.len()
    }

    /// Re-verifies directory identities after rename/remove events, dropping stale handles or re-watching
    /// valid replacement directories, and returns every relative directory whose identity changed.
    pub(super) fn reconcile_renamed_identities(
        &mut self,
        rename_dirs: &BTreeSet<String>,
        verify_all: bool,
    ) -> Vec<String> {
        let candidates: Vec<(PathBuf, WatchedDirRecord)> = self
            .watched_paths
            .iter()
            .filter(|(_, record)| verify_all || rename_dirs.contains(&record.relative_dir))
            .map(|(path, record)| (path.clone(), record.clone()))
            .collect();

        let mut invalidated = Vec::new();
        let mut mutated = false;

        for (path, record) in candidates {
            let current = capture_dir_identity(&path);
            if current == Some(record.identity) {
                continue;
            }
            // Directory was moved, removed, or replaced at the same path: release the stale OS handle first.
            let _ = self.watcher.unwatch(&path);
            invalidated.push(record.relative_dir.clone());
            mutated = true;

            if let Some(new_identity) = current
                && is_valid_replacement_dir(&self.canonical_root, &path)
                && self
                    .watcher
                    .watch(&path, RecursiveMode::NonRecursive)
                    .is_ok()
            {
                self.watched_paths.insert(
                    path,
                    WatchedDirRecord {
                        relative_dir: record.relative_dir,
                        identity: new_identity,
                    },
                );
            } else {
                self.watched_paths.remove(&path);
            }
        }

        if mutated {
            self.rebuild_lookup_map();
        }
        invalidated
    }

    /// Releases every active OS watch handle held by this session.
    pub(super) fn unwatch_all(&mut self) {
        for path in self.watched_paths.keys() {
            let _ = self.watcher.unwatch(path);
        }
        self.watched_paths.clear();
        self.rebuild_lookup_map();
    }

    /// Returns the number of currently active watched directories in this session.
    #[cfg(test)]
    pub(super) fn active_watch_count(&self) -> usize {
        self.watched_paths.len()
    }

    /// Rebuilds the normalized callback lookup table without requiring the callback to lock `WatchHandleState`.
    fn rebuild_lookup_map(&self) {
        let next_lookup: HashMap<String, String> = self
            .watched_paths
            .iter()
            .map(|(path, record)| (normalize_watch_key(path), record.relative_dir.clone()))
            .collect();
        if let Ok(mut guard) = self.lookup_by_key.lock() {
            *guard = next_lookup;
        }
    }
}
