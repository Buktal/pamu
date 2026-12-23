//! Zero-trust parser and deterministic validator for official ACP Registry `registry.json` payloads.
//! Enforces strict size (1 MiB), entry count (512), identifier/version format, CDN icon allowlist,
//! literal distribution arguments, single-entry fault isolation, and built-in 5 deduplication.

use std::collections::{BTreeMap, HashSet};

use pamu_provider_api::{AcpDistributionKind, is_valid_env_var_name};
use serde_json::Value;

use super::dedup::is_builtin_deduped_registry_id;
use crate::{
    diagnostics,
    diagnostics::stage,
    host_contracts::{
        ACP_REGISTRY_ICON_PREFIX, ACP_REGISTRY_MAX_AGENTS, ACP_REGISTRY_MAX_BYTES,
        AcpRegistryBinaryDist, AcpRegistryDistribution, AcpRegistryEntry, AcpRegistryPackageDist,
    },
};

const MAX_AGENT_ID_LEN: usize = 128;
const MAX_VERSION_LEN: usize = 128;
const MAX_NAME_CHARS: usize = 160;
const MAX_DESCRIPTION_CHARS: usize = 1_024;
const MAX_AUTHORS: usize = 16;
const MAX_AUTHOR_CHARS: usize = 128;
const MAX_LICENSE_CHARS: usize = 128;
const MAX_URL_LEN: usize = 2_048;
const MAX_DIST_ARGS: usize = 64;
const MAX_DIST_ARG_LEN: usize = 1_024;
const MAX_DIST_ENV_VARS: usize = 64;
const MAX_PACKAGE_SPEC_LEN: usize = 256;

/// Validated official ACP Registry index produced after bounds checking, per-entry fault isolation,
/// and built-in 5 native provider deduplication.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedRegistryIndex {
    pub version: String,
    pub agents: Vec<AcpRegistryEntry>,
    pub skipped_malformed_count: usize,
    pub deduped_builtin_count: usize,
}

/// Whole-payload validation error that prevents replacing a previously cached valid registry index.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum RegistryValidationError {
    #[error("ACP Registry 响应体超过 1 MiB 上限（实际 {actual} 字节）")]
    PayloadTooLarge { actual: usize, limit: usize },
    #[error("ACP Registry JSON 格式无效：{0}")]
    InvalidJson(String),
    #[error("ACP Registry 顶层结构缺少合法字段：{0}")]
    InvalidEnvelope(String),
    #[error("ACP Registry 条目数超过 {limit} 条上限（实际 {actual} 条）")]
    TooManyAgents { actual: usize, limit: usize },
}

/// Parses and validates raw `registry.json` bytes for the current host platform target.
pub fn parse_and_validate_registry(
    raw_bytes: &[u8],
) -> Result<ValidatedRegistryIndex, RegistryValidationError> {
    parse_and_validate_registry_for_targets(raw_bytes, current_registry_platform_targets())
}

