/**
 * Pure filtering and diagnostic summary helpers for Settings -> Extensions -> Rules & Skills,
 * re-exporting shared `$` skill ranking/formatting primitives from `@/lib/format`.
 */
import type {
  ExtensionDiscoveryDiagnostic,
  ProjectRuleEntry,
  SkillEntry,
} from "@pamu/contracts";

export {
  filterEnabledSkills,
  formatInsertedSkillToken,
  rankComposerSkills,
  toggleDisabledUserSkillList,
} from "@/lib/format";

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
