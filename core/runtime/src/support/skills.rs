//! Single-source normalization for caller-supplied `SkillReference` lists persisted or dispatched
//! across turns, composer drafts, and queued follow-ups.

use std::collections::HashSet;

use pamu_provider_api::{MAX_TURN_SKILLS, SkillReference};

/// Trims skill names/paths, strips ephemeral host `resolved_path`, deduplicates case-insensitively,
/// and enforces `MAX_TURN_SKILLS`.
pub(crate) fn normalize_and_strip_turn_skills(skills: &mut Vec<SkillReference>) {
    let mut seen = HashSet::new();
    let mut cleaned = Vec::with_capacity(skills.len().min(MAX_TURN_SKILLS));
    for mut skill in skills.drain(..) {
        let name = skill.name.trim().to_string();
        if name.is_empty() {
            continue;
        }
        let key = name.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }
        skill.name = name;
        skill.path = skill
            .path
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        skill.resolved_path = None;
        cleaned.push(skill);
        if cleaned.len() >= MAX_TURN_SKILLS {
            break;
        }
    }
    *skills = cleaned;
}
