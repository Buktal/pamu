/**
 * Pure filtering, grouping, and diagnostic scoping helpers shared by
 * Settings -> MCP servers, Skills, and Rules.
 */
import type {
  ExtensionDiscoveryDiagnostic,
  ProjectRuleEntry,
  SkillEntry,
} from "@pamu/contracts";
import { fuzzyFilter } from "@/lib/fuzzyFilter";
import { providerDisplayLabel } from "@/lib/providerDescriptors";

export interface DiagnosticsCounts {
  errors: number;
  warnings: number;
  total: number;
}

export interface GroupedProjectRules {
  workspace: ProjectRuleEntry[];
  userGlobal: ProjectRuleEntry[];
}

export interface GroupedSkills {
  workspace: SkillEntry[];
  userGlobal: SkillEntry[];
  providerNative: SkillEntry[];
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

// Keeps only typed rule diagnostics and synthesizes one truncation warning when needed.
export function filterRuleDiagnostics(
  diagnostics: readonly ExtensionDiscoveryDiagnostic[],
  rulesTruncated = false,
): ExtensionDiscoveryDiagnostic[] {
  const scoped = diagnostics.filter((item) => item.domain === "rule");
  if (
    rulesTruncated &&
    !scoped.some((item) => item.code === "rules_truncated")
  ) {
    scoped.push({
      domain: "rule",
      code: "rules_truncated",
      severity: "warning",
      path: null,
      message: "",
    });
  }
  return scoped;
}

// Keeps only typed skill diagnostics and synthesizes one truncation warning when needed.
export function filterSkillDiagnostics(
  diagnostics: readonly ExtensionDiscoveryDiagnostic[],
  skillsTruncated = false,
): ExtensionDiscoveryDiagnostic[] {
  const scoped = diagnostics.filter((item) => item.domain === "skill");
  if (
    skillsTruncated &&
    !scoped.some((item) => item.code === "skills_truncated")
  ) {
    scoped.push({
      domain: "skill",
      code: "skills_truncated",
      severity: "warning",
      path: null,
      message: "",
    });
  }
  return scoped;
}

// Keeps only typed workspace .mcp.json discovery diagnostics.
export function filterMcpDiagnostics(
  diagnostics: readonly ExtensionDiscoveryDiagnostic[],
): ExtensionDiscoveryDiagnostic[] {
  return diagnostics.filter((item) => item.domain === "mcp");
}

// Filters and ranks project rules against a fuzzy search query.
export function filterProjectRules(
  rules: readonly ProjectRuleEntry[],
  rawQuery: string,
): ProjectRuleEntry[] {
  return fuzzyFilter(
    rules,
    rawQuery,
    (rule) =>
      `${rule.title} ${rule.displayPath} ${rule.recognizedBy.join(" ")} ${rule.recognizedBy.map(providerDisplayLabel).join(" ")}`,
  );
}

// Filters and ranks skills against a fuzzy search query.
export function filterSkills(
  skills: readonly SkillEntry[],
  rawQuery: string,
): SkillEntry[] {
  return fuzzyFilter(
    skills,
    rawQuery,
    (skill) => `${skill.name} ${skill.description} ${skill.sourceLabel}`,
  );
}

// Splits project rules into workspace-scoped and user-global groups.
export function groupProjectRules(
  rules: readonly ProjectRuleEntry[],
): GroupedProjectRules {
  const workspace: ProjectRuleEntry[] = [];
  const userGlobal: ProjectRuleEntry[] = [];
  for (const rule of rules) {
    if (rule.scope === "user_global") {
      userGlobal.push(rule);
    } else {
      workspace.push(rule);
    }
  }
  return { workspace, userGlobal };
}

// Splits skills into workspace, user-global, and provider-native groups.
export function groupSkills(skills: readonly SkillEntry[]): GroupedSkills {
  const workspace: SkillEntry[] = [];
  const userGlobal: SkillEntry[] = [];
  const providerNative: SkillEntry[] = [];
  for (const skill of skills) {
    if (skill.scope === "workspace") {
      workspace.push(skill);
    } else if (skill.scope === "user_global") {
      userGlobal.push(skill);
    } else {
      providerNative.push(skill);
    }
  }
  return { workspace, userGlobal, providerNative };
}