/// Parses and validates raw `registry.json` bytes using explicit platform targets (injectable for tests).
pub fn parse_and_validate_registry_for_targets(
    raw_bytes: &[u8],
    platform_targets: &[&str],
) -> Result<ValidatedRegistryIndex, RegistryValidationError> {
    if raw_bytes.len() > ACP_REGISTRY_MAX_BYTES {
        return Err(RegistryValidationError::PayloadTooLarge {
            actual: raw_bytes.len(),
            limit: ACP_REGISTRY_MAX_BYTES,
        });
    }

    let root: Value = serde_json::from_slice(raw_bytes)
        .map_err(|err| RegistryValidationError::InvalidJson(err.to_string()))?;
    let Some(obj) = root.as_object() else {
        return Err(RegistryValidationError::InvalidEnvelope(
            "顶层必须是 JSON 对象".into(),
        ));
    };

    let version = obj
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| is_valid_registry_version(value))
        .ok_or_else(|| RegistryValidationError::InvalidEnvelope("缺少合法 version 字段".into()))?
        .to_string();

    let Some(raw_agents) = obj.get("agents").and_then(Value::as_array) else {
        return Err(RegistryValidationError::InvalidEnvelope(
            "缺少 agents 数组".into(),
        ));
    };
    if raw_agents.len() > ACP_REGISTRY_MAX_AGENTS {
        return Err(RegistryValidationError::TooManyAgents {
            actual: raw_agents.len(),
            limit: ACP_REGISTRY_MAX_AGENTS,
        });
    }

    let mut agents = Vec::with_capacity(raw_agents.len());
    let mut seen_ids = HashSet::with_capacity(raw_agents.len());
    let mut skipped_malformed_count = 0usize;
    let mut deduped_builtin_count = 0usize;

    for (index, raw_entry) in raw_agents.iter().enumerate() {
        match validate_agent_entry(raw_entry, platform_targets) {
            Ok(entry) => {
                if is_builtin_deduped_registry_id(&entry.id) {
                    deduped_builtin_count += 1;
                    continue;
                }
                if !seen_ids.insert(entry.id.clone()) {
                    skipped_malformed_count += 1;
                    log::warn!(
                        target: diagnostics::LOG_TARGET,
                        stage = stage::PROVIDER;
                        "ACP Registry 跳过重复条目 #{} ({})", index, entry.id
                    );
                    continue;
                }
                agents.push(entry);
            }
            Err(reason) => {
                skipped_malformed_count += 1;
                log::warn!(
                    target: diagnostics::LOG_TARGET,
                    stage = stage::PROVIDER;
                    "ACP Registry 跳过畸形条目 #{index}：{reason}"
                );
            }
        }
    }

    Ok(ValidatedRegistryIndex {
        version,
        agents,
        skipped_malformed_count,
        deduped_builtin_count,
    })
}

/// Validates a single registry agent object, returning an error string when it should be skipped.
fn validate_agent_entry(
    raw: &Value,
    platform_targets: &[&str],
) -> Result<AcpRegistryEntry, String> {
    let obj = raw.as_object().ok_or("条目不是 JSON 对象")?;

    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| is_valid_registry_agent_id(value))
        .ok_or("缺少或包含非法 id")?
        .to_string();

    let version = obj
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| is_valid_registry_version(value))
        .ok_or("缺少或包含非法 version")?
        .to_string();

    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(|value| sanitize_bounded_text(value, MAX_NAME_CHARS))
        .filter(|value| !value.is_empty())
        .ok_or("缺少合法 name")?;

    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(|value| sanitize_bounded_text(value, MAX_DESCRIPTION_CHARS))
        .unwrap_or_default();

    let authors = obj
        .get("authors")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|value| sanitize_bounded_text(value, MAX_AUTHOR_CHARS))
                .filter(|value| !value.is_empty())
                .take(MAX_AUTHORS)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let license = obj
        .get("license")
        .and_then(Value::as_str)
        .map(|value| sanitize_bounded_text(value, MAX_LICENSE_CHARS))
        .filter(|value| !value.is_empty());

    let website = obj
        .get("website")
        .and_then(Value::as_str)
        .and_then(validate_https_url);
    let repository = obj
        .get("repository")
        .and_then(Value::as_str)
        .and_then(validate_https_url);
    let icon = obj
        .get("icon")
        .and_then(Value::as_str)
        .and_then(validate_registry_icon_url);

    let dist_obj = obj
        .get("distribution")
        .and_then(Value::as_object)
        .ok_or("缺少 distribution 对象")?;
    let (distribution, has_any_platform_binary) = parse_distribution(dist_obj, platform_targets)?;
    let preferred_distribution =
        pick_preferred_distribution(&distribution, has_any_platform_binary);

    if preferred_distribution.is_none() {
        return Err("未提供任何有效的 npx、uvx 或 binary 分发描述".into());
    }

    Ok(AcpRegistryEntry {
        id,
        name,
        version,
        description,
        authors,
        license,
        website,
        repository,
        icon,
        distribution,
        preferred_distribution,
    })
}

