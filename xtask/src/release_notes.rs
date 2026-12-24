//! Single-source release notes generator wrapping `git-cliff` and `.config/cliff.toml`.
//! Resolves the previous release tag while excluding tags on `HEAD` so both tagged releases
//! and unreleased drafts on pre-release commits compute the exact changelog range.

use std::{
    ffi::OsStr,
    fs,
    path::{self, Path},
    process::{Command, Output},
};

use crate::cli::GenerateReleaseNotesCliArgs;

/// Runs a short-lived CLI tool inside `repo_dir` without pulling tokio/reqwest into `xtask`.
#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
pub(crate) fn run_command<S: AsRef<OsStr>>(
    program: &str,
    args: &[S],
    repo_dir: &Path,
) -> Result<Output, String> {
    Command::new(program)
        .args(args)
        .current_dir(repo_dir)
        .output()
        .map_err(|err| format!("Failed to spawn {program}: {err}"))
}

/// Runs a Git command inside `repo_dir` and returns trimmed UTF-8 stdout.
pub(crate) fn run_git(repo_dir: &Path, args: &[&str]) -> Result<String, String> {
    let output = run_command("git", args, repo_dir)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "git {} failed (exit {:?}): {}",
            args.join(" "),
            output.status.code(),
            stderr.trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Resolves the latest merged `v[0-9]*` tag strictly before `HEAD`.
fn resolve_previous_tag(repo_dir: &Path) -> Result<String, String> {
    let head_commit = run_git(repo_dir, &["rev-parse", "HEAD"])?;
    let merged = run_git(
        repo_dir,
        &[
            "-c",
            "versionsort.suffix=-",
            "tag",
            "--merged",
            "HEAD",
            "--list",
            "v[0-9]*",
            "--sort=-v:refname",
        ],
    )?;
    for candidate in merged
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let target_spec = format!("{candidate}^{{commit}}");
        if run_git(repo_dir, &["rev-parse", &target_spec])? != head_commit {
            return Ok(candidate.to_string());
        }
    }
    Ok(String::new())
}

/// Escapes regex metacharacters so tag strings match literally inside `git-cliff --tag-pattern`.
fn escape_regex_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Generates Markdown release notes for `tag` in `repo_dir`, optionally writing to `output_path`.
pub fn generate_release_notes(
    repo_dir: &Path,
    tag: &str,
    config_path: &Path,
    output_path: Option<&Path>,
) -> Result<String, String> {
    if tag.trim().is_empty() {
        return Err("Missing required --tag value for release notes".to_string());
    }
    let prev_tag = resolve_previous_tag(repo_dir)?;
    let tag_ref = format!("refs/tags/{tag}");
    let tag_exists = run_command("git", &["rev-parse", "-q", "--verify", &tag_ref], repo_dir)?
        .status
        .success();

    let abs_config = path::absolute(config_path)
        .map_err(|err| format!("Failed to resolve {}: {err}", config_path.display()))?;
    let abs_repo = path::absolute(repo_dir)
        .map_err(|err| format!("Failed to resolve {}: {err}", repo_dir.display()))?;

    let tag_pattern = if tag_exists {
        if prev_tag.is_empty() {
            format!("^{}$", escape_regex_literal(tag))
        } else {
            format!(
                "^({}|{})$",
                escape_regex_literal(&prev_tag),
                escape_regex_literal(tag)
            )
        }
    } else if prev_tag.is_empty() {
        "^$".to_string()
    } else {
        format!("^{}$", escape_regex_literal(&prev_tag))
    };

    let mut cliff_args = vec![
        "--config".to_string(),
        abs_config.to_string_lossy().into_owned(),
        "--repository".to_string(),
        abs_repo.to_string_lossy().into_owned(),
        "--tag-pattern".to_string(),
        tag_pattern,
    ];
    if tag_exists {
        cliff_args.push("--latest".to_string());
    } else {
        cliff_args.push("--unreleased".to_string());
        cliff_args.push("--tag".to_string());
        cliff_args.push(tag.to_string());
    }

    let output = run_command("git-cliff", &cliff_args, &abs_repo)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        return Err(format!(
            "git-cliff failed (exit {:?}): {detail}",
            output.status.code()
        ));
    }
    let markdown = String::from_utf8(output.stdout)
        .map_err(|err| format!("git-cliff emitted non-UTF-8 output: {err}"))?;
    if let Some(dest) = output_path {
        fs::write(dest, &markdown)
            .map_err(|err| format!("Failed to write {}: {err}", dest.display()))?;
    }
    Ok(markdown)
}

/// Runs the `generate-release-notes` CLI subcommand.
pub fn run_generate_release_notes(flags: &GenerateReleaseNotesCliArgs) -> Result<(), String> {
    let markdown = generate_release_notes(
        &flags.repo,
        &flags.tag,
        &flags.config,
        flags.output.as_deref(),
    )?;
    if flags.output.is_none() {
        print!("{markdown}");
    }
    Ok(())
}
