/**
 * Pure filtering and diagnostic summary helpers for Settings -> Extensions -> Rules & Skills.
 */
import type {
  ExtensionDiscoveryDiagnostic,
  ProjectRuleEntry,
  SkillEntry,
} from "@pamu/contracts";
import { fuzzyFilter } from "@/lib/fuzzyFilter";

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

// Filters and ranks project rules and skills against a fuzzy search query.
export function filterRulesAndSkills(
  rules: readonly ProjectRuleEntry[],
  skills: readonly SkillEntry[],
  rawQuery: string,
): { rules: ProjectRuleEntry[]; skills: SkillEntry[] } {
  return {
    rules: fuzzyFilter(
      rules,
      rawQuery,
      (rule) =>
        `${rule.title} ${rule.displayPath} ${rule.recognizedBy.join(" ")}`,
    ),
    skills: fuzzyFilter(
      skills,
      rawQuery,
      (skill) => `${skill.name} ${skill.description} ${skill.sourceLabel}`,
    ),
  };
}