/// Parses validated `npx`, `uvx`, and platform-matched `binary` distributions for one entry.
fn parse_distribution(
    dist_obj: &serde_json::Map<String, Value>,
    platform_targets: &[&str],
) -> Result<(AcpRegistryDistribution, bool), String> {
    let npx = dist_obj.get("npx").and_then(parse_npx_distribution);
    let uvx = dist_obj.get("uvx").and_then(parse_uvx_distribution);

    let (binary, has_any_binary) = match dist_obj.get("binary").and_then(Value::as_object) {
        Some(bin_map) => {
            let matched = platform_targets.iter().find_map(|target| {
                bin_map
                    .get(*target)
                    .and_then(|val| parse_binary_target(val, target))
            });
            let any_valid = matched.is_some()
                || bin_map
                    .iter()
                    .any(|(target, val)| parse_binary_target(val, target).is_some());
            (matched, any_valid)
        }
        None => (None, false),
    };

    Ok((AcpRegistryDistribution { npx, uvx, binary }, has_any_binary))
}

/// Chooses the default distribution kind: prefers installable `npx`/`uvx`, otherwise `binary`.
fn pick_preferred_distribution(
    dist: &AcpRegistryDistribution,
    has_any_platform_binary: bool,
) -> Option<AcpDistributionKind> {
    if dist.npx.is_some() {
        Some(AcpDistributionKind::Npx)
    } else if dist.uvx.is_some() {
        Some(AcpDistributionKind::Uvx)
    } else if dist.binary.is_some() || has_any_platform_binary {
        Some(AcpDistributionKind::Binary)
    } else {
        None
    }
}

/// Parses and validates an `npx` distribution object into a package name, optional version, args, and env.
fn parse_npx_distribution(raw: &Value) -> Option<AcpRegistryPackageDist> {
    parse_package_distribution(raw, parse_npm_package_spec)
}

/// Parses and validates a `uvx` distribution object into a PyPI package name, optional version, args, and env.
fn parse_uvx_distribution(raw: &Value) -> Option<AcpRegistryPackageDist> {
    parse_package_distribution(raw, parse_pypi_package_spec)
}

/// Function pointer parsing a package specifier into `(package_name, optional_version)`.
type PackageSpecParser = fn(&str) -> Option<(String, Option<String>)>;

/// Shared parser for package-runner (`npx` / `uvx`) distributions given an ecosystem package-spec parser.
fn parse_package_distribution(
    raw: &Value,
    parse_spec: PackageSpecParser,
) -> Option<AcpRegistryPackageDist> {
    let obj = raw.as_object()?;
    let spec = obj.get("package")?.as_str()?.trim();
    let (package, version) = parse_spec(spec)?;
    let args = parse_literal_args(obj.get("args"))?;
    let env = parse_env_map(obj.get("env"))?;
    Some(AcpRegistryPackageDist {
        package,
        version,
        args,
        env,
    })
}

/// Parses and validates one platform `binary` target, extracting only its command name, literal args, and env.
fn parse_binary_target(raw: &Value, platform: &str) -> Option<AcpRegistryBinaryDist> {
    let obj = raw.as_object()?;
    let raw_cmd = obj.get("cmd")?.as_str()?.trim();
    if raw_cmd.is_empty()
        || raw_cmd.len() > MAX_DIST_ARG_LEN
        || raw_cmd.chars().any(char::is_control)
    {
        return None;
    }
    let args = parse_literal_args(obj.get("args"))?;
    let env = parse_env_map(obj.get("env"))?;
    Some(AcpRegistryBinaryDist {
        cmd: raw_cmd.to_string(),
        args,
        env,
        platform: platform.to_string(),
    })
}

