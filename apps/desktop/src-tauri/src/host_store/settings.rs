//! Manages versioned desktop shell settings persisted in `settings.json` (schema v1).
//! Loading splits into read-only inspection and commit so startup can gate both stores before mutating disk.
//! Never stores plaintext secrets; sensitive instance and external MCP fields carry only opaque `sec_*` references.

use std::{
    collections::{BTreeMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use arc_swap::ArcSwap;
use pamu_platform::fs_atomic::{
    BoundedFileReadError, read_bounded_regular_file, rename_with_retry, write_bytes_atomic,
};

pub use pamu_agent_runtime::host_contracts::{
    AUTO_ARCHIVE_ALLOWED_DAYS, CURRENT_SETTINGS_VERSION, DEFAULT_UI_ZOOM_PERCENT, DesktopSettings,
    LanguagePreference, MAX_CODE_FONT_SIZE, MAX_COMMAND_RULE_PATTERN_CHARS,
    MAX_COMMAND_RULES_PER_WORKSPACE, MAX_DISABLED_USER_SKILLS, MAX_EXTERNAL_EDITOR_CHARS,
    MAX_UI_FONT_SIZE, MAX_UI_ZOOM_PERCENT, MAX_WORKSPACE_COMMAND_RULE_SCOPES,
    MAX_WORKSPACE_REASONING_EFFORT_ENTRIES, MAX_WORKSPACE_RULE_KEY_CHARS, MIN_CODE_FONT_SIZE,
    MIN_UI_FONT_SIZE, MIN_UI_ZOOM_PERCENT, ManagedWorktreeRootsInfo, SettingsRecoveryKind,
    SettingsRecoveryNotice, ShortcutBindingOverride, ThemePreference, WindowState,
    WorkspaceCommandRule,
};
use pamu_agent_runtime::{
    MAX_PREVIOUS_WORKTREE_DIRS, MAX_USER_EXTERNAL_MCP_SERVERS, default_worktrees_directory,
    diagnostics::{self, UNSUPPORTED_DATA_VERSION_SUMMARY, stage},
    is_valid_terminal_shell, is_valid_worktrees_directory, managed_worktree_roots_union,
    normalize_and_validate_worktrees_directory, normalize_identity_key,
};
use pamu_provider_api::{
    MAX_PROVIDER_INSTANCES, is_valid_instance_id, validate_external_mcp_config,
    validate_provider_instance_config,
};
use serde_json::Value;
use uuid::Uuid;

/// Filename for desktop shell preferences inside the Pamu user data directory.
pub const SETTINGS_FILE_NAME: &str = "settings.json";

pub(super) const CORRUPT_PREFIX: &str = "settings.json.corrupt-";
pub(super) const BACKUP_PREFIX: &str = "settings.json.backup-";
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

/// Deferred action selected during read-only inspection and applied on commit.
/// Keeps corruption quarantine and backup writes out of the version-check phase.
enum PendingAction {
    Ready(Box<DesktopSettings>),
    Repaired {
        settings: Box<DesktopSettings>,
        original_bytes: Vec<u8>,
        notice: SettingsRecoveryNotice,
    },
    QuarantineCorrupt,
}

/// Deferred backup/write payload for a partially repaired `settings.json`.
struct PendingRepairWrite {
    settings_path: PathBuf,
    backup_path: PathBuf,
    original_bytes: Vec<u8>,
    repaired_settings: Box<DesktopSettings>,
}

/// Deferred disk commit token produced by `PendingSettings::into_uncommitted_store`.
/// Dropping without calling `commit` leaves any original `settings.json` untouched on disk.
pub struct PendingSettingsCommit {
    quarantine: Option<(PathBuf, PathBuf)>,
    repair: Option<PendingRepairWrite>,
}

impl PendingSettingsCommit {
    /// Quarantines a corrupt file or backs up and rewrites a partially repaired `settings.json`
    /// once all startup version gates have passed.
    pub fn commit(self) -> Result<(), SettingsError> {
        if let Some((path, backup)) = self.quarantine {
            quarantine_corrupt(&path, &backup)?;
        }
        if let Some(repair) = self.repair {
            if let Err(error) = write_bytes_atomic(&repair.backup_path, &repair.original_bytes) {
                diagnostics::failure(stage::STORAGE, "设置文件部分修复前无法备份原件");
                return Err(error.into());
            }
            write_atomic(&repair.settings_path, &repair.repaired_settings)?;
            diagnostics::info(stage::STORAGE, "已按字段容错修复设置文件并保留原件备份");
        }
        Ok(())
    }
}

/// Holds a read-only inspection result for `settings.json` awaiting startup commit.
/// Dropping without calling `commit` guarantees zero modifications to disk.
pub struct PendingSettings {
    path: PathBuf,
    action: PendingAction,
}

/// Builds a unique timestamped backup or quarantine sibling filename for `settings.json`.
fn make_settings_backup_name(prefix: &str) -> String {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs());
    let suffix = &Uuid::new_v4().simple().to_string()[..8];
    format!("{prefix}{timestamp}-{suffix}")
}

impl PendingSettings {
    /// Inspects `settings.json` without modifying disk and rejects every unsupported version.
    pub fn inspect(data_directory: &Path) -> Result<Self, SettingsError> {
        let path = data_directory.join(SETTINGS_FILE_NAME);
        let action = inspect_path(&path)?;
        Ok(Self { path, action })
    }

    /// Splits the inspected settings into an immediately usable in-memory `SettingsStore` and a
    /// deferred disk commit so startup can assemble services without `OnceLock` cycles.
    pub fn into_uncommitted_store(self) -> (SettingsStore, PendingSettingsCommit) {
        let (settings, quarantine, repair, recovery_notice) = match self.action {
            PendingAction::Ready(settings) => (*settings, None, None, None),
            PendingAction::Repaired {
                settings,
                original_bytes,
                mut notice,
            } => {
                let backup_name = make_settings_backup_name(BACKUP_PREFIX);
                let backup_path = self.path.with_file_name(&backup_name);
                notice.backup_file = Some(backup_name);
                (
                    *settings.clone(),
                    None,
                    Some(PendingRepairWrite {
                        settings_path: self.path.clone(),
                        backup_path,
                        original_bytes,
                        repaired_settings: settings,
                    }),
                    Some(notice),
                )
            }
            PendingAction::QuarantineCorrupt => {
                let backup_name = make_settings_backup_name(CORRUPT_PREFIX);
                let backup_path = self.path.with_file_name(&backup_name);
                (
                    DesktopSettings::default(),
                    Some((self.path.clone(), backup_path)),
                    None,
                    Some(SettingsRecoveryNotice {
                        kind: SettingsRecoveryKind::Quarantined,
                        dropped_keys: Vec::new(),
                        dropped_entries: Vec::new(),
                        backup_file: Some(backup_name),
                    }),
                )
            }
        };
        let store = SettingsStore {
            path: self.path,
            current: ArcSwap::from_pointee(settings),
            recovery_notice: Mutex::new(recovery_notice),
            write_lock: Mutex::new(()),
            mutation_lock: Mutex::new(()),
        };
        (store, PendingSettingsCommit { quarantine, repair })
    }
}

/// Manages wait-free `ArcSwap` snapshot reads and serialized atomic disk persistence for `settings.json`.
/// Readers load an immutable snapshot directly and never block on disk fsync or retry backoffs.
pub struct SettingsStore {
    path: PathBuf,
    current: ArcSwap<DesktopSettings>,
    recovery_notice: Mutex<Option<SettingsRecoveryNotice>>,
    write_lock: Mutex<()>,
    mutation_lock: Mutex<()>,
}

impl SettingsStore {
    /// Returns any startup tolerant settings recovery notice recorded for this process run.
    pub fn recovery_notice(&self) -> Option<SettingsRecoveryNotice> {
        self.recovery_notice
            .lock()
            .expect("recovery notice lock poisoned")
            .clone()
    }
    /// Serializes multi-step config and vault mutations across external MCP, settings, and provider instances.
    /// Callers must acquire locks strictly via `host_store::transaction` helpers.
    pub(super) fn lock_mutation(&self) -> std::sync::MutexGuard<'_, ()> {
        self.mutation_lock.lock().expect("lock poisoned")
    }

    /// Returns the Pamu user data directory containing `settings.json`.
    pub fn data_directory(&self) -> PathBuf {
        self.path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default()
    }

    /// Returns the default base directory used when `worktreesDirectory` is unset (`<home>`, falling back to `<data_dir>`).
    pub(crate) fn default_worktrees_base_directory(&self) -> PathBuf {
        pamu_platform::paths::user_home_dir().unwrap_or_else(|| self.data_directory())
    }

    /// Returns the resolved managed worktree root directory summary for Settings -> General.
    pub fn managed_worktree_roots_info(&self) -> ManagedWorktreeRootsInfo {
        let settings = self.current();
        let default_base_dir = self.default_worktrees_base_directory();
        let default_base_directory = default_base_dir.to_string_lossy().into_owned();
        let default_dir = default_worktrees_directory(&default_base_dir);
        let default_directory = default_dir.to_string_lossy().into_owned();
        let effective_directory = settings
            .worktrees_directory
            .as_deref()
            .map(format_worktrees_root)
            .unwrap_or_else(|| default_directory.clone());
        ManagedWorktreeRootsInfo {
            default_base_directory,
            default_directory,
            configured_directory: settings.worktrees_directory,
            effective_directory,
            previous_directories: settings.previous_worktrees_directories,
        }
    }

    /// Returns the live deduplicated union of recognized managed worktree root directories
    /// (`[default, active?, ...previous]`), appending `.pamu/worktrees` to each base directory.
    pub fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        let settings = self.current();
        let default_dir = default_worktrees_directory(&self.default_worktrees_base_directory());
        let configured_root = settings
            .worktrees_directory
            .as_deref()
            .map(format_worktrees_root);
        let previous_roots: Vec<String> = settings
            .previous_worktrees_directories
            .iter()
            .map(|base| format_worktrees_root(base))
            .collect();
        managed_worktree_roots_union(&default_dir, configured_root.as_deref(), &previous_roots)
    }

    /// Returns a snapshot of the current desktop settings without locking or blocking on disk writes.
    pub fn current(&self) -> DesktopSettings {
        (**self.current.load()).clone()
    }

    /// Projects a slice of the current settings from a wait-free `ArcSwap` snapshot.
    pub fn with_current<R>(&self, project: impl FnOnce(&DesktopSettings) -> R) -> R {
        let snapshot = self.current.load();
        project(&snapshot)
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

    /// Runs a fallible settings mutation, validates bounds/invariants, persists atomically without
    /// blocking concurrent readers, and swaps the in-memory snapshot only on success.
    pub fn try_update<R, E>(
        &self,
        mutate: impl FnOnce(&mut DesktopSettings) -> Result<R, E>,
    ) -> Result<(DesktopSettings, R), E>
    where
        E: From<SettingsError>,
    {
        let _write_guard = self.write_lock.lock().expect("lock poisoned");
        let mut next = (**self.current.load()).clone();
        let output = mutate(&mut next)?;
        next.version = CURRENT_SETTINGS_VERSION;
        validate_settings(&next)?;
        write_atomic(&self.path, &next)?;
        self.current.store(Arc::new(next.clone()));
        Ok((next, output))
    }
}

