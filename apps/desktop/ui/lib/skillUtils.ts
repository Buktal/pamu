/**
 * Shared `$` skill-mention ranking, token formatting, and disabled-skill filtering helpers.
 * Pure, host-independent helpers without business-feature or i18n imports.
 */
import type { SkillEntry } from "@pamu/contracts";

// Toggles a user-global skill name in the sorted deduplicated disabled-skills list.
export function toggleDisabledUserSkillList(
  current: readonly string[],
  skillName: string,
): string[] {
  const normalized = skillName.trim();
  if (!normalized) return [...current];
  const next = new Set(current);
  if (next.has(normalized)) {
    next.delete(normalized);
  } else {
    next.add(normalized);
  }
  return Array.from(next).sort();
}

// Excludes disabled user-global skills while preserving workspace-scoped skills unchanged.
export function filterEnabledSkills(
  skills: readonly SkillEntry[],
  disabledUserSkills: readonly string[],
): SkillEntry[] {
  if (disabledUserSkills.length === 0) return [...skills];
  const disabledSet = new Set(disabledUserSkills);
  return skills.filter(
    (skill) => !(skill.scope === "user_global" && disabledSet.has(skill.name)),
  );
}

// Ranks effective (non-shadowed) skills for the composer `$` popover by prefix then substring match.
export function rankComposerSkills(
  skills: readonly SkillEntry[],
  rawQuery: string,
): SkillEntry[] {
  const effective = skills.filter((skill) => !skill.shadowedByWorkspace);
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return effective;
  }
  const scored: Array<{ skill: SkillEntry; rank: number }> = [];
  for (const skill of effective) {
    const nameLower = skill.name.toLowerCase();
    const descLower = skill.description.toLowerCase();
    if (nameLower === query) {
      scored.push({ skill, rank: 0 });
    } else if (nameLower.startsWith(query)) {
      scored.push({ skill, rank: 1 });
    } else if (nameLower.includes(query)) {
      scored.push({ skill, rank: 2 });
    } else if (descLower.includes(query)) {
      scored.push({ skill, rank: 3 });
    }
  }
  scored.sort(
    (a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name),
  );
  return scored.map((entry) => entry.skill);
}

// Formats a selected skill name as the plain prompt token inserted by the `$` composer popover.
export function formatInsertedSkillToken(skillName: string): string {
  return `$${skillName.trim()}`;
}
