//! Single-source TypeScript constant exports for mid-turn steer and stateless AI text generation.

use std::fmt::Write as _;

use crate::{
    GIT_AI_COMMIT_LOG_MAX_BYTES, GIT_AI_DIFF_MAX_BYTES, GIT_AI_PR_TEMPLATE_MAX_BYTES,
    GIT_AI_RECENT_SUBJECTS_LIMIT, GIT_AI_STAT_MAX_BYTES, MAX_CONCURRENT_TEXT_GENERATIONS,
    MAX_GENERATED_COMMIT_MESSAGE_BYTES, MAX_GENERATED_PR_BODY_BYTES, MAX_GENERATED_PR_TITLE_CHARS,
    TEXT_GENERATION_MAX_OUTPUT_BYTES, TEXT_GENERATION_MAX_PROMPT_BYTES, TEXT_GENERATION_TIMEOUT_MS,
    model::MAX_STEERS_PER_TURN,
};

/// Appends single-source numeric constants for mid-turn steering and stateless AI text generation.
pub(super) fn push_text_gen_and_steer_consts(out: &mut String) {
    let entries: &[(&str, u64)] = &[
        ("MAX_STEERS_PER_TURN", MAX_STEERS_PER_TURN as u64),
        ("TEXT_GENERATION_TIMEOUT_MS", TEXT_GENERATION_TIMEOUT_MS),
        (
            "TEXT_GENERATION_MAX_PROMPT_BYTES",
            TEXT_GENERATION_MAX_PROMPT_BYTES as u64,
        ),
        (
            "TEXT_GENERATION_MAX_OUTPUT_BYTES",
            TEXT_GENERATION_MAX_OUTPUT_BYTES as u64,
        ),
        (
            "MAX_CONCURRENT_TEXT_GENERATIONS",
            MAX_CONCURRENT_TEXT_GENERATIONS as u64,
        ),
        ("GIT_AI_STAT_MAX_BYTES", GIT_AI_STAT_MAX_BYTES as u64),
        ("GIT_AI_DIFF_MAX_BYTES", GIT_AI_DIFF_MAX_BYTES as u64),
        (
            "GIT_AI_COMMIT_LOG_MAX_BYTES",
            GIT_AI_COMMIT_LOG_MAX_BYTES as u64,
        ),
        (
            "GIT_AI_PR_TEMPLATE_MAX_BYTES",
            GIT_AI_PR_TEMPLATE_MAX_BYTES as u64,
        ),
        (
            "GIT_AI_RECENT_SUBJECTS_LIMIT",
            GIT_AI_RECENT_SUBJECTS_LIMIT as u64,
        ),
        (
            "MAX_GENERATED_COMMIT_MESSAGE_BYTES",
            MAX_GENERATED_COMMIT_MESSAGE_BYTES as u64,
        ),
        (
            "MAX_GENERATED_PR_TITLE_CHARS",
            MAX_GENERATED_PR_TITLE_CHARS as u64,
        ),
        (
            "MAX_GENERATED_PR_BODY_BYTES",
            MAX_GENERATED_PR_BODY_BYTES as u64,
        ),
    ];
    for &(name, value) in entries {
        writeln!(out, "export const {name} = {value};").expect("write text-gen constant");
    }
}