/// Reads and classifies `settings.json` without writing or renaming any files.
fn inspect_path(path: &Path) -> Result<PendingAction, SettingsError> {
    let bytes = match read_bounded(path)? {
        ReadOutcome::Missing => return Ok(PendingAction::Ready(Box::default())),
        ReadOutcome::Oversized => return Ok(PendingAction::QuarantineCorrupt),
        ReadOutcome::Bytes(bytes) => bytes,
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(PendingAction::QuarantineCorrupt);
    };
    match super::settings_recovery::parse_settings_tolerant(value) {
        super::settings_recovery::TolerantParseOutcome::Ready(settings) => {
            Ok(PendingAction::Ready(settings))
        }
        super::settings_recovery::TolerantParseOutcome::Repaired { settings, notice } => {
            Ok(PendingAction::Repaired {
                settings,
                original_bytes: bytes,
                notice,
            })
        }
        super::settings_recovery::TolerantParseOutcome::UnsupportedVersion => {
            Err(SettingsError::UnsupportedVersion)
        }
        super::settings_recovery::TolerantParseOutcome::Corrupt => {
            Ok(PendingAction::QuarantineCorrupt)
        }
    }
}

/// Reads at most `MAX_SETTINGS_BYTES`, classifying missing, oversized, and non-regular files explicitly.
fn read_bounded(path: &Path) -> Result<ReadOutcome, SettingsError> {
    match read_bounded_regular_file(path, MAX_SETTINGS_BYTES) {
        Ok(bytes) => Ok(ReadOutcome::Bytes(bytes)),
        Err(BoundedFileReadError::TooLarge) => Ok(ReadOutcome::Oversized),
        Err(BoundedFileReadError::Io(error)) if error.kind() == io::ErrorKind::NotFound => {
            Ok(ReadOutcome::Missing)
        }
        Err(BoundedFileReadError::NotRegularFile) => Err(SettingsError::Io),
        Err(BoundedFileReadError::Io(error)) => Err(error.into()),
    }
}

