//! Manages versioned desktop shell settings persisted in `settings.json` (schema v5).
//! Loading splits into read-only inspection and commit so startup can gate both stores before mutating disk.
//! Never stores plaintext secrets; sensitive instance and external MCP fields carry only opaque `sec_*` references.

use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::fs_atomic::rename_with_retry;

pub use pamu_agent_runtime::host_contracts::{
    CURRENT_SETTINGS_VERSION, DesktopSettings, LanguagePreference, ManagedWorktreeRootsInfo,
    ThemePreference, WindowState,
};
use pamu_agent_runtime::{
    MAX_PREVIOUS_WORKTREE_DIRS, MAX_USER_EXTERNAL_MCP_SERVERS, default_worktrees_directory,
    diagnostics::{self, UNSUPPORTED_DATA_VERSION_SUMMARY, stage},
    host_contracts::settings::default_auto_check_updates,
    is_valid_terminal_shell, is_valid_worktrees_directory, managed_worktree_roots_union,
    model::{
        MAX_PROVIDER_INSTANCES, default_builtin_instances, is_valid_instance_id,
        validate_provider_instance_config,
    },
    normalize_and_validate_worktrees_directory, normalize_identity_key,
};
use pamu_provider_api::validate_external_mcp_config;
use serde_json::{Map, Value};
use uuid::Uuid;

/// Filename for desktop shell preferences inside the Pamu user data directory.
pub const SETTINGS_FILE_NAME: &str = "settings.json";

pub(super) const CORRUPT_PREFIX: &str = "settings.json.corrupt-";
const VERSION_FIELD: &str = "version";
pub(super) const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;

/// Describes failures returned when inspecting, loading, or saving desktop settings.
/// All variants expose controlled summaries without dynamic filesystem payloads.
#[derive(Debug, PartialEq, Eq)]
pub enum SettingsError {
    UnsupportedVersion,
    InstanceLimitReached,
    ExternalMcpLimitReached,
    InvalidSettings,
    InvalidWorktreeDirectory,
    Io,
}

impl SettingsError {
    /// Maps this settings failure exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> pamu_agent_runtime::CommandFailureCode {
        match self {
            Self::UnsupportedVersion => {
                pamu_agent_runtime::CommandFailureCode::UnsupportedDataVersion
            }
            Self::InstanceLimitReached => {
                pamu_agent_runtime::CommandFailureCode::ProviderInstanceLimitReached
            }
            Self::ExternalMcpLimitReached => {
                pamu_agent_runtime::CommandFailureCode::ExternalMcpLimitReached
            }
            Self::InvalidSettings => pamu_agent_runtime::CommandFailureCode::InvalidSettings,
            Self::InvalidWorktreeDirectory => {
                pamu_agent_runtime::CommandFailureCode::InvalidWorktreeDirectory
            }
            Self::Io => pamu_agent_runtime::CommandFailureCode::SettingsIoError,
        }
    }

    /// Returns a controlled summary suitable for diagnostics and native startup prompts.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::UnsupportedVersion => UNSUPPORTED_DATA_VERSION_SUMMARY,
            Self::InstanceLimitReached => "Provider 实例数量已达上限（最多 64 个）",
            Self::ExternalMcpLimitReached => "用户级外部 MCP 数量已达上限（最多 64 个）",
            Self::InvalidSettings => "Pamu 设置内容无效",
            Self::InvalidWorktreeDirectory => "受管 Worktree 根目录无效，请使用非根目录的绝对路径",
            Self::Io => "无法读写 Pamu 设置文件",
        }
    }
}

impl From<io::Error> for SettingsError {
    /// Maps filesystem failures to the controlled I/O variant without retaining dynamic payloads.
    fn from(_error: io::Error) -> Self {
        Self::Io
    }
}

/// Result of reading `settings.json` under the configured byte limit.
/// Distinguishes missing files from oversized files so oversized input is quarantined.
enum ReadOutcome {
    Missing,
    Oversized,
    Bytes(Vec<u8>),
}

/// Outcome of validating and upgrading a raw JSON document in memory.
/// Produced without side effects so callers can gate startup before mutating disk.
enum ParsedSettings {
    Ready(DesktopSettings),
    Migrated(DesktopSettings),
    UnsupportedVersion,
    Corrupt,
}

/// Deferred action selected during read-only inspection and applied on commit.
/// Keeps migration writes and corruption quarantine out of the version-check phase.
enum PendingAction {
    Ready(DesktopSettings),
    WriteMigrated(DesktopSettings),
    QuarantineCorrupt,
}

