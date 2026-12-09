//! Pre-flight Node.js version verification against npm `engines.node` before `npm`/`pnpm`
//! global upgrades, plus `npm`/`node` availability verification before npm-based installs.
//!
//! Fails closed only when both local `node --version` and registry `engines.node` parse cleanly
//! and the range evaluates to `Some(false)`; offline or unparseable metadata fails open.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use pamu_adapter_support::process;
use serde::Deserialize;
use tokio::time::timeout;

use pamu_agent_runtime::host_contracts::BuiltinDriver;

/// Network timeout for querying `https://registry.npmjs.org/<pkg>/latest`.
const REGISTRY_TIMEOUT: Duration = Duration::from_secs(5);

/// Local probe timeout for running `node --version` / `npm --version`.
const LOCAL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Structured mismatch returned when local Node.js does not satisfy a package's `engines.node`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeRequirementGap {
    pub package: String,
    pub target_version: Option<String>,
    pub required_range: String,
    pub current_version: String,
}

impl NodeRequirementGap {
    /// Formats an actionable user-facing error message explaining the Node.js requirement mismatch.
    pub fn format_error(&self, driver_display_name: &str) -> String {
        let pkg_label = match &self.target_version {
            Some(ver) => format!("{}@{ver}", self.package),
            None => self.package.clone(),
        };
        format!(
            "{driver_display_name}（{pkg_label}）需要 Node.js {}，但当前检测到 v{}。请先升级 Node.js 后再重试更新。",
            self.required_range, self.current_version
        )
    }
}

/// Minimal npm package version metadata returned by `https://registry.npmjs.org/<pkg>/latest`.
#[derive(Debug, Deserialize)]
struct NpmLatestMetadata {
    version: Option<String>,
    engines: Option<NpmEngines>,
}

#[derive(Debug, Deserialize)]
struct NpmEngines {
    node: Option<String>,
}

/// Verifies local `node` and `npm` binaries are discoverable before running an npm-based install.
pub async fn ensure_npm_and_node_available(anchor_dir: Option<&str>) -> Result<(), String> {
    let node_path = resolve_runtime_binary("node", anchor_dir).ok_or_else(|| {
        "未检测到 Node.js，请先安装 Node.js（含 npm）后再安装此 Provider".to_string()
    })?;
    let npm_path = resolve_runtime_binary("npm", anchor_dir)
        .ok_or_else(|| "未检测到 npm，请确认 Node.js 与 npm 已正确安装并在 PATH 中".to_string())?;

    let mut node_cmd = process::command(&node_path);
    node_cmd.arg("--version").stdin(Stdio::null());
    let node_out = timeout(LOCAL_PROBE_TIMEOUT, node_cmd.output())
        .await
        .map_err(|_| "探测 Node.js 版本超时".to_string())?
        .map_err(|err| format!("无法执行 Node.js：{err}"))?;
    if !node_out.status.success() {
        return Err("Node.js 不可用，请检查本机 Node.js 安装".into());
    }

    let mut npm_cmd = process::command(&npm_path);
    npm_cmd.arg("--version").stdin(Stdio::null());
    let npm_out = timeout(LOCAL_PROBE_TIMEOUT, npm_cmd.output())
        .await
        .map_err(|_| "探测 npm 版本超时".to_string())?
        .map_err(|err| format!("无法执行 npm：{err}"))?;
    if !npm_out.status.success() {
        return Err("npm 不可用，请检查本机 npm 安装".into());
    }
    Ok(())
}

/// Performs the live pre-flight Node.js `engines.node` check before an `npm` or `pnpm` upgrade.
/// Returns `Ok(())` on match or when offline/unparseable (fail-open), and `Err(message)` on mismatch.
pub async fn verify_node_requirement_for_upgrade(
    driver: BuiltinDriver,
    anchor_dir: Option<&str>,
) -> Result<(), String> {
    let Some(package) = driver.npm_package() else {
        return Ok(());
    };
    let Some(current_node) = probe_local_node_version(anchor_dir).await else {
        return Ok(());
    };
    let Some((target_version, required_range)) = fetch_latest_engines_node(package).await else {
        return Ok(());
    };
    evaluate_node_requirement(
        driver.display_name(),
        package,
        target_version.as_deref(),
        &required_range,
        &current_node,
    )
    .map_err(|gap| gap.format_error(driver.display_name()))
}

