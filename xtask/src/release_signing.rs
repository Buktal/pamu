//! Fail-closed preflight validator for release signing credentials, explicit OS signing toggles,
//! Tauri updater public key validity, and workspace release version alignment.

use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

use jiff::Timestamp;
use toml::Value as TomlValue;

use crate::{
    cli::{CheckReleaseSigningCliArgs, PreflightReleaseCliArgs, ReleaseSigningMode},
    release_notes::run_git,
    tauri_config::TauriConfig,
    verify_sig::parse_tauri_base64_pubkey,
};

const WINDOWS_PFX_KEYS: [&str; 2] = ["WINDOWS_CERTIFICATE", "WINDOWS_CERTIFICATE_PASSWORD"];
const WINDOWS_THUMBPRINT_KEYS: [&str; 1] = ["WINDOWS_CERT_THUMBPRINT"];
const WINDOWS_AZURE_KEYS: [&str; 6] = [
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_TRUSTED_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
    "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
];

const MAC_SIGN_KEYS: [&str; 3] = [
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
];
const MAC_ASC_API_KEYS: [&str; 3] = ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"];
const MAC_APPLE_ID_KEYS: [&str; 3] = ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"];

/// Validated updater signing summary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdaterSigningSummary {
    pub enabled: bool,
    pub has_private_key: bool,
    pub has_password: bool,
    pub pubkey_valid: bool,
}

/// Validated Windows Authenticode signing summary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowsSigningSummary {
    pub enabled: bool,
    pub mode: &'static str,
    pub provider: Option<&'static str>,
}

/// Validated macOS Developer ID signing and notarization summary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MacosSigningSummary {
    pub enabled: bool,
    pub mode: &'static str,
    pub notarization_provider: Option<&'static str>,
}

/// Aggregated signing preflight summary across updater, Windows, and macOS.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReleaseSigningSummary {
    pub updater: UpdaterSigningSummary,
    pub windows: WindowsSigningSummary,
    pub macos: MacosSigningSummary,
}

/// Manifest versions checked against the expected release SemVer string.
#[derive(Clone, Debug)]
pub struct VersionAlignmentInput<'a> {
    pub expected_version: &'a str,
    pub root_package_version: Option<&'a str>,
    pub desktop_package_version: Option<&'a str>,
    pub tauri_config_version: Option<&'a str>,
    pub cargo_toml_text: &'a str,
}

/// Validates a SemVer 2.0.0 string without a leading `v`/`=` prefix or surrounding whitespace.
pub(crate) fn is_valid_semver(version: &str) -> bool {
    if version.is_empty() || version != version.trim() || version.starts_with(['v', 'V', '=']) {
        return false;
    }
    semver::Version::parse(version).is_ok()
}

/// Parses a `v<semver>` release tag once into its validated `semver::Version`.
pub(crate) fn parse_release_tag(tag: &str) -> Result<semver::Version, String> {
    let raw_version = tag
        .strip_prefix('v')
        .ok_or_else(|| format!("Release tag must match v<semver>, received: {tag}"))?;
    if !is_valid_semver(raw_version) {
        return Err(format!("Release tag must match v<semver>, received: {tag}"));
    }
    semver::Version::parse(raw_version)
        .map_err(|err| format!("Invalid SemVer in release tag {tag}: {err}"))
}

/// Returns true when `key` is present in `env` and non-blank after trimming.
fn has_env_value(env: &HashMap<String, String>, key: &str) -> bool {
    env.get(key).is_some_and(|value| !value.trim().is_empty())
}

/// Lists missing keys from a required credential group.
fn list_missing_keys<'a>(env: &HashMap<String, String>, keys: &[&'a str]) -> Vec<&'a str> {
    keys.iter()
        .copied()
        .filter(|key| !has_env_value(env, key))
        .collect()
}

/// Parses an explicit release toggle accepting only unset, `""`, `"0"`, or `"1"`.
pub fn parse_explicit_boolean_flag(
    env: &HashMap<String, String>,
    name: &str,
) -> Result<bool, String> {
    let Some(raw) = env.get(name) else {
        return Ok(false);
    };
    match raw.trim() {
        "" | "0" => Ok(false),
        "1" => Ok(true),
        _ => Err(format!(
            "Invalid value \"{raw}\" for {name}. Expected unset, \"\", \"0\", or \"1\"."
        )),
    }
}

/// Validates a base64-wrapped minisign Ed25519 public key configured for Tauri v2 updater.
pub fn validate_tauri_pubkey(raw_pubkey: &str) -> Result<(), String> {
    parse_tauri_base64_pubkey(raw_pubkey).map(|_| ())
}

/// Extracts `[package].version` from a `Cargo.toml` string.
fn extract_cargo_package_version(cargo_toml_text: &str) -> Option<String> {
    let parsed: TomlValue = toml::from_str(cargo_toml_text).ok()?;
    let version = parsed.get("package")?.get("version")?.as_str()?;
    Some(version.trim().to_string())
}