/// Holds a read-only inspection result for `settings.json` awaiting startup commit.
/// Dropping without calling `commit` guarantees zero modifications to disk.
pub struct PendingSettings {
    path: PathBuf,
    action: PendingAction,
}

impl PendingSettings {
    /// Inspects `settings.json` without modifying disk, rejecting newer versions immediately.
    pub fn inspect(data_directory: &Path) -> Result<Self, SettingsError> {
        let path = data_directory.join(SETTINGS_FILE_NAME);
        let action = inspect_path(&path)?;
        Ok(Self { path, action })
    }

    /// Commits any pending migration write or corrupt-file quarantine and opens the live store.
    pub fn commit(self) -> Result<SettingsStore, SettingsError> {
        let settings = match self.action {
            PendingAction::Ready(settings) => settings,
            PendingAction::WriteMigrated(settings) => {
                write_atomic(&self.path, &settings)?;
                settings
            }
            PendingAction::QuarantineCorrupt => {
                quarantine_corrupt(&self.path)?;
                DesktopSettings::default()
            }
        };
        Ok(SettingsStore {
            path: self.path,
            current: Mutex::new(settings),
        })
    }
}

/// Serializes in-memory access and atomic disk persistence for `settings.json`.
/// Managed as Tauri host state for reading and updating desktop preferences.
pub struct SettingsStore {
    path: PathBuf,
    current: Mutex<DesktopSettings>,
}

impl SettingsStore {
    /// Inspects and commits `settings.json` in one step for standalone callers and tests.
    #[allow(dead_code)]
    pub fn load(data_directory: &Path) -> Result<Self, SettingsError> {
        PendingSettings::inspect(data_directory)?.commit()
    }

    /// Returns the Pamu user data directory containing `settings.json`.
    pub fn data_directory(&self) -> PathBuf {
        self.path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default()
    }

    /// Returns the resolved managed worktree root directory summary for Settings -> General.
    pub fn managed_worktree_roots_info(&self) -> ManagedWorktreeRootsInfo {
        let settings = self.current();
        let default_dir = default_worktrees_directory(&self.data_directory());
        let default_directory = default_dir.to_string_lossy().into_owned();
        let effective_directory = settings
            .worktrees_directory
            .clone()
            .unwrap_or_else(|| default_directory.clone());
        ManagedWorktreeRootsInfo {
            default_directory,
            configured_directory: settings.worktrees_directory,
            effective_directory,
            previous_directories: settings.previous_worktrees_directories,
        }
    }

    /// Returns the live deduplicated union of recognized managed worktree root directories
    /// (`[default, active?, ...previous]`).
    pub fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        let settings = self.current();
        let default_dir = default_worktrees_directory(&self.data_directory());
        managed_worktree_roots_union(
            &default_dir,
            settings.worktrees_directory.as_deref(),
            &settings.previous_worktrees_directories,
        )
    }

    /// Returns a snapshot of the current desktop settings.
    pub fn current(&self) -> DesktopSettings {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Validates an update, persists it atomically, and commits it to memory only on success.
    pub fn update(
        &self,
        mutate: impl FnOnce(&mut DesktopSettings),
    ) -> Result<DesktopSettings, SettingsError> {
        let (next, ()) = self.try_update::<(), SettingsError>(|settings| {
            mutate(settings);
            Ok(())
        })?;
        Ok(next)
    }

    /// Runs a fallible settings mutation, validates bounds/invariants, persists atomically, and commits on success.
    pub fn try_update<R, E>(
        &self,
        mutate: impl FnOnce(&mut DesktopSettings) -> Result<R, E>,
    ) -> Result<(DesktopSettings, R), E>
    where
        E: From<SettingsError>,
    {
        let mut guard = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut next = guard.clone();
        let output = mutate(&mut next)?;
        next.version = CURRENT_SETTINGS_VERSION;
        validate_settings(&next)?;
        write_atomic(&self.path, &next)?;
        *guard = next.clone();
        Ok((next, output))
    }
}

/// Reads and classifies `settings.json` without writing or renaming any files.
fn inspect_path(path: &Path) -> Result<PendingAction, SettingsError> {
    let bytes = match read_bounded(path)? {
        ReadOutcome::Missing => return Ok(PendingAction::Ready(DesktopSettings::default())),
        ReadOutcome::Oversized => return Ok(PendingAction::QuarantineCorrupt),
        ReadOutcome::Bytes(bytes) => bytes,
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(PendingAction::QuarantineCorrupt);
    };
    match parse_and_upgrade(value, CURRENT_SETTINGS_VERSION) {
        ParsedSettings::Ready(settings) => Ok(PendingAction::Ready(settings)),
        ParsedSettings::Migrated(settings) => Ok(PendingAction::WriteMigrated(settings)),
        ParsedSettings::UnsupportedVersion => Err(SettingsError::UnsupportedVersion),
        ParsedSettings::Corrupt => Ok(PendingAction::QuarantineCorrupt),
    }
}