/// Pure decision function evaluating `current_version` against `required_range` with fail-open semantics.
pub fn evaluate_node_requirement(
    _driver_display_name: &str,
    package: &str,
    target_version: Option<&str>,
    required_range: &str,
    current_version: &str,
) -> Result<(), NodeRequirementGap> {
    match node_range_satisfied(required_range, current_version) {
        Some(false) => Err(NodeRequirementGap {
            package: package.to_string(),
            target_version: target_version.map(str::to_string),
            required_range: required_range.trim().to_string(),
            current_version: current_version.trim().trim_start_matches('v').to_string(),
        }),
        Some(true) | None => Ok(()),
    }
}

/// Fetches `(version, engines.node)` for `<package>/latest` from the public npm registry.
async fn fetch_latest_engines_node(package: &str) -> Option<(Option<String>, String)> {
    let encoded_pkg = package.replace('/', "%2f");
    let url = format!("https://registry.npmjs.org/{encoded_pkg}/latest");
    let client = reqwest::Client::builder()
        .timeout(REGISTRY_TIMEOUT)
        .user_agent("pamu-desktop-installer")
        .build()
        .ok()?;
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let meta: NpmLatestMetadata = response.json().await.ok()?;
    let range = meta.engines?.node?.trim().to_string();
    (!range.is_empty()).then_some((meta.version, range))
}