/// Verifies that `expected_version` matches all workspace and desktop release manifests.
pub fn validate_release_version_alignment(input: &VersionAlignmentInput<'_>) -> Vec<String> {
    if !is_valid_semver(input.expected_version) {
        return vec![format!(
            "Expected release version \"{}\" is not a valid SemVer string (without leading \"v\")",
            input.expected_version
        )];
    }
    let cargo_version = extract_cargo_package_version(input.cargo_toml_text);
    let checks = [
        ("package.json", input.root_package_version),
        ("apps/desktop/package.json", input.desktop_package_version),
        (
            "apps/desktop/src-tauri/tauri.conf.json",
            input.tauri_config_version,
        ),
        (
            "apps/desktop/src-tauri/Cargo.toml",
            cargo_version.as_deref(),
        ),
    ];
    checks
        .into_iter()
        .filter_map(|(label, actual)| {
            if actual == Some(input.expected_version) {
                None
            } else {
                Some(format!(
                    "Version mismatch in {label}: expected \"{}\", found \"{}\"",
                    input.expected_version,
                    actual.unwrap_or("<missing>")
                ))
            }
        })
        .collect()
}

/// Resolves optional Windows Authenticode signing credentials when enabled.
fn validate_windows_section(
    env: &HashMap<String, String>,
    enabled: bool,
    errors: &mut Vec<String>,
) -> WindowsSigningSummary {
    if !enabled {
        return WindowsSigningSummary {
            enabled: false,
            mode: "unsigned-preview",
            provider: None,
        };
    }
    let profiles: [(&'static str, &[&str]); 3] = [
        ("pfx", &WINDOWS_PFX_KEYS),
        ("thumbprint", &WINDOWS_THUMBPRINT_KEYS),
        ("azure-trusted-signing", &WINDOWS_AZURE_KEYS),
    ];
    for (name, keys) in profiles {
        if list_missing_keys(env, keys).is_empty() {
            return WindowsSigningSummary {
                enabled: true,
                mode: "signed",
                provider: Some(name),
            };
        }
    }
    let detail = profiles
        .iter()
        .map(|(name, keys)| {
            format!(
                "{name} (missing: {})",
                list_missing_keys(env, keys).join(", ")
            )
        })
        .collect::<Vec<_>>()
        .join("; ");
    errors.push(format!(
        "PAMU_ENABLE_WINDOWS_SIGN=1 requires a complete Windows Authenticode credential set: {detail}"
    ));
    WindowsSigningSummary {
        enabled: false,
        mode: "unsigned-preview",
        provider: None,
    }
}

/// Resolves optional macOS signing and notarization credentials when enabled.
fn validate_mac_section(
    env: &HashMap<String, String>,
    enabled: bool,
    errors: &mut Vec<String>,
) -> MacosSigningSummary {
    if !enabled {
        return MacosSigningSummary {
            enabled: false,
            mode: "unsigned-preview",
            notarization_provider: None,
        };
    }
    let missing_sign = list_missing_keys(env, &MAC_SIGN_KEYS);
    if !missing_sign.is_empty() {
        errors.push(format!(
            "PAMU_ENABLE_MAC_SIGN=1 requires macOS signing credentials (missing: {})",
            missing_sign.join(", ")
        ));
    }
    let missing_asc = list_missing_keys(env, &MAC_ASC_API_KEYS);
    let missing_apple_id = list_missing_keys(env, &MAC_APPLE_ID_KEYS);
    let notarization_provider = if missing_asc.is_empty() {
        Some("app-store-connect-api")
    } else if missing_apple_id.is_empty() {
        Some("apple-id")
    } else {
        errors.push(format!(
            "PAMU_ENABLE_MAC_SIGN=1 requires complete Apple notarization credentials: app-store-connect-api (missing: {}) or apple-id (missing: {})",
            missing_asc.join(", "),
            missing_apple_id.join(", ")
        ));
        None
    };
    if missing_sign.is_empty() && notarization_provider.is_some() {
        MacosSigningSummary {
            enabled: true,
            mode: "signed-and-notarized",
            notarization_provider,
        }
    } else {
        MacosSigningSummary {
            enabled: false,
            mode: "unsigned-preview",
            notarization_provider: None,
        }
    }
}

/// Validates release signing flags, credentials, and Tauri updater public key configuration.
pub fn validate_release_signing(
    mode: ReleaseSigningMode,
    env: &HashMap<String, String>,
    tauri_config: &TauriConfig,
) -> (Vec<String>, ReleaseSigningSummary) {
    let mut errors = Vec::new();
    let windows_enabled = parse_explicit_boolean_flag(env, "PAMU_ENABLE_WINDOWS_SIGN")
        .unwrap_or_else(|err| {
            errors.push(err);
            false
        });
    let mac_enabled =
        parse_explicit_boolean_flag(env, "PAMU_ENABLE_MAC_SIGN").unwrap_or_else(|err| {
            errors.push(err);
            false
        });
    let pubkey_check = validate_tauri_pubkey(tauri_config.updater_pubkey());
    let has_private_key = has_env_value(env, "TAURI_SIGNING_PRIVATE_KEY");
    let updater = UpdaterSigningSummary {
        enabled: mode == ReleaseSigningMode::Release || has_private_key,
        has_private_key,
        has_password: has_env_value(env, "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"),
        pubkey_valid: pubkey_check.is_ok(),
    };
    if mode == ReleaseSigningMode::Release {
        if !has_private_key {
            errors.push(
                "TAURI_SIGNING_PRIVATE_KEY is required in release mode to generate Ed25519 updater signatures."
                    .to_string(),
            );
        }
        if let Err(reason) = pubkey_check {
            errors.push(reason);
        }
    }
    let windows = validate_windows_section(env, windows_enabled, &mut errors);
    let macos = validate_mac_section(env, mac_enabled, &mut errors);
    (
        errors,
        ReleaseSigningSummary {
            updater,
            windows,
            macos,
        },
    )
}

/// Resolves manifest paths anchored to `tauri_config` when nested under `apps/desktop/src-tauri/`.
fn resolve_manifest_paths(tauri_config: &Path) -> (PathBuf, PathBuf, PathBuf) {
    if let Some(src_tauri_dir) = tauri_config.parent()
        && src_tauri_dir.file_name().is_some_and(|n| n == "src-tauri")
        && let Some(desktop_dir) = src_tauri_dir.parent()
        && desktop_dir.file_name().is_some_and(|n| n == "desktop")
        && let Some(apps_dir) = desktop_dir.parent()
        && apps_dir.file_name().is_some_and(|n| n == "apps")
        && let Some(repo_root) = apps_dir.parent()
    {
        return (
            repo_root.join("package.json"),
            desktop_dir.join("package.json"),
            src_tauri_dir.join("Cargo.toml"),
        );
    }
    (
        PathBuf::from("package.json"),
        PathBuf::from("apps/desktop/package.json"),
        PathBuf::from("apps/desktop/src-tauri/Cargo.toml"),
    )
}

/// Reads and parses a JSON file as `serde_json::Value` for package.json version inspection.
fn read_package_version(path: &Path) -> Result<Option<String>, String> {
    let raw = fs::read_to_string(path)
        .map_err(|err| format!("Failed to read {}: {err}", path.display()))?;
    let parsed: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|err| format!("Failed to parse {}: {err}", path.display()))?;
    Ok(parsed
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned))
}