/// Best-effort read-only peek at `language` inside `<data_directory>/settings.json`
/// for native failure dialogs shown before `SettingsStore` commits during startup.
pub fn peek_persisted_language(data_directory: &Path) -> Option<LanguagePreference> {
    let ReadOutcome::Bytes(bytes) = read_bounded(&data_directory.join(SETTINGS_FILE_NAME)).ok()?
    else {
        return None;
    };
    let value = serde_json::from_slice::<Value>(&bytes).ok()?;
    let language_value = value.as_object()?.get("language")?.clone();
    serde_json::from_value::<LanguagePreference>(language_value).ok()
}

/// Formats `<base>/.pamu/worktrees` consistently for managed root info and union resolution.
fn format_worktrees_root(base: &str) -> String {
    default_worktrees_directory(Path::new(base))
        .to_string_lossy()
        .into_owned()
}

/// Strips a trailing `.pamu/worktrees` suffix when a user selects the derived root instead of its base folder.
fn strip_worktrees_suffix(path_str: &str) -> Option<String> {
    let path = Path::new(path_str);
    let mut parts = path.components().rev();
    let leaf = parts.next()?.as_os_str();
    let parent = parts.next()?.as_os_str();
    if leaf == "worktrees" && parent == ".pamu" {
        let base = path.parent()?.parent()?;
        let base_str = base.to_string_lossy().into_owned();
        if !base_str.is_empty() {
            return Some(base_str);
        }
    }
    None
}