/// Reads at most `MAX_SETTINGS_BYTES`, classifying missing and oversized files explicitly.
fn read_bounded(path: &Path) -> Result<ReadOutcome, SettingsError> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(ReadOutcome::Missing),
        Err(error) => return Err(error.into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_SETTINGS_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SETTINGS_BYTES {
        return Ok(ReadOutcome::Oversized);
    }
    Ok(ReadOutcome::Bytes(bytes))
}

/// Checks the version field before typed decoding so breaking newer schemas are never marked corrupt.
/// Pre-release versions (`1..4`) perform a clean break to v4 preserving shell preferences and seeding
/// the five built-in default instances without carrying retired 17-vendor ACP compatibility baggage.
fn parse_and_upgrade(value: Value, current_version: u32) -> ParsedSettings {
    let Some(version) = value
        .as_object()
        .and_then(|object| object.get(VERSION_FIELD))
        .and_then(Value::as_u64)
        .and_then(|raw| u32::try_from(raw).ok())
    else {
        return ParsedSettings::Corrupt;
    };
    // Unlike SQLite (where user_version 0 represents legacy v0 databases), settings.json starts at version 1.
    if version == 0 {
        return ParsedSettings::Corrupt;
    }
    if version > current_version {
        return ParsedSettings::UnsupportedVersion;
    }

    if version < current_version {
        let Some(upgraded) = upgrade_prerelease_to_v5(value) else {
            return ParsedSettings::Corrupt;
        };
        if validate_settings(&upgraded).is_err() {
            return ParsedSettings::Corrupt;
        }
        return ParsedSettings::Migrated(upgraded);
    }

    let Ok(mut settings) = serde_json::from_value::<DesktopSettings>(value) else {
        return ParsedSettings::Corrupt;
    };
    ensure_builtin_defaults_present(&mut settings);
    if validate_settings(&settings).is_err() {
        return ParsedSettings::Corrupt;
    }
    ParsedSettings::Ready(settings)
}

/// Performs a clean pre-release upgrade from v1..v4 into v5, preserving theme/language/window/onboarding
/// and seeding the 5 built-in default instances with an empty external MCP map (zero backward-compat shims).
fn upgrade_prerelease_to_v5(value: Value) -> Option<DesktopSettings> {
    let object: &Map<String, Value> = value.as_object()?;
    let theme: ThemePreference = serde_json::from_value(object.get("theme")?.clone()).ok()?;
    let language: LanguagePreference =
        serde_json::from_value(object.get("language")?.clone()).ok()?;
    let window: Option<WindowState> = match object.get("window") {
        Some(raw) => serde_json::from_value(raw.clone()).ok()?,
        None => None,
    };
    let onboarding_dismissed = object
        .get("onboardingDismissed")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Some(DesktopSettings {
        version: CURRENT_SETTINGS_VERSION,
        theme,
        language,
        window,
        provider_instances: default_builtin_instances(),
        default_provider_instance_id: None,
        onboarding_dismissed,
        terminal_shell: None,
        auto_check_updates: default_auto_check_updates(),
        worktrees_directory: None,
        previous_worktrees_directories: Vec::new(),
        external_mcp_servers: BTreeMap::new(),
    })
}

/// Validates and applies a custom `worktreesDirectory` update, archiving the previously configured
/// non-empty directory into `previousWorktreesDirectories` (deduplicated, bounded to 16 entries).
pub(crate) fn apply_worktrees_directory_update(
    settings: &mut DesktopSettings,
    next_raw: Option<&str>,
) -> Result<(), SettingsError> {
    let next = normalize_and_validate_worktrees_directory(next_raw)
        .map_err(|_| SettingsError::InvalidWorktreeDirectory)?;
    let prev = settings.worktrees_directory.clone();
    let changed = match (&prev, &next) {
        (Some(a), Some(b)) => normalize_identity_key(a) != normalize_identity_key(b),
        (None, None) => false,
        _ => true,
    };
    if changed && let Some(old_dir) = prev {
        let old_key = normalize_identity_key(&old_dir);
        settings
            .previous_worktrees_directories
            .retain(|entry| normalize_identity_key(entry) != old_key);
        settings.previous_worktrees_directories.push(old_dir);
    }
    if let Some(active) = &next {
        let active_key = normalize_identity_key(active);
        settings
            .previous_worktrees_directories
            .retain(|entry| normalize_identity_key(entry) != active_key);
    }
    if settings.previous_worktrees_directories.len() > MAX_PREVIOUS_WORKTREE_DIRS {
        let overflow = settings.previous_worktrees_directories.len() - MAX_PREVIOUS_WORKTREE_DIRS;
        settings.previous_worktrees_directories.drain(0..overflow);
    }
    settings.worktrees_directory = next;
    Ok(())
}

