//! Executable-fingerprint disk version cache for Google Antigravity (`agy`).
//! Keyed by `(canonical_path, file_size, mtime_nanos)` under `<data_dir>/cache/antigravity-version.json`
//! so background health checks never repeatedly spawn the ~1 GB PyInstaller single-file binary.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{Map, Value, json};

use crate::profile::{read_json_file_bounded, with_file_lock, write_json_file_atomic};

/// Upper bound on cached executable path entries stored on disk to prevent unbounded growth.
const MAX_VERSION_CACHE_ENTRIES: usize = 64;

/// Maximum byte size accepted when reading `<data_dir>/cache/antigravity-version.json`.
const MAX_VERSION_CACHE_BYTES: u64 = 256 * 1024;

/// Cache file path relative to Pamu's user data directory.
const VERSION_CACHE_REL_PATH: &str = "cache/antigravity-version.json";

/// Immutable fingerprint of one executable binary on disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecutableFingerprint {
    pub canonical_path: String,
    pub file_size: u64,
    pub mtime_nanos: u128,
}

/// Computes `(canonical_path, file_size, mtime_nanos)` for `exe_path`.
pub fn compute_fingerprint(exe_path: &Path) -> Result<ExecutableFingerprint, String> {
    let canonical = dunce::canonicalize(exe_path)
        .map_err(|err| format!("Failed to resolve Antigravity executable path: {err}"))?;
    let meta = fs::metadata(&canonical)
        .map_err(|err| format!("Failed to read Antigravity executable metadata: {err}"))?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(ExecutableFingerprint {
        canonical_path: canonical.to_string_lossy().into_owned(),
        file_size: meta.len(),
        mtime_nanos,
    })
}

/// Returns the disk cache path `<data_dir>/cache/antigravity-version.json`.
fn cache_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join(VERSION_CACHE_REL_PATH)
}

/// Looks up a cached Antigravity version matching `exe_path`'s live `(canonical_path, size, mtime_nanos)`.
pub fn lookup_cached_version(data_dir: &Path, exe_path: &Path) -> Option<String> {
    let fp = compute_fingerprint(exe_path).ok()?;
    let Value::Object(root) =
        read_json_file_bounded(&cache_file_path(data_dir), MAX_VERSION_CACHE_BYTES)?
    else {
        return None;
    };
    let entries = root.get("entries")?.as_object()?;
    let entry = entries.get(&fp.canonical_path)?.as_object()?;
    let cached_size = entry.get("fileSize")?.as_u64()?;
    let cached_mtime = entry
        .get("mtimeNanos")?
        .as_str()
        .and_then(|s| s.parse::<u128>().ok())?;
    if cached_size != fp.file_size || cached_mtime != fp.mtime_nanos {
        return None;
    }
    let version = entry.get("version")?.as_str()?.trim();
    (!version.is_empty()).then(|| version.to_string())
}

/// Stores a probed Antigravity version for `exe_path` into the bounded atomic disk cache.
pub fn store_cached_version(data_dir: &Path, exe_path: &Path, version: &str) -> Result<(), String> {
    let fp = compute_fingerprint(exe_path)?;
    let path = cache_file_path(data_dir);
    with_file_lock(|| {
        let mut entries: Map<String, Value> =
            read_json_file_bounded(&path, MAX_VERSION_CACHE_BYTES)
                .and_then(|val| val.get("entries").and_then(Value::as_object).cloned())
                .unwrap_or_default();

        let probed_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        entries.insert(
            fp.canonical_path,
            json!({
                "fileSize": fp.file_size,
                "mtimeNanos": fp.mtime_nanos.to_string(),
                "version": version.trim(),
                "probedAtMs": probed_at_ms,
            }),
        );

        // Enforce bounded entry cap by evicting the oldest `probedAtMs` entries.
        while entries.len() > MAX_VERSION_CACHE_ENTRIES {
            let oldest_key = entries
                .iter()
                .min_by_key(|(_, value)| {
                    value.get("probedAtMs").and_then(Value::as_u64).unwrap_or(0)
                })
                .map(|(k, _)| k.clone());
            let Some(key) = oldest_key else { break };
            entries.remove(&key);
        }

        write_json_file_atomic(&path, &json!({ "entries": entries }))
    })
}

/// Invalidates either one executable's entry or the entire Antigravity disk version cache.
pub fn invalidate_version_cache(data_dir: &Path, exe_path: Option<&Path>) -> Result<(), String> {
    let path = cache_file_path(data_dir);
    with_file_lock(|| {
        let Some(exe) = exe_path else {
            if path.exists() {
                let _ = fs::remove_file(&path);
            }
            return Ok(());
        };
        let Some(Value::Object(mut root)) = read_json_file_bounded(&path, MAX_VERSION_CACHE_BYTES)
        else {
            if path.exists() {
                let _ = fs::remove_file(&path);
            }
            return Ok(());
        };
        let canonical = dunce::canonicalize(exe)
            .unwrap_or_else(|_| exe.to_path_buf())
            .to_string_lossy()
            .into_owned();
        if let Some(entries) = root.get_mut("entries").and_then(Value::as_object_mut) {
            entries.remove(&canonical);
        }
        write_json_file_atomic(&path, &Value::Object(root))
    })
}
