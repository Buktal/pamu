/**
 * Pure filtering, ranking, and diagnostic summary helpers shared by the Settings
 * Rules & Skills view and the composer `$` skill autocomplete popover.
 */
import type {
  ExtensionDiscoveryDiagnostic,
  ProjectRuleEntry,
  SkillEntry,
} from "@pamu/contracts";

export interface DiagnosticsCounts {
  errors: number;
  warnings: number;
  total: number;
}

// Counts error and warning entries inside a discovery diagnostics list.
export function summarizeDiagnostics(
  diagnostics: readonly ExtensionDiscoveryDiagnostic[],
): DiagnosticsCounts {
  let errors = 0;
  let warnings = 0;
  for (const item of diagnostics) {
    if (item.severity === "error") {
      errors += 1;
    } else {
      warnings += 1;
    }
  }
  return { errors, warnings, total: diagnostics.length };
}

// Filters project rules and skills against a case-insensitive search query.
export function filterRulesAndSkills(
  rules: readonly ProjectRuleEntry[],
  skills: readonly SkillEntry[],
  rawQuery: string,
): { rules: ProjectRuleEntry[]; skills: SkillEntry[] } {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return { rules: [...rules], skills: [...skills] };
  }
  return {
    rules: rules.filter(
      (rule) =>
        rule.title.toLowerCase().includes(query) ||
        rule.displayPath.toLowerCase().includes(query) ||
        rule.recognizedBy.some((p) => p.toLowerCase().includes(query)),
    ),
    skills: skills.filter(
      (skill) =>
        skill.name.toLowerCase().includes(query) ||
        skill.description.toLowerCase().includes(query) ||
        skill.sourceLabel.toLowerCase().includes(query),
    ),
  };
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