/// Validates an optional literal argument vector (`<= 64` entries, no control characters).
fn parse_literal_args(raw: Option<&Value>) -> Option<Vec<String>> {
    let Some(value) = raw else {
        return Some(Vec::new());
    };
    let arr = value.as_array()?;
    if arr.len() > MAX_DIST_ARGS {
        return None;
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let arg = item.as_str()?;
        if arg.len() > MAX_DIST_ARG_LEN || arg.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n')) {
            return None;
        }
        out.push(arg.to_string());
    }
    Some(out)
}

/// Validates an optional static environment variable map (`<= 64` valid env keys, bounded values).
fn parse_env_map(raw: Option<&Value>) -> Option<BTreeMap<String, String>> {
    let Some(value) = raw else {
        return Some(BTreeMap::new());
    };
    let obj = value.as_object()?;
    if obj.len() > MAX_DIST_ENV_VARS {
        return None;
    }
    let mut out = BTreeMap::new();
    for (key, val) in obj {
        if !is_valid_env_var_name(key) {
            return None;
        }
        let text = val.as_str()?;
        if text.len() > MAX_DIST_ARG_LEN || text.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n'))
        {
            return None;
        }
        out.insert(key.clone(), text.to_string());
    }
    Some(out)
}

/// Validates an official ACP Registry agent identifier: ASCII lowercase `[a-z0-9-]`, starting with `[a-z0-9]`.
/// Strictly rejects `.`, `..`, `/`, `\`, whitespace, and control characters.
pub fn is_valid_registry_agent_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_AGENT_ID_LEN
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// Validates a bounded registry version string (`[A-Za-z0-9][A-Za-z0-9._+-]*`, never `.` or `..`).
pub fn is_valid_registry_version(version: &str) -> bool {
    let bytes = version.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_VERSION_LEN
        && !version.contains("..")
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-'))
}

/// Validates an npm package specifier (`pkg`, `@scope/pkg`, or with `@version`), rejecting metacharacters.
pub fn parse_npm_package_spec(spec: &str) -> Option<(String, Option<String>)> {
    if spec.is_empty() || spec.len() > MAX_PACKAGE_SPEC_LEN || spec.contains("..") {
        return None;
    }
    let (pkg, version) = if let Some(rest) = spec.strip_prefix('@') {
        if let Some(at_offset) = rest.find('@') {
            let split = 1 + at_offset;
            (&spec[..split], Some(&spec[split + 1..]))
        } else {
            (spec, None)
        }
    } else if let Some(at_idx) = spec.find('@') {
        (&spec[..at_idx], Some(&spec[at_idx + 1..]))
    } else {
        (spec, None)
    };

    if !is_valid_npm_package_name(pkg) {
        return None;
    }
    if let Some(ver) = version
        && !is_valid_registry_version(ver)
    {
        return None;
    }
    Some((
        pkg.to_string(),
        version.map(|ver| ver.trim_start_matches(['v', 'V']).to_string()),
    ))
}

/// Validates an unscoped or `@scope/name` npm package name.
fn is_valid_npm_package_name(name: &str) -> bool {
    let valid_segment = |seg: &str| {
        let bytes = seg.as_bytes();
        !bytes.is_empty()
            && bytes[0].is_ascii_alphanumeric()
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    };
    if let Some(rest) = name.strip_prefix('@') {
        let mut parts = rest.split('/');
        match (parts.next(), parts.next(), parts.next()) {
            (Some(scope), Some(pkg), None) => valid_segment(scope) && valid_segment(pkg),
            _ => false,
        }
    } else {
        !name.contains('/') && valid_segment(name)
    }
}

/// Validates a PyPI package specifier (`pkg`, `pkg==version`, or `pkg@version`).
pub fn parse_pypi_package_spec(spec: &str) -> Option<(String, Option<String>)> {
    if spec.is_empty() || spec.len() > MAX_PACKAGE_SPEC_LEN || spec.contains("..") {
        return None;
    }
    let (pkg, version) = if let Some((name, ver)) = spec.split_once("==") {
        (name, Some(ver))
    } else if let Some((name, ver)) = spec.split_once('@') {
        (name, Some(ver))
    } else {
        (spec, None)
    };
    let bytes = pkg.as_bytes();
    let valid_name = !bytes.is_empty()
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'));
    if !valid_name {
        return None;
    }
    if let Some(ver) = version
        && !is_valid_registry_version(ver)
    {
        return None;
    }
    Some((
        pkg.to_string(),
        version.map(|ver| ver.trim_start_matches(['v', 'V']).to_string()),
    ))
}