/// Validates and applies a custom `worktreesDirectory` update, stripping accidental `.pamu/worktrees`
/// suffixes, normalizing selections equal to `default_base_dir` to `None`, and archiving the prior
/// non-empty directory into `previousWorktreesDirectories` (deduplicated, bounded to 16 entries).
pub(crate) fn apply_worktrees_directory_update(
    settings: &mut DesktopSettings,
    next_raw: Option<&str>,
    default_base_dir: Option<&Path>,
) -> Result<(), SettingsError> {
    let mut next = normalize_and_validate_worktrees_directory(next_raw)
        .map_err(|_| SettingsError::InvalidWorktreeDirectory)?;
    if let Some(candidate) = next.as_deref()
        && let Some(stripped) = strip_worktrees_suffix(candidate)
    {
        next = normalize_and_validate_worktrees_directory(Some(&stripped))
            .map_err(|_| SettingsError::InvalidWorktreeDirectory)?;
    }
    if let (Some(candidate), Some(default_base)) = (next.as_deref(), default_base_dir)
        && normalize_identity_key(candidate)
            == normalize_identity_key(&default_base.to_string_lossy())
    {
        next = None;
    }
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

/// Resolves whether native host chrome (tray menu, macOS menu bar, failure dialogs) should render in English.
pub(crate) fn resolve_is_english(preference: LanguagePreference) -> bool {
    resolve_is_english_with_locale(preference, sys_locale::get_locale().as_deref())
}

/// Pure locale resolver parameterized for cross-platform unit tests.
pub(crate) fn resolve_is_english_with_locale(
    preference: LanguagePreference,
    system_locale: Option<&str>,
) -> bool {
    match preference {
        LanguagePreference::EnUs => true,
        LanguagePreference::ZhCn => false,
        LanguagePreference::System => !system_locale
            .map(|locale| locale.trim().to_ascii_lowercase().starts_with("zh"))
            .unwrap_or(false),
    }
}

/// Validates zoom and dual-track UI/code font size bounds.
fn validate_appearance_bounds(settings: &DesktopSettings) -> Result<(), SettingsError> {
    let valid_zoom =
        (MIN_UI_ZOOM_PERCENT..=MAX_UI_ZOOM_PERCENT).contains(&settings.ui_zoom_percent);
    let valid_ui_font = (MIN_UI_FONT_SIZE..=MAX_UI_FONT_SIZE).contains(&settings.ui_font_size);
    let valid_code_font =
        (MIN_CODE_FONT_SIZE..=MAX_CODE_FONT_SIZE).contains(&settings.code_font_size);
    if !valid_zoom || !valid_ui_font || !valid_code_font {
        return Err(SettingsError::InvalidSettings);
    }
    Ok(())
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
    validate_appearance_bounds(settings)?;
    if !AUTO_ARCHIVE_ALLOWED_DAYS.contains(&settings.auto_archive_after_days) {
        return Err(SettingsError::InvalidSettings);
    }
    if let Some(editor) = settings.preferred_external_editor.as_deref() {
        let trimmed = editor.trim();
        if trimmed.is_empty()
            || trimmed.chars().count() > MAX_EXTERNAL_EDITOR_CHARS
            || trimmed.chars().any(char::is_control)
        {
            return Err(SettingsError::InvalidSettings);
        }
    }
    if settings
        .outbound_proxy
        .clone()
        .normalize_and_validate()
        .is_err()
    {
        return Err(SettingsError::InvalidSettings);
    }
    validate_user_preset_maps(settings)?;

    let mut seen_secret_refs = HashSet::new();
    for secret_ref in settings.outbound_proxy.owned_secret_refs() {
        if !seen_secret_refs.insert(secret_ref) {
            return Err(SettingsError::InvalidSettings);
        }
    }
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

pub(super) const MAX_SETTINGS_KEY_BYTES: usize = 256;
pub(super) const MAX_REASONING_EFFORT_BYTES: usize = 64;
pub(super) const MAX_COMMAND_RULE_ID_BYTES: usize = 128;

/// Returns whether a trimmed settings identifier/value falls within `max_bytes` without control chars.
pub(super) fn is_valid_trimmed_token(raw: &str, max_bytes: usize) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && trimmed.len() <= max_bytes && !trimmed.chars().any(char::is_control)
}

/// Normalizes a command rule by trimming `id` and `pattern`, returning `None` if invalid.
pub(super) fn normalize_valid_command_rule(
    mut rule: WorkspaceCommandRule,
) -> Option<WorkspaceCommandRule> {
    rule.id = rule.id.trim().to_string();
    rule.pattern = rule.pattern.trim().to_string();
    is_valid_workspace_command_rule(&rule).then_some(rule)
}

/// Validates bounded disabled skill lists and per-workspace reasoning effort overrides.
fn validate_user_preset_maps(settings: &DesktopSettings) -> Result<(), SettingsError> {
    if settings.disabled_user_skills.len() > MAX_DISABLED_USER_SKILLS
        || settings
            .disabled_user_skills
            .iter()
            .any(|name| !is_valid_trimmed_token(name, MAX_SETTINGS_KEY_BYTES))
    {
        return Err(SettingsError::InvalidSettings);
    }
    if settings.workspace_reasoning_efforts.len() > MAX_WORKSPACE_REASONING_EFFORT_ENTRIES
        || settings.workspace_reasoning_efforts.iter().any(|(k, v)| {
            !is_valid_trimmed_token(k, MAX_SETTINGS_KEY_BYTES)
                || !is_valid_trimmed_token(v, MAX_REASONING_EFFORT_BYTES)
        })
    {
        return Err(SettingsError::InvalidSettings);
    }
    validate_workspace_command_rules(settings)?;
    normalize_and_validate_shortcut_overrides(&settings.shortcut_overrides)?;
    Ok(())
}

/// Rebindable desktop shortcut identifiers mirroring `APP_SHORTCUTS` in `apps/desktop/ui/lib/shortcuts.ts` (excluding locked `close-view`).
const REBINDABLE_SHORTCUT_IDS: &[&str] = &[
    "new-thread",
    "search-threads",
    "toggle-sidebar",
    "toggle-side-pane",
    "toggle-terminal",
    "find-in-thread",
    "open-model-picker",
    "cycle-reasoning-effort",
    "cycle-permission-mode",
    "zoom-in",
    "zoom-out",
    "zoom-reset",
    "open-settings",
    "quit-app",
    "submit-diff-review",
];

/// Maximum character length for a persisted shortcut key token (e.g. `ArrowDown`, `Backspace`).
const MAX_SHORTCUT_KEY_CHARS: usize = 16;

/// Returns whether `key` is a function key (`F1`–`F12`) that may be bound without a `Mod` modifier.
fn is_function_key(key: &str) -> bool {
    key.strip_prefix('F')
        .and_then(|rest| rest.parse::<u8>().ok())
        .is_some_and(|num| (1..=12).contains(&num))
}

/// Returns whether `key` is a disallowed standalone modifier, IME, or Escape key token.
fn is_disallowed_shortcut_key(key: &str) -> bool {
    matches!(
        key,
        "Escape"
            | "Shift"
            | "Control"
            | "Meta"
            | "Alt"
            | "OS"
            | "Process"
            | "Dead"
            | "Unidentified"
    )
}

/// Normalizes and validates user shortcut overrides, rejecting unknown/locked IDs, bare keys, and reserved OS chords.
pub(super) fn normalize_and_validate_shortcut_overrides(
    overrides: &BTreeMap<String, ShortcutBindingOverride>,
) -> Result<BTreeMap<String, ShortcutBindingOverride>, SettingsError> {
    let mut normalized = BTreeMap::new();
    for (raw_id, binding) in overrides {
        let id = raw_id.trim();
        if !REBINDABLE_SHORTCUT_IDS.contains(&id) {
            return Err(SettingsError::InvalidSettings);
        }
        let trimmed_key = binding.key.trim();
        let key_chars = trimmed_key.chars().count();
        if trimmed_key.is_empty()
            || key_chars > MAX_SHORTCUT_KEY_CHARS
            || trimmed_key.chars().any(char::is_control)
            || is_disallowed_shortcut_key(trimmed_key)
        {
            return Err(SettingsError::InvalidSettings);
        }
        let canonical_key = if key_chars == 1 {
            trimmed_key.to_lowercase()
        } else {
            trimmed_key.to_string()
        };
        if !binding.requires_mod && !is_function_key(&canonical_key) {
            return Err(SettingsError::InvalidSettings);
        }
        // Reserve Mod+Q for quit-app so other actions cannot shadow the OS quit chord on macOS.
        if id != "quit-app"
            && binding.requires_mod
            && !binding.requires_shift
            && canonical_key == "q"
        {
            return Err(SettingsError::InvalidSettings);
        }
        normalized.insert(
            id.to_string(),
            ShortcutBindingOverride {
                key: canonical_key,
                requires_mod: binding.requires_mod,
                requires_shift: binding.requires_shift,
            },
        );
    }
    Ok(normalized)
}

/// Validates a single persisted workspace command rule's identifier and pattern bounds.
pub(super) fn is_valid_workspace_command_rule(rule: &WorkspaceCommandRule) -> bool {
    let pattern = rule.pattern.trim();
    is_valid_trimmed_token(&rule.id, MAX_COMMAND_RULE_ID_BYTES)
        && !pattern.is_empty()
        && pattern.chars().count() <= MAX_COMMAND_RULE_PATTERN_CHARS
        && !pattern.chars().any(char::is_control)
}

/// Validates a canonical repository root scope key for `workspaceCommandRules`.
pub(super) fn is_valid_workspace_rule_scope_key(key: &str) -> bool {
    let trimmed = key.trim();
    !trimmed.is_empty()
        && trimmed.len() <= MAX_WORKSPACE_RULE_KEY_CHARS
        && !trimmed.chars().any(char::is_control)
}

/// Validates bounded per-workspace command allow/deny rules and unique rule IDs per scope.
fn validate_workspace_command_rules(settings: &DesktopSettings) -> Result<(), SettingsError> {
    if settings.workspace_command_rules.len() > MAX_WORKSPACE_COMMAND_RULE_SCOPES {
        return Err(SettingsError::InvalidSettings);
    }
    for (scope_key, rules) in &settings.workspace_command_rules {
        if !is_valid_workspace_rule_scope_key(scope_key)
            || rules.len() > MAX_COMMAND_RULES_PER_WORKSPACE
        {
            return Err(SettingsError::InvalidSettings);
        }
        let mut seen_ids = HashSet::with_capacity(rules.len());
        for rule in rules {
            if !is_valid_workspace_command_rule(rule) || !seen_ids.insert(rule.id.as_str()) {
                return Err(SettingsError::InvalidSettings);
            }
        }
    }
    Ok(())
}

/// Moves an unreadable settings file aside so the original bytes remain recoverable for inspection.
fn quarantine_corrupt(path: &Path, backup: &Path) -> Result<(), SettingsError> {
    if let Err(error) = rename_with_retry(path, backup) {
        diagnostics::failure(stage::STORAGE, "设置文件已损坏且无法隔离原件");
        return Err(error.into());
    }
    diagnostics::failure(stage::STORAGE, "设置文件已损坏，已隔离原件并恢复默认设置");
    Ok(())
}

/// Writes settings atomically via `fs_atomic::write_bytes_atomic` (`tempfile`, `sync_all`, retry-hardened rename).
fn write_atomic(path: &Path, settings: &DesktopSettings) -> Result<(), SettingsError> {
    let mut payload = serde_json::to_vec_pretty(settings)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    payload.push(b'\n');
    if payload.len() as u64 > MAX_SETTINGS_BYTES {
        return Err(SettingsError::InvalidSettings);
    }
    write_bytes_atomic(path, &payload).map_err(SettingsError::from)
}
