//! Antigravity per-instance profile isolation, short per-run temp directories (Windows MAX_PATH
//! guard), user skills directory linking, persisted runtime modes, and model catalog disk cache.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_platform::fs_atomic;
use pamu_provider_api::{
    AntigravityAuthMethod, ProviderCatalog, ProviderConfig, ProviderLaunchSpec,
    ResolvedProviderLaunch, util,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::discovery::current_home_dir;

/// Maximum byte size accepted when reading per-profile JSON files (`settings.json`, `runtime-modes.json`).
const MAX_PROFILE_JSON_BYTES: u64 = 256 * 1024;

/// Maximum byte size accepted when reading `<profile_dir>/model-catalog-cache.json`.
const MAX_MODEL_CATALOG_CACHE_BYTES: u64 = 4 * 1024 * 1024;

/// Process-wide mutex serializing read-modify-write JSON updates across Antigravity profile and cache files.
static ANTIGRAVITY_FILE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Executes a read-modify-write file operation while holding the Antigravity in-process file lock.
pub(crate) fn with_file_lock<T>(operation: impl FnOnce() -> T) -> T {
    let _guard = ANTIGRAVITY_FILE_LOCK
        .lock()
        .expect("antigravity file lock poisoned");
    operation()
}

/// Reads and parses a bounded regular JSON file without loading unbounded content into memory.
pub(crate) fn read_json_file_bounded(path: &Path, max_bytes: u64) -> Option<Value> {
    let bytes = fs_atomic::read_bounded_regular_file(path, max_bytes).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Atomically writes pretty-printed JSON to `path` via `pamu_platform::fs_atomic::write_bytes_atomic`.
pub(crate) fn write_json_file_atomic(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|err| err.to_string())?;
    fs_atomic::write_bytes_atomic(path, &bytes)
        .map_err(|err| format!("Failed to write cache file: {err}"))
}

/// Registry of currently active per-run temp directories so concurrent instances never sweep each other.
static ACTIVE_RUN_TEMPS: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// Known OAuth credential filenames written by `agy` under an isolated `--gemini-dir` profile.
pub(crate) const ANTIGRAVITY_OAUTH_CREDENTIAL_FILES: &[&str] = &[
    "oauth_creds.json",
    "google_accounts.json",
    "credentials.json",
    "antigravity_auth.json",
    "auth.json",
    "token.json",
];

/// RAII guard owning one short per-run temporary directory (`<data_dir>/antigravity-tmp/<hash>/run-<id>`).
/// Removes its directory on drop to prevent PyInstaller temporary unpack accumulation.
#[derive(Debug)]
pub struct RunTempGuard {
    path: PathBuf,
    cleaned: bool,
}

/// Removes `path` from the active run-temp registry, failing fast on lock poison unless unwinding.
pub(crate) fn remove_active_run_temp(registry: &Mutex<HashSet<PathBuf>>, path: &Path) {
    match registry.lock() {
        Ok(mut active) => {
            active.remove(path);
        }
        // Avoid double-panicking if the process is already unwinding; non-unwinding poison fails fast.
        Err(_) if std::thread::panicking() => {
            log::warn!("antigravity active run temp lock poisoned during unwind");
        }
        Err(_) => panic!("antigravity active run temp lock poisoned"),
    }
}

/// Snapshots currently active run-temp paths, failing fast on lock poison instead of sweeping live dirs.
pub(crate) fn snapshot_active_run_temps(registry: &Mutex<HashSet<PathBuf>>) -> HashSet<PathBuf> {
    registry
        .lock()
        .expect("antigravity active run temp lock poisoned")
        .clone()
}

impl RunTempGuard {
    /// Creates a fresh short per-run temp directory under `<data_dir>/antigravity-tmp/<hash12>/run-<id8>`.
    pub fn create(data_dir: Option<&Path>, scope_key: &str) -> Result<Self, String> {
        let base = antigravity_tmp_root(data_dir);
        let short_hash = &util::sha256_hex(scope_key.as_bytes())[..12];
        let short_run = &Uuid::new_v4().simple().to_string()[..8];
        let path = base.join(short_hash).join(format!("run-{short_run}"));
        fs::create_dir_all(&path)
            .map_err(|err| format!("Failed to create Antigravity run temp directory: {err}"))?;
        ACTIVE_RUN_TEMPS
            .lock()
            .expect("antigravity active run temp lock poisoned")
            .insert(path.clone());
        Ok(Self {
            path,
            cleaned: false,
        })
    }

    /// Returns the path of this run's temporary directory.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Removes the temp directory on Tokio's blocking pool so async callers never stall runtime workers.
    pub async fn cleanup_async(mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        let path = self.path.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = fs::remove_dir_all(&path);
            remove_active_run_temp(&ACTIVE_RUN_TEMPS, &path);
        })
        .await;
    }
}