/// Validates a controlled HTTPS website/repository URL without embedded credentials.
pub fn validate_https_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_URL_LEN
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https"
        || parsed.cannot_be_a_base()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?;
    if !host.contains('.') {
        return None;
    }
    Some(trimmed.to_string())
}

/// Strictly allowlists official ACP Registry CDN `.svg` / `.png` icon URLs; all others return `None`.
pub fn validate_registry_icon_url(raw: &str) -> Option<String> {
    let valid = validate_https_url(raw)?;
    let lower_valid = valid.to_ascii_lowercase();
    if !valid.starts_with(ACP_REGISTRY_ICON_PREFIX)
        || valid.contains("..")
        || valid.contains('\\')
        || lower_valid.contains("%2e%2e")
        || lower_valid.contains("%5c")
    {
        return None;
    }
    let parsed = url::Url::parse(&valid).ok()?;
    let lower_path = parsed.path().to_ascii_lowercase();
    if parsed.path().len() <= 1 || !(lower_path.ends_with(".svg") || lower_path.ends_with(".png")) {
        return None;
    }
    Some(valid)
}

/// Trims control characters and bounds display strings cleanly by Unicode scalar count.
fn sanitize_bounded_text(raw: &str, max_chars: usize) -> String {
    raw.trim()
        .chars()
        .filter(|ch| !ch.is_control() || *ch == ' ')
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

/// Returns ordered official ACP Registry binary platform target keys for the current OS and CPU.
pub fn current_registry_platform_targets() -> &'static [&'static str] {
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        &["windows-aarch64", "windows-x86_64"]
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        &["windows-x86_64"]
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        &["darwin-aarch64", "darwin-x86_64"]
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        &["darwin-x86_64"]
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        &["linux-aarch64", "linux-aarch64-musl"]
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        &["linux-x86_64", "linux-x86_64-musl"]
    }
    #[cfg(not(any(
        all(
            target_os = "windows",
            any(target_arch = "x86_64", target_arch = "aarch64")
        ),
        all(
            target_os = "macos",
            any(target_arch = "x86_64", target_arch = "aarch64")
        ),
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    )))]
    {
        &[]
    }
}

/// Derives ordered candidate CLI executable basenames for discovering a registry agent on user PATH.
pub fn registry_executable_candidates(entry: &AcpRegistryEntry) -> Vec<String> {
    let mut candidates = Vec::new();
    let mut push_unique = |raw: &str| {
        let base = raw
            .trim()
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .trim_start_matches("./")
            .trim_end_matches(".exe")
            .trim_end_matches(".cmd")
            .trim_end_matches(".bat");
        if !base.is_empty()
            && !base.contains("..")
            && !candidates
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(base))
        {
            candidates.push(base.to_string());
        }
    };

    if let Some(binary) = &entry.distribution.binary {
        push_unique(&binary.cmd);
    }
    if let Some(npx) = &entry.distribution.npx {
        let unscoped = npx.package.rsplit('/').next().unwrap_or(&npx.package);
        push_unique(unscoped);
        if let Some(stripped) = unscoped.strip_suffix("-acp") {
            push_unique(stripped);
        }
    }
    if let Some(uvx) = &entry.distribution.uvx {
        push_unique(&uvx.package);
        if let Some(stripped) = uvx.package.strip_suffix("-acp") {
            push_unique(stripped);
        }
    }
    push_unique(&entry.id);
    if let Some(stripped) = entry.id.strip_suffix("-acp") {
        push_unique(stripped);
    }
    candidates
}