/// Validates signing credentials and optional version alignment, returning the summary.
fn evaluate_signing_and_versions(
    mode: ReleaseSigningMode,
    tauri_config_path: &Path,
    expected_version: Option<&str>,
    env: &HashMap<String, String>,
) -> Result<ReleaseSigningSummary, String> {
    let tauri_config = TauriConfig::load(tauri_config_path)?;
    let (mut errors, summary) = validate_release_signing(mode, env, &tauri_config);

    if let Some(expected) = expected_version {
        let (root_pkg_path, desktop_pkg_path, cargo_toml_path) =
            resolve_manifest_paths(tauri_config_path);
        let root_version = read_package_version(&root_pkg_path)?;
        let desktop_version = read_package_version(&desktop_pkg_path)?;
        let cargo_toml_text = fs::read_to_string(&cargo_toml_path)
            .map_err(|err| format!("Failed to read {}: {err}", cargo_toml_path.display()))?;
        let version_errors = validate_release_version_alignment(&VersionAlignmentInput {
            expected_version: expected,
            root_package_version: root_version.as_deref(),
            desktop_package_version: desktop_version.as_deref(),
            tauri_config_version: tauri_config.version.as_deref(),
            cargo_toml_text: &cargo_toml_text,
        });
        errors.extend(version_errors);
    }

    if !errors.is_empty() {
        let formatted = errors
            .iter()
            .map(|error| format!("  - {error}"))
            .collect::<Vec<_>>()
            .join("\n");
        return Err(format!("Release signing preflight failed:\n{formatted}"));
    }
    Ok(summary)
}

/// Runs the `check-release-signing` CLI subcommand fail-closed.
pub fn run_check_release_signing(flags: &CheckReleaseSigningCliArgs) -> Result<(), String> {
    let env: HashMap<String, String> = std::env::vars().collect();
    let summary = evaluate_signing_and_versions(
        flags.mode,
        &flags.tauri_config,
        flags.expected_version.as_deref(),
        &env,
    )?;
    print_signing_summary(flags.mode, &summary);
    Ok(())
}

