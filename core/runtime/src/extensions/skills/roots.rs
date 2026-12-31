//! Allowlisted workspace and user-global skill root directory descriptors and effective path
//! resolution helpers shared by skill discovery and client-supplied path validation.

use std::path::{Path, PathBuf};

use crate::extensions::ProviderConfigRoots;

/// Descriptor for one standard skill root directory.
pub(super) struct SkillRootSpec {
    pub(super) relative_dir: &'static str,
    pub(super) source_label: &'static str,
    pub(super) recognized_by: &'static [&'static str],
}

// Provider-specific roots precede shared fallback roots so per-provider overrides win within a scope.
pub(super) const WORKSPACE_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        relative_dir: ".codex/skills",
        source_label: ".codex/skills",
        recognized_by: &["codex"],
    },
    SkillRootSpec {
        relative_dir: ".opencode/skills",
        source_label: ".opencode/skills",
        recognized_by: &["opencode"],
    },
    SkillRootSpec {
        relative_dir: ".pi/skills",
        source_label: ".pi/skills",
        recognized_by: &["pi"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/antigravity/skills",
        source_label: ".gemini/antigravity/skills",
        recognized_by: &["antigravity"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/skills",
        source_label: ".gemini/skills",
        recognized_by: &["antigravity", "acp"],
    },
    SkillRootSpec {
        relative_dir: ".claude/skills",
        source_label: ".claude/skills",
        recognized_by: &["claude", "opencode"],
    },
    SkillRootSpec {
        relative_dir: ".agents/skills",
        source_label: ".agents/skills",
        recognized_by: &["claude", "codex", "opencode", "pi", "antigravity", "acp"],
    },
];

// Provider-specific roots precede shared fallback roots so per-provider overrides win within user scope.
pub(super) const USER_SKILL_ROOTS: &[SkillRootSpec] = &[
    SkillRootSpec {
        relative_dir: ".codex/skills",
        source_label: "~/.codex/skills",
        recognized_by: &["codex"],
    },
    SkillRootSpec {
        relative_dir: ".config/opencode/skills",
        source_label: "~/.config/opencode/skills",
        recognized_by: &["opencode"],
    },
    SkillRootSpec {
        relative_dir: ".pi/agent/skills",
        source_label: "~/.pi/agent/skills",
        recognized_by: &["pi"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/antigravity/skills",
        source_label: "~/.gemini/antigravity/skills",
        recognized_by: &["antigravity"],
    },
    SkillRootSpec {
        relative_dir: ".gemini/skills",
        source_label: "~/.gemini/skills",
        recognized_by: &["antigravity", "acp"],
    },
    SkillRootSpec {
        relative_dir: ".claude/skills",
        source_label: "~/.claude/skills",
        recognized_by: &["claude", "opencode"],
    },
    SkillRootSpec {
        relative_dir: ".agents/skills",
        source_label: "~/.agents/skills",
        recognized_by: &["claude", "codex", "opencode", "pi", "antigravity", "acp"],
    },
];

/// Canonical home-relative directories of allowlisted user-global skill roots.
pub const USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS: &[&str] = &[
    ".codex/skills",
    ".config/opencode/skills",
    ".pi/agent/skills",
    ".gemini/antigravity/skills",
    ".gemini/skills",
    ".claude/skills",
    ".agents/skills",
];

/// Joins a slash-delimited relative directory onto `base`.
pub(super) fn join_relative_dir(base: &Path, relative_dir: &str) -> PathBuf {
    let mut joined = base.to_path_buf();
    for seg in relative_dir.split('/') {
        joined.push(seg);
    }
    joined
}

/// Resolves the effective user-global skill directory for `spec` from `roots` and optional canonical home.
pub(super) fn effective_user_root_for_spec(
    roots: &ProviderConfigRoots,
    canonical_home: Option<&Path>,
    spec: &SkillRootSpec,
) -> Option<PathBuf> {
    match spec.relative_dir {
        ".claude/skills" => roots.effective_claude_dir().map(|d| d.join("skills")),
        ".codex/skills" => roots.effective_codex_dir().map(|d| d.join("skills")),
        ".config/opencode/skills" => roots.effective_opencode_dir().map(|d| d.join("skills")),
        ".pi/agent/skills" => roots.effective_pi_agent_dir().map(|d| d.join("skills")),
        ".gemini/antigravity/skills" => roots
            .antigravity_profile_dir
            .as_ref()
            .map(|d| d.join("skills"))
            .or_else(|| canonical_home.map(|home| join_relative_dir(home, spec.relative_dir))),
        rel => canonical_home.map(|home| join_relative_dir(home, rel)),
    }
}
