//! Prompt builders, JSON Schemas, and strict output parsers for commit message and PR draft generation.

use serde::Deserialize;
use serde_json::json;

use pamu_provider_api::TEXT_GENERATION_MAX_PROMPT_BYTES;

use super::{
    GeneratedCommitMessage, GeneratedPullRequestDraft, MAX_GENERATED_COMMIT_MESSAGE_BYTES,
    MAX_GENERATED_PR_BODY_BYTES, MAX_GENERATED_PR_TITLE_CHARS,
    git_context::{CommitGenerationContext, PullRequestGenerationContext, truncate_with_marker},
};

/// JSON Schema enforced for commit message generation (`{ "subject": string, "body": string }`).
pub(super) fn commit_message_json_schema() -> String {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["subject", "body"],
        "properties": {
            "subject": { "type": "string" },
            "body": { "type": "string" }
        }
    })
    .to_string()
}

/// JSON Schema enforced for pull request draft generation (`{ "title": string, "body": string }`).
pub(super) fn pr_draft_json_schema() -> String {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "body"],
        "properties": {
            "title": { "type": "string" },
            "body": { "type": "string" }
        }
    })
    .to_string()
}

/// Builds `(system_prompt, user_prompt)` for stateless commit message generation.
pub(super) fn build_commit_prompts(ctx: &CommitGenerationContext) -> (String, String) {
    let system = [
        "You write concise, accurate Git commit messages from a repository diff.",
        "Return ONLY a JSON object with keys `subject` (single line, imperative, <= 72 chars, no trailing period) and `body` (optional concise bullet list or empty string).",
        "Match the repository's recent commit style when provided (such as Conventional Commits `type(scope): summary`).",
        "Do not wrap the JSON in explanations. Do not invent changes not present in the diff.",
    ]
    .join("\n");

    let mut sections = Vec::new();
    if let Some(branch) = ctx.branch.as_deref() {
        sections.push(format!("Branch: {branch}"));
    }
    if !ctx.recent_subjects.is_empty() {
        sections.push(format!(
            "Recent commit subjects (for style):\n{}",
            ctx.recent_subjects
                .iter()
                .map(|s| format!("- {s}"))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    if let Some(prev) = ctx.amend_previous_message.as_deref() {
        sections.push(format!("Previous commit message being amended:\n{prev}"));
    }
    if !ctx.diff_stat.is_empty() {
        sections.push(format!("Diff summary:\n{}", ctx.diff_stat));
    }
    if !ctx.diff_patch.is_empty() {
        sections.push(format!("Diff patch:\n{}", ctx.diff_patch));
    }
    let user = truncate_with_marker(&sections.join("\n\n"), TEXT_GENERATION_MAX_PROMPT_BYTES);
    (system, user)
}

/// Builds `(system_prompt, user_prompt)` for stateless PR title and body generation.
pub(super) fn build_pr_prompts(
    ctx: &PullRequestGenerationContext,
    locale: Option<&str>,
) -> (String, String) {
    let lang_hint = if locale
        .map(str::trim)
        .is_some_and(|l| l.to_ascii_lowercase().starts_with("zh"))
    {
        "Write the PR description in Simplified Chinese while keeping code identifiers and technical terms accurate."
    } else {
        "Write the PR title and description in clear, concise English."
    };
    let system = [
        "You write concise, accurate GitHub pull request titles and Markdown descriptions.",
        "Return ONLY a JSON object with keys `title` (<= 80 chars, concise summary) and `body` (Markdown).",
        lang_hint,
        "If a repository PR template is provided, fill in its sections cleanly. Otherwise use `## Summary` (concise bullets) and `## Testing`.",
        "Do not fabricate test results or changes that are not in the commits or diff.",
    ]
    .join("\n");

    let mut sections = vec![format!(
        "Branch: `{}` -> `{}`",
        ctx.head_branch, ctx.base_branch
    )];
    if !ctx.commit_log.is_empty() {
        sections.push(format!("Commits:\n{}", ctx.commit_log));
    }
    if !ctx.diff_stat.is_empty() {
        sections.push(format!("Diff summary:\n{}", ctx.diff_stat));
    }
    if !ctx.diff_patch.is_empty() {
        sections.push(format!("Diff patch:\n{}", ctx.diff_patch));
    }
    if let Some(template) = ctx.pr_template.as_deref() {
        sections.push(format!("Repository PR template:\n{template}"));
    }
    let user = truncate_with_marker(&sections.join("\n\n"), TEXT_GENERATION_MAX_PROMPT_BYTES);
    (system, user)
}

/// Extracts and parses a JSON object from raw model output, stripping optional Markdown code fences.
pub(super) fn decode_json_object<T: for<'de> Deserialize<'de>>(raw: &str) -> Result<T, String> {
    let trimmed = raw.trim();
    if let Ok(parsed) = serde_json::from_str::<T>(trimmed) {
        return Ok(parsed);
    }
    let stripped = strip_markdown_fence(trimmed);
    if let Ok(parsed) = serde_json::from_str::<T>(stripped) {
        return Ok(parsed);
    }
    if let (Some(start), Some(end)) = (stripped.find('{'), stripped.rfind('}'))
        && start < end
        && let Ok(parsed) = serde_json::from_str::<T>(&stripped[start..=end])
    {
        return Ok(parsed);
    }
    Err("Model response did not contain a valid JSON object".into())
}

/// Strips a single outer ```json ... ``` or ``` ... ``` Markdown code fence when present.
fn strip_markdown_fence(text: &str) -> &str {
    let trimmed = text.trim();
    let Some(rest) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let after_lang = rest.find('\n').map(|idx| &rest[idx + 1..]).unwrap_or(rest);
    after_lang
        .strip_suffix("```")
        .map(str::trim)
        .unwrap_or(after_lang.trim())
}

/// Normalizes CRLF line endings to LF and trims outer whitespace.
fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").trim().to_string()
}

/// Raw JSON schema response for commit message generation.
#[derive(Deserialize)]
struct RawCommitMessageJson {
    subject: String,
    #[serde(default)]
    body: String,
}

/// Parses and clamps a provider's commit message output (JSON or plain-text fallback).
pub(super) fn parse_commit_message_output(raw: &str) -> Result<GeneratedCommitMessage, String> {
    let combined = match decode_json_object::<RawCommitMessageJson>(raw) {
        Ok(parsed) => {
            let subject = normalize_newlines(&parsed.subject)
                .lines()
                .next()
                .unwrap_or_default()
                .trim()
                .to_string();
            let body = normalize_newlines(&parsed.body);
            if subject.is_empty() {
                return Err("Generated commit subject was empty".into());
            }
            if body.is_empty() {
                subject
            } else {
                format!("{subject}\n\n{body}")
            }
        }
        Err(_) => {
            let plain = normalize_newlines(strip_markdown_fence(raw));
            if plain.is_empty() {
                return Err("Generated commit message was empty".into());
            }
            plain
        }
    };
    let clamped = if combined.len() <= MAX_GENERATED_COMMIT_MESSAGE_BYTES {
        combined
    } else {
        let end = combined.floor_char_boundary(MAX_GENERATED_COMMIT_MESSAGE_BYTES);
        combined[..end].trim_end().to_string()
    };
    Ok(GeneratedCommitMessage { message: clamped })
}

/// Raw JSON schema response for PR draft generation.
#[derive(Deserialize)]
struct RawPrDraftJson {
    title: String,
    #[serde(default)]
    body: String,
}

/// Parses and clamps a provider's PR draft JSON output.
pub(super) fn parse_pr_draft_output(raw: &str) -> Result<GeneratedPullRequestDraft, String> {
    let parsed: RawPrDraftJson = decode_json_object(raw)?;
    let raw_title = normalize_newlines(&parsed.title)
        .lines()
        .next()
        .unwrap_or_default()
        .trim()
        .to_string();
    if raw_title.is_empty() {
        return Err("Generated pull request title was empty".into());
    }
    let title: String = raw_title
        .chars()
        .take(MAX_GENERATED_PR_TITLE_CHARS)
        .collect();
    let raw_body = normalize_newlines(&parsed.body);
    let body = if raw_body.len() <= MAX_GENERATED_PR_BODY_BYTES {
        raw_body
    } else {
        let end = raw_body.floor_char_boundary(MAX_GENERATED_PR_BODY_BYTES);
        raw_body[..end].trim_end().to_string()
    };
    Ok(GeneratedPullRequestDraft { title, body })
}
