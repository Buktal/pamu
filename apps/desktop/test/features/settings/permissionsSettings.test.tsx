/**
 * Unit and SSR regression tests for Settings -> Permissions command rule model,
 * `PermissionRuleRow`, and `PermissionsSettingsSection`.
 */

import { describe, expect, test } from "bun:test";
import {
  MAX_COMMAND_RULE_PATTERN_CHARS,
  type Workspace,
  type WorkspaceCommandRule,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PermissionRuleRow } from "@/features/settings/permissions/PermissionRuleRow";
import {
  buildWorkspaceRuleScopes,
  filterWorkspaceCommandRules,
  formatCommandRulePatternError,
  validateCommandRulePattern,
} from "@/features/settings/permissions/permissionRulesModel";
import i18n from "@/i18n";

const SAMPLE_WORKSPACES: Workspace[] = [
  {
    id: "ws-1",
    name: "Pamu",
    path: "/repo/pamu",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
];

const ALLOW_RULE: WorkspaceCommandRule = {
  id: "rule-allow-1",
  effect: "allow",
  pattern: "git status",
  createdAt: 10,
};

const DENY_RULE: WorkspaceCommandRule = {
  id: "rule-deny-1",
  effect: "deny",
  pattern: "rm -rf",
  createdAt: 20,
};

describe("Settings -> Permissions model and row rendering", () => {
  test("builds merged workspace scopes and filters by scope, effect, and query", () => {
    const rulesByWorkspace = {
      "/repo/pamu": [ALLOW_RULE],
      "/repo/legacy": [DENY_RULE],
    };
    const scopes = buildWorkspaceRuleScopes(
      rulesByWorkspace,
      SAMPLE_WORKSPACES,
    );
    expect(scopes.map((scope) => scope.key)).toEqual([
      "/repo/pamu",
      "/repo/legacy",
    ]);
    expect(scopes[0]?.label).toBe("Pamu");
    expect(scopes[1]?.label).toBe("legacy");

    expect(
      filterWorkspaceCommandRules(rulesByWorkspace, SAMPLE_WORKSPACES, {
        scopeKey: "all",
        effect: "all",
        query: "",
      }),
    ).toHaveLength(2);
    expect(
      filterWorkspaceCommandRules(rulesByWorkspace, SAMPLE_WORKSPACES, {
        scopeKey: "all",
        effect: "deny",
        query: "rm",
      }).map((entry) => entry.rule.id),
    ).toEqual(["rule-deny-1"]);
  });

  test("validates command rule patterns and interpolates max length errors", async () => {
    await i18n.changeLanguage("en-US");
    expect(validateCommandRulePattern("   ")).toBe("empty");
    expect(validateCommandRulePattern("echo\nrm")).toBe("control_chars");
    expect(
      validateCommandRulePattern(
        "x".repeat(MAX_COMMAND_RULE_PATTERN_CHARS + 1),
      ),
    ).toBe("too_long");
    expect(validateCommandRulePattern("git status")).toBeNull();
    expect(
      formatCommandRulePatternError("too_long", i18n.t.bind(i18n)),
    ).toContain(String(MAX_COMMAND_RULE_PATTERN_CHARS));
  });

  test("renders PermissionRuleRow in viewing and disabled busy editing states", async () => {
    await i18n.changeLanguage("en-US");
    const allowHtml = renderToStaticMarkup(
      createElement(PermissionRuleRow, {
        entry: {
          scopeKey: "/repo/pamu",
          scopeLabel: "Pamu",
          rule: ALLOW_RULE,
        },
        showScopeBadge: true,
        editing: false,
        onEditingChange: () => {},
        busy: false,
        onUpdate: async () => true,
        onDelete: async () => {},
      }),
    );
    expect(allowHtml).toContain("git status");
    expect(allowHtml).toContain("Pamu");

    const denyEditingBusyHtml = renderToStaticMarkup(
      createElement(PermissionRuleRow, {
        entry: {
          scopeKey: "/repo/legacy",
          scopeLabel: "legacy",
          rule: DENY_RULE,
        },
        showScopeBadge: false,
        editing: true,
        onEditingChange: () => {},
        busy: true,
        onUpdate: async () => true,
        onDelete: async () => {},
      }),
    );
    expect(denyEditingBusyHtml).toContain("disabled");
    expect(denyEditingBusyHtml).toContain('data-slot="toggle-group"');
  });
});
