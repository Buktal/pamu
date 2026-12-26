//! Shared skill invocation formatting helpers reused across adapter wire projections.

use pamu_provider_api::SkillReference;

/// Formats a non-inline skill invocation pointer referencing a verified `SKILL.md` path.
pub fn format_invoked_skill_pointer(name: &str, resolved_path: &str, explicit: bool) -> String {
    if explicit {
        format!("[User explicitly invoked skill \"{name}\": {resolved_path}]")
    } else {
        format!("[User invoked skill \"{name}\": {resolved_path}]")
    }
}

/// Formats verified `SKILL.md` path pointers for all skills carrying a non-empty `resolved_path`.
pub fn format_invoked_skill_pointers(skills: &[SkillReference]) -> Vec<String> {
    skills
        .iter()
        .filter_map(|skill| {
            let path = skill.resolved_path.as_deref().filter(|p| !p.is_empty())?;
            Some(format_invoked_skill_pointer(&skill.name, path, false))
        })
        .collect()
}
