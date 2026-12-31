/**
 * Pure presentation, filtering, scope-mapping, and validation helpers for the
 * Settings -> Permissions command rule manager.
 */

import {
  type CommandRuleEffect,
  MAX_COMMAND_RULE_PATTERN_CHARS,
  type Workspace,
  type WorkspaceCommandRule,
} from "@pamu/contracts";
import type { TFunction } from "i18next";

export type CommandRuleEffectFilter = "all" | CommandRuleEffect;
export type CommandRulePatternError = "empty" | "too_long" | "control_chars";

export interface WorkspaceRuleScopeOption {
  key: string;
  label: string;
  ruleCount: number;
}

export interface CommandRuleRowEntry {
  scopeKey: string;
  scopeLabel: string;
  rule: WorkspaceCommandRule;
}

export interface CommandRuleFilterState {
  scopeKey: string;
  effect: CommandRuleEffectFilter;
  query: string;
}

// Extracts the final non-empty path segment as a concise fallback workspace name.
function basenameOfPath(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

// Builds a lookup from workspace path to display label, preserving registered workspace names.
function buildWorkspaceLabelMap(
  workspaces: readonly Workspace[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const workspace of workspaces) {
    if (workspace.path) {
      map.set(workspace.path, workspace.name || basenameOfPath(workspace.path));
    }
  }
  return map;
}

// Builds the ordered list of selectable workspace scopes combining open workspaces and persisted rule scopes.
export function buildWorkspaceRuleScopes(
  rulesByWorkspace: Readonly<Record<string, readonly WorkspaceCommandRule[]>>,
  workspaces: readonly Workspace[],
): WorkspaceRuleScopeOption[] {
  const labelMap = buildWorkspaceLabelMap(workspaces);
  const seen = new Set<string>();
  const scopes: WorkspaceRuleScopeOption[] = [];

  for (const workspace of workspaces) {
    if (!workspace.path || seen.has(workspace.path)) continue;
    seen.add(workspace.path);
    scopes.push({
      key: workspace.path,
      label: workspace.name || basenameOfPath(workspace.path),
      ruleCount: rulesByWorkspace[workspace.path]?.length ?? 0,
    });
  }

  const persistedKeys = Object.keys(rulesByWorkspace).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const key of persistedKeys) {
    if (seen.has(key)) continue;
    seen.add(key);
    scopes.push({
      key,
      label: labelMap.get(key) ?? basenameOfPath(key),
      ruleCount: rulesByWorkspace[key]?.length ?? 0,
    });
  }

  return scopes;
}

// Validates a command rule pattern against length and control-character bounds.
export function validateCommandRulePattern(
  rawPattern: string,
): CommandRulePatternError | null {
  const trimmed = rawPattern.trim();
  if (trimmed.length === 0) return "empty";
  if (trimmed.length > MAX_COMMAND_RULE_PATTERN_CHARS) return "too_long";
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return "control_chars";
    }
  }
  return null;
}

// Formats a command-rule pattern validation error with the configured max-length interpolation.
export function formatCommandRulePatternError(
  error: CommandRulePatternError,
  t: TFunction,
): string {
  return t(`settings.permissions.error.${error}`, {
    max: MAX_COMMAND_RULE_PATTERN_CHARS,
  });
}

// Flattens and filters persisted workspace command rules by scope, effect, and search query.
export function filterWorkspaceCommandRules(
  rulesByWorkspace: Readonly<Record<string, readonly WorkspaceCommandRule[]>>,
  workspaces: readonly Workspace[],
  filter: CommandRuleFilterState,
): CommandRuleRowEntry[] {
  const labelMap = buildWorkspaceLabelMap(workspaces);
  const normalizedQuery = filter.query.trim().toLowerCase();
  const entries: CommandRuleRowEntry[] = [];

  const scopeKeys = Object.keys(rulesByWorkspace).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const scopeKey of scopeKeys) {
    if (filter.scopeKey !== "all" && filter.scopeKey !== scopeKey) continue;
    const scopeLabel = labelMap.get(scopeKey) ?? basenameOfPath(scopeKey);
    const rules = rulesByWorkspace[scopeKey] ?? [];
    for (const rule of rules) {
      if (filter.effect !== "all" && rule.effect !== filter.effect) continue;
      if (normalizedQuery.length > 0) {
        const haystack =
          `${rule.pattern} ${rule.effect} ${scopeLabel} ${scopeKey}`.toLowerCase();
        if (!haystack.includes(normalizedQuery)) continue;
      }
      entries.push({ scopeKey, scopeLabel, rule });
    }
  }

  entries.sort((a, b) => {
    if (a.scopeLabel !== b.scopeLabel) {
      return a.scopeLabel.localeCompare(b.scopeLabel);
    }
    if (a.rule.effect !== b.rule.effect) {
      return a.rule.effect === "deny" ? -1 : 1;
    }
    return a.rule.pattern.localeCompare(b.rule.pattern);
  });

  return entries;
}