/// Ensures the five built-in default provider instances exist when loading a v4 settings file.
fn ensure_builtin_defaults_present(settings: &mut DesktopSettings) {
    for (id, default_instance) in default_builtin_instances() {
        settings
            .provider_instances
            .entry(id)
            .or_insert(default_instance);
    }
}

/// Validates window geometry, 64-instance cap, per-instance config invariants, and 1:1 `secretRef` ownership.
pub(crate) fn validate_settings(settings: &DesktopSettings) -> Result<(), SettingsError> {
    if !settings
        .window
        .is_none_or(|window| window.width > 0 && window.height > 0)
    {
        return Err(SettingsError::InvalidSettings);
    }
    if settings.provider_instances.len() > MAX_PROVIDER_INSTANCES {
        return Err(SettingsError::InstanceLimitReached);
    }
    if settings.external_mcp_servers.len() > MAX_USER_EXTERNAL_MCP_SERVERS {
        return Err(SettingsError::ExternalMcpLimitReached);
    }
    if !settings
        .default_provider_instance_id
        .as_deref()
        .is_none_or(is_valid_instance_id)
    {
        return Err(SettingsError::InvalidSettings);
    }
    if !settings
        .terminal_shell
        .as_deref()
        .is_none_or(is_valid_terminal_shell)
    {
        return Err(SettingsError::InvalidSettings);
    }
    if !settings
        .worktrees_directory
        .as_deref()
        .is_none_or(is_valid_worktrees_directory)
    {
        return Err(SettingsError::InvalidWorktreeDirectory);
    }
    if settings.previous_worktrees_directories.len() > MAX_PREVIOUS_WORKTREE_DIRS
        || settings
            .previous_worktrees_directories
            .iter()
            .any(|dir| !is_valid_worktrees_directory(dir))
    {
        return Err(SettingsError::InvalidWorktreeDirectory);
    }

    let mut seen_secret_refs = HashSet::new();
    for (key, instance) in &settings.provider_instances {
        if key != &instance.id {
            return Err(SettingsError::InvalidSettings);
        }
        if validate_provider_instance_config(instance).is_err() {
            return Err(SettingsError::InvalidSettings);
        }
        for secret_ref in instance.owned_secret_refs() {
            if !seen_secret_refs.insert(secret_ref) {
                // Enforce strict 1:1 secretRef ownership across all instances and external MCP servers.
                return Err(SettingsError::InvalidSettings);
            }
        }
    }
    for (key, server) in &settings.external_mcp_servers {
        if key != &server.id {
            return Err(SettingsError::InvalidSettings);
        }
        if validate_external_mcp_config(server).is_err() {
            return Err(SettingsError::InvalidSettings);
        }
        for secret_ref in server.owned_secret_refs() {
            if !seen_secret_refs.insert(secret_ref) {
                return Err(SettingsError::InvalidSettings);
            }
        }
    }
    Ok(())
}

/// Moves an unreadable settings file aside so the original bytes remain recoverable for inspection.
fn quarantine_corrupt(path: &Path) -> Result<(), SettingsError> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs());
    let suffix = &Uuid::new_v4().simple().to_string()[..8];
    let backup = path.with_file_name(format!("{CORRUPT_PREFIX}{timestamp}-{suffix}"));
    if let Err(error) = rename_with_retry(path, &backup) {
        diagnostics::failure(stage::STORAGE, "设置文件已损坏且无法隔离原件");
        return Err(error.into());
    }
    diagnostics::failure(stage::STORAGE, "设置文件已损坏，已隔离原件并恢复默认设置");
    Ok(())
}

/// Writes settings to a sibling temporary file, flushes to disk, and atomically replaces the target.
fn write_atomic(path: &Path, settings: &DesktopSettings) -> Result<(), SettingsError> {
    let mut payload = serde_json::to_vec_pretty(settings)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    payload.push(b'\n');

    let temp_path = path.with_file_name(format!(
        "{SETTINGS_FILE_NAME}.{}.tmp",
        Uuid::new_v4().simple()
    ));
    let write_result = (|| -> io::Result<()> {
        let mut file = File::create(&temp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(error.into());
    }
    if let Err(error) = rename_with_retry(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(error.into());
    }
    Ok(())
}