impl Drop for RunTempGuard {
    fn drop(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        remove_active_run_temp(&ACTIVE_RUN_TEMPS, &self.path);
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Returns the base directory holding short per-run Antigravity temporary directories.
pub fn antigravity_tmp_root(data_dir: Option<&Path>) -> PathBuf {
    match data_dir {
        Some(dir) => dir.join("antigravity-tmp"),
        None => std::env::temp_dir().join("pamu-agy-tmp"),
    }
}

/// Sweeps orphaned `run-*` temporary directories left behind by crashed runs while skipping active runs.
pub fn sweep_stale_run_temp_dirs(data_dir: &Path) -> usize {
    let root = antigravity_tmp_root(Some(data_dir));
    let Ok(buckets) = fs::read_dir(&root) else {
        return 0;
    };
    let active_snapshot = snapshot_active_run_temps(&ACTIVE_RUN_TEMPS);
    let mut removed = 0usize;
    for bucket in buckets.flatten() {
        let bucket_path = bucket.path();
        if !bucket_path.is_dir() {
            continue;
        }
        let Ok(runs) = fs::read_dir(&bucket_path) else {
            continue;
        };
        for entry in runs.flatten() {
            let run_path = entry.path();
            let is_run_dir = run_path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("run-"));
            if !is_run_dir || active_snapshot.contains(&run_path) {
                continue;
            }
            if fs::remove_dir_all(&run_path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// Returns the stable kebab-case identifier of an `AntigravityAuthMethod` for persistence keys.
pub fn auth_method_key(method: AntigravityAuthMethod) -> &'static str {
    match method {
        AntigravityAuthMethod::OauthPersonal => "oauth-personal",
        AntigravityAuthMethod::OauthBusiness => "oauth-business",
        AntigravityAuthMethod::GeminiApiKey => "gemini-api-key",
        AntigravityAuthMethod::AgentPlatform => "agent-platform",
    }
}

/// Extracts the configured `AntigravityAuthMethod`, defaulting to `OauthPersonal`.
pub fn configured_auth_method(spec: &ProviderLaunchSpec) -> AntigravityAuthMethod {
    match &spec.provider_config {
        Some(ProviderConfig::Antigravity(cfg)) => cfg.auth_method,
        _ => AntigravityAuthMethod::OauthPersonal,
    }
}

/// Computes the deterministic per-instance isolated profile directory (`<data_dir>/providers/antigravity/<sha256>`).
pub fn resolve_profile_dir(launch: &ResolvedProviderLaunch) -> PathBuf {
    let digest = util::sha256_hex(launch.effective_instance_id().as_bytes());
    match launch.runtime.data_dir.as_deref() {
        Some(data_dir) => data_dir.join("providers").join("antigravity").join(digest),
        None => std::env::temp_dir()
            .join("pamu-antigravity-profiles")
            .join(digest),
    }
}

/// Ensures the per-instance profile directory exists, links shared user `~/.gemini/skills`,
/// and writes enterprise GCP settings into `settings.json` when using `oauth-business`.
pub fn prepare_profile_dir(launch: &ResolvedProviderLaunch) -> Result<PathBuf, String> {
    let profile_dir = resolve_profile_dir(launch);
    fs::create_dir_all(&profile_dir)
        .map_err(|err| format!("Failed to create Antigravity profile directory: {err}"))?;

    if let Some(home) = current_home_dir() {
        let user_skills = home.join(".gemini").join("skills");
        let _ = link_user_skills_into_profile(&user_skills, &profile_dir);
        let agy_global_skills = home.join(".gemini").join("antigravity").join("skills");
        let _ = link_antigravity_global_skills_into_profile(&agy_global_skills, &profile_dir);
    }

    if let Some(ProviderConfig::Antigravity(cfg)) = &launch.spec.provider_config
        && cfg.auth_method == AntigravityAuthMethod::OauthBusiness
    {
        write_business_profile_settings(
            &profile_dir,
            cfg.gcp_project.as_deref(),
            cfg.gcp_location.as_deref(),
        )?;
    }

    Ok(profile_dir)
}

/// Links `user_skills_dir` into `<profile_dir>/skills` via Windows junction or Unix symlink (best-effort).
pub fn link_user_skills_into_profile(
    user_skills_dir: &Path,
    profile_dir: &Path,
) -> Result<(), String> {
    if !user_skills_dir.is_dir() {
        return Ok(());
    }
    let link = profile_dir.join("skills");
    pamu_platform::paths::ensure_dir_link(&link, user_skills_dir)
}

/// Links user global `~/.gemini/antigravity/skills` into `<profile_dir>/antigravity/skills`
/// so isolated Antigravity profiles coexist with global Antigravity skills (best-effort).
pub fn link_antigravity_global_skills_into_profile(
    global_skills_dir: &Path,
    profile_dir: &Path,
) -> Result<(), String> {
    if !global_skills_dir.is_dir() {
        return Ok(());
    }
    let parent = profile_dir.join("antigravity");
    fs::create_dir_all(&parent)
        .map_err(|err| format!("Failed to create Antigravity profile skills directory: {err}"))?;
    let link = parent.join("skills");
    pamu_platform::paths::ensure_dir_link(&link, global_skills_dir)
}

/// Persists `oauth-business` GCP project and location fields into `<profile_dir>/settings.json`
/// while preserving any unrelated settings written by `agy`.
fn write_business_profile_settings(
    profile_dir: &Path,
    gcp_project: Option<&str>,
    gcp_location: Option<&str>,
) -> Result<(), String> {
    let settings_path = profile_dir.join("settings.json");
    with_file_lock(|| {
        let mut root = read_json_file_bounded(&settings_path, MAX_PROFILE_JSON_BYTES)
            .and_then(|val| val.as_object().cloned())
            .unwrap_or_default();

        if let Some(project) = gcp_project.map(str::trim).filter(|s| !s.is_empty()) {
            root.insert("gcpProject".into(), Value::String(project.to_string()));
        }
        if let Some(location) = gcp_location.map(str::trim).filter(|s| !s.is_empty()) {
            root.insert("gcpLocation".into(), Value::String(location.to_string()));
        }

        write_json_file_atomic(&settings_path, &Value::Object(root))
    })
}

/// Persists observed ACP session mode IDs keyed by `auth_method` in `<profile_dir>/runtime-modes.json`.
pub fn save_runtime_modes(
    profile_dir: &Path,
    auth_method: AntigravityAuthMethod,
    mode_ids: &[String],
) -> Result<(), String> {
    if mode_ids.is_empty() {
        return Ok(());
    }
    let path = profile_dir.join("runtime-modes.json");
    with_file_lock(|| {
        let mut root = read_json_file_bounded(&path, MAX_PROFILE_JSON_BYTES)
            .and_then(|val| val.as_object().cloned())
            .unwrap_or_default();

        let mut deduped = Vec::new();
        for mode in mode_ids {
            let trimmed = mode.trim();
            if !trimmed.is_empty() && !deduped.iter().any(|existing: &String| existing == trimmed) {
                deduped.push(trimmed.to_string());
            }
        }
        root.insert(
            auth_method_key(auth_method).to_string(),
            Value::Array(deduped.into_iter().map(Value::String).collect()),
        );
        write_json_file_atomic(&path, &Value::Object(root))
    })
}

/// Loads remembered ACP session mode IDs for `auth_method` from `<profile_dir>/runtime-modes.json`.
pub fn load_runtime_modes(profile_dir: &Path, auth_method: AntigravityAuthMethod) -> Vec<String> {
    let path = profile_dir.join("runtime-modes.json");
    let Some(Value::Object(root)) = read_json_file_bounded(&path, MAX_PROFILE_JSON_BYTES) else {
        return Vec::new();
    };
    root.get(auth_method_key(auth_method))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Persists a probed Antigravity catalog (including per-model effort levels) to `<profile_dir>/model-catalog-cache.json`.
/// Never overwrites an existing cache with an empty model list.
pub fn save_model_catalog_cache(
    profile_dir: &Path,
    auth_method: AntigravityAuthMethod,
    catalog: &ProviderCatalog,
) -> Result<(), String> {
    if catalog.models.is_empty() {
        return Ok(());
    }
    let path = profile_dir.join("model-catalog-cache.json");
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let payload = json!({
        "authMethod": auth_method_key(auth_method),
        "fetchedAtMs": now_ms,
        "catalog": catalog,
    });
    with_file_lock(|| write_json_file_atomic(&path, &payload))
}

/// Merges a newly observed session catalog onto any existing disk cache without losing previously
/// probed per-model `effort_levels`, slash commands, or wiping cached models with an empty list.
/// When `active_model_id` is known, only that model accepts the live effort snapshot; every other
/// model keeps its cached `effort_levels` and `default_effort` verbatim (including empty `[]`).
pub(crate) fn merge_observed_catalog_with_cache(
    existing: Option<ProviderCatalog>,
    observed: &ProviderCatalog,
    active_model_id: Option<&str>,
) -> Option<ProviderCatalog> {
    let models = if observed.models.is_empty() {
        existing
            .as_ref()
            .map(|cached| cached.models.clone())
            .unwrap_or_default()
    } else {
        let prior_models = existing
            .as_ref()
            .map(|cached| cached.models.as_slice())
            .unwrap_or(&[]);
        observed
            .models
            .iter()
            .cloned()
            .map(|mut model| {
                let is_active = active_model_id
                    .is_some_and(|active_id| active_id.eq_ignore_ascii_case(&model.id));
                if !is_active
                    && let Some(prev) = prior_models
                        .iter()
                        .find(|candidate| candidate.id.eq_ignore_ascii_case(&model.id))
                {
                    model.effort_levels = prev.effort_levels.clone();
                    model.default_effort = prev.default_effort.clone();
                }
                model
            })
            .collect()
    };

    if models.is_empty() {
        return None;
    }

    let slash_commands = if observed.slash_commands.is_empty() {
        existing
            .map(|cached| cached.slash_commands)
            .unwrap_or_default()
    } else {
        observed.slash_commands.clone()
    };
    Some(ProviderCatalog {
        models,
        slash_commands,
    })
}

/// Loads a cached Antigravity model catalog when it matches `auth_method`.
pub fn load_model_catalog_cache(
    profile_dir: &Path,
    auth_method: AntigravityAuthMethod,
) -> Option<ProviderCatalog> {
    let path = profile_dir.join("model-catalog-cache.json");
    let value = read_json_file_bounded(&path, MAX_MODEL_CATALOG_CACHE_BYTES)?;
    if value.get("authMethod").and_then(Value::as_str) != Some(auth_method_key(auth_method)) {
        return None;
    }
    serde_json::from_value::<ProviderCatalog>(value.get("catalog")?.clone()).ok()
}

/// Removes the persisted Antigravity model catalog cache inside `profile_dir`.
pub fn invalidate_model_catalog_cache(profile_dir: &Path) {
    with_file_lock(|| {
        let _ = fs::remove_file(profile_dir.join("model-catalog-cache.json"));
    });
}

/// Deletes known OAuth credential files inside `profile_dir` during logout and returns count removed.
pub fn clear_oauth_credentials(profile_dir: &Path) -> usize {
    let mut removed = 0usize;
    for filename in ANTIGRAVITY_OAUTH_CREDENTIAL_FILES {
        let candidate = profile_dir.join(filename);
        if candidate.is_file() && fs::remove_file(&candidate).is_ok() {
            removed += 1;
        }
    }
    removed
}