/// Prints a concise signing preflight summary.
fn print_signing_summary(mode: ReleaseSigningMode, summary: &ReleaseSigningSummary) {
    println!(
        "Release signing preflight passed (mode={}):\n  - Tauri Ed25519 updater signing: {} (pubkey valid={})\n  - Windows Authenticode signing: {}{}\n  - macOS Developer ID signing & notarization: {}{}",
        mode.as_str(),
        if summary.updater.enabled {
            "enabled"
        } else {
            "disabled"
        },
        summary.updater.pubkey_valid,
        summary.windows.mode,
        summary
            .windows
            .provider
            .map(|p| format!(" ({p})"))
            .unwrap_or_default(),
        summary.macos.mode,
        summary
            .macos
            .notarization_provider
            .map(|p| format!(" ({p})"))
            .unwrap_or_default(),
    );
}

/// Resolved metadata emitted by `preflight-release`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreflightMetadata {
    pub tag: String,
    pub version: String,
    pub draft: bool,
    pub prerelease: bool,
    pub pub_date: String,
    pub commit_sha: String,
    pub windows_sign: bool,
    pub macos_sign: bool,
}

/// Resolves tag, version, prerelease flag, commit SHA, UTC `pub_date`, and validates signing/manifests.
pub fn resolve_and_validate_preflight(
    flags: &PreflightReleaseCliArgs,
    env: &HashMap<String, String>,
) -> Result<PreflightMetadata, String> {
    let (tag, draft) = match flags.event_name.as_str() {
        "workflow_dispatch" => {
            let raw_tag = flags
                .input_tag
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .ok_or_else(|| "Missing --input-tag for workflow_dispatch".to_string())?;
            let draft = match flags.input_draft.as_deref().unwrap_or("true").trim() {
                "true" => true,
                "false" => false,
                other => {
                    return Err(format!(
                        "Invalid --input-draft value \"{other}\"; expected \"true\" or \"false\""
                    ));
                }
            };
            (raw_tag.trim().to_string(), draft)
        }
        "push" => {
            let raw_tag = flags
                .ref_name
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .ok_or_else(|| "Missing --ref-name for tag push".to_string())?;
            (raw_tag.trim().to_string(), false)
        }
        other => {
            return Err(format!(
                "Unsupported --event-name \"{other}\"; expected \"push\" or \"workflow_dispatch\""
            ));
        }
    };
    let parsed_semver = parse_release_tag(&tag)?;
    let version = parsed_semver.to_string();
    let head_sha = run_git(&flags.repo, &["rev-parse", "HEAD"])?;
    if flags.event_name == "workflow_dispatch" {
        let tag_ref = format!("refs/tags/{tag}");
        if let Ok(tag_sha) = run_git(&flags.repo, &["rev-list", "-n", "1", &tag_ref])
            && tag_sha != head_sha
        {
            return Err(format!(
                "Tag {tag} already exists at {tag_sha}, which differs from checked-out commit {head_sha}"
            ));
        }
    }
    let summary = evaluate_signing_and_versions(
        ReleaseSigningMode::Release,
        &flags.tauri_config,
        Some(&version),
        env,
    )?;
    print_signing_summary(ReleaseSigningMode::Release, &summary);
    Ok(PreflightMetadata {
        tag,
        version,
        draft,
        prerelease: !parsed_semver.pre.is_empty(),
        pub_date: Timestamp::now().strftime("%Y-%m-%dT%H:%M:%SZ").to_string(),
        commit_sha: head_sha,
        windows_sign: summary.windows.enabled,
        macos_sign: summary.macos.enabled,
    })
}

/// Runs the `preflight-release` CLI subcommand and appends normalized outputs if `--github-output` is given.
pub fn run_preflight_release(flags: &PreflightReleaseCliArgs) -> Result<(), String> {
    let env: HashMap<String, String> = std::env::vars().collect();
    let meta = resolve_and_validate_preflight(flags, &env)?;
    let lines = format!(
        "tag={}\nversion={}\ndraft={}\nprerelease={}\npub_date={}\ncommit_sha={}\nwindows_sign={}\nmacos_sign={}\n",
        meta.tag,
        meta.version,
        meta.draft,
        meta.prerelease,
        meta.pub_date,
        meta.commit_sha,
        if meta.windows_sign { "1" } else { "0" },
        if meta.macos_sign { "1" } else { "0" },
    );
    if let Some(output_path) = flags.github_output.as_deref() {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(output_path)
            .map_err(|err| format!("Failed to open {}: {err}", output_path.display()))?;
        file.write_all(lines.as_bytes())
            .map_err(|err| format!("Failed to write {}: {err}", output_path.display()))?;
    } else {
        print!("{lines}");
    }
    Ok(())
}