/// Probes `node --version` using the sibling `node` next to `anchor_dir` first, then `PATH`.
async fn probe_local_node_version(anchor_dir: Option<&str>) -> Option<String> {
    let node_path = resolve_runtime_binary("node", anchor_dir)?;
    let mut cmd = process::command(&node_path);
    cmd.arg("--version").stdin(Stdio::null());
    let output = timeout(LOCAL_PROBE_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    extract_semver_token(&stdout)
}

/// Resolves `node` or `npm` from `anchor_dir` first, falling back to `PATH`.
fn resolve_runtime_binary(name: &str, anchor_dir: Option<&str>) -> Option<PathBuf> {
    let candidates: Vec<String> = if cfg!(windows) {
        if name == "node" {
            vec!["node.exe".into()]
        } else {
            vec![format!("{name}.cmd"), format!("{name}.exe")]
        }
    } else {
        vec![name.to_string()]
    };

    if let Some(dir) = anchor_dir.filter(|s| !s.is_empty()) {
        let base = Path::new(dir);
        for candidate_name in &candidates {
            let candidate = base.join(candidate_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    let path_env = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_env) {
        for candidate_name in &candidates {
            let candidate = dir.join(candidate_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Extracts the first `major.minor.patch` token from command output such as `v22.14.0`.
fn extract_semver_token(raw: &str) -> Option<String> {
    for word in raw.split_whitespace() {
        let trimmed = word.trim().trim_start_matches('v');
        if parse_core_semver(trimmed).is_some() {
            return Some(trimmed.to_string());
        }
    }
    None
}

type CoreVersion = [u64; 3];

#[derive(Clone, Copy, Debug)]
enum Bound {
    Ge(CoreVersion),
    Gt(CoreVersion),
    Le(CoreVersion),
    Lt(CoreVersion),
}

impl Bound {
    fn admits(self, version: CoreVersion) -> bool {
        match self {
            Self::Ge(b) => version >= b,
            Self::Gt(b) => version > b,
            Self::Le(b) => version <= b,
            Self::Lt(b) => version < b,
        }
    }
}

/// Evaluates whether `version` satisfies an npm semver `range` expression.
/// Supports `||`, AND-separated comparators, hyphen ranges (`a - b`), `^`, `~`, `>=`, `<=`, `>`, `<`, `=`,
/// and wildcards (`x`, `X`, `*`). Returns `None` when syntax is unrecognized so callers fail open.
pub fn node_range_satisfied(range: &str, version: &str) -> Option<bool> {
    let parsed_version = parse_core_semver(version.trim().trim_start_matches('v'))?;
    let mut saw_unknown = false;
    let mut saw_branch = false;

    for branch in range.split("||") {
        let trimmed = branch.trim();
        if trimmed.is_empty() {
            continue;
        }
        saw_branch = true;
        match comparator_set_admits(trimmed, parsed_version) {
            Some(true) => return Some(true),
            Some(false) => {}
            None => saw_unknown = true,
        }
    }

    if !saw_branch || saw_unknown {
        None
    } else {
        Some(false)
    }
}

/// Parses a `major.minor.patch` core semver tuple, ignoring optional prerelease or build metadata.
fn parse_core_semver(raw: &str) -> Option<CoreVersion> {
    let core = raw.split(['-', '+']).next()?;
    let mut iter = core.split('.');
    let major = iter.next()?.parse().ok()?;
    let minor = iter.next()?.parse().ok()?;
    let patch = iter.next()?.parse().ok()?;
    if iter.next().is_some() {
        return None;
    }
    Some([major, minor, patch])
}

/// Evaluates one space-separated AND comparator set (or `low - high` hyphen range).
fn comparator_set_admits(set: &str, version: CoreVersion) -> Option<bool> {
    let tokens: Vec<&str> = set.split_whitespace().collect();
    if tokens.is_empty() {
        return None;
    }
    let mut bounds = Vec::new();
    if let [low, "-", high] = tokens.as_slice() {
        bounds.extend(build_comparator(">=", &parse_partial_version(low)?)?);
        bounds.extend(build_comparator("<=", &parse_partial_version(high)?)?);
    } else {
        let mut pending_op: Option<&str> = None;
        for token in tokens {
            let (op, rest) = split_operator(token);
            let effective_op = match pending_op.take() {
                Some(_) if !op.is_empty() => return None,
                Some(prev) => prev,
                None => op,
            };
            if rest.is_empty() {
                pending_op = Some(effective_op);
                continue;
            }
            let partial = parse_partial_version(rest)?;
            bounds.extend(build_comparator(effective_op, &partial)?);
        }
        if pending_op.is_some() {
            return None;
        }
    }
    Some(bounds.into_iter().all(|b| b.admits(version)))
}

/// Splits a leading comparator operator (`>=`, `<=`, `>`, `<`, `=`, `^`, `~`) from a token.
fn split_operator(token: &str) -> (&str, &str) {
    for op in [">=", "<=", ">", "<", "=", "^", "~"] {
        if let Some(rest) = token.strip_prefix(op) {
            return (op, rest);
        }
    }
    ("", token)
}

/// Parses a partial or wildcard version (`20`, `20.19`, `20.19.0`, `20.x`, `*`) into 0..=3 numbers.
fn parse_partial_version(raw: &str) -> Option<Vec<u64>> {
    let core = raw.trim_start_matches('v').split(['-', '+']).next()?;
    if core.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for segment in core.split('.') {
        if matches!(segment, "x" | "X" | "*") {
            break;
        }
        parts.push(segment.parse().ok()?);
    }
    (parts.len() <= 3).then_some(parts)
}

/// Converts an operator and partial version segments into inclusive/exclusive `Bound` constraints.
fn build_comparator(op: &str, parts: &[u64]) -> Option<Vec<Bound>> {
    let at = |idx: usize| parts.get(idx).copied().unwrap_or(0);
    let floor = [at(0), at(1), at(2)];
    let next_bump = || {
        let mut core = floor;
        core[parts.len() - 1] += 1;
        for slot in core.iter_mut().skip(parts.len()) {
            *slot = 0;
        }
        core
    };
    if parts.is_empty() {
        return matches!(op, "" | "=" | ">=" | "<=" | "^" | "~").then(Vec::new);
    }
    let exact = parts.len() == 3;
    Some(match op {
        "" | "=" if exact => vec![Bound::Ge(floor), Bound::Le(floor)],
        "" | "=" => vec![Bound::Ge(floor), Bound::Lt(next_bump())],
        ">=" => vec![Bound::Ge(floor)],
        ">" if exact => vec![Bound::Gt(floor)],
        ">" => vec![Bound::Ge(next_bump())],
        "<" => vec![Bound::Lt(floor)],
        "<=" if exact => vec![Bound::Le(floor)],
        "<=" => vec![Bound::Lt(next_bump())],
        "~" if parts.len() == 1 => vec![Bound::Ge(floor), Bound::Lt([at(0) + 1, 0, 0])],
        "~" => vec![Bound::Ge(floor), Bound::Lt([at(0), at(1) + 1, 0])],
        "^" => {
            let upper = if at(0) > 0 || parts.len() == 1 {
                [at(0) + 1, 0, 0]
            } else if at(1) > 0 || parts.len() == 2 {
                [0, at(1) + 1, 0]
            } else {
                [0, 0, at(2) + 1]
            };
            vec![Bound::Ge(floor), Bound::Lt(upper)]
        }
        _ => return None,
    })
}
