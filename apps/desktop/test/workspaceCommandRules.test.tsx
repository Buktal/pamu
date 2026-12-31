/**
 * Unit and SSR smoke tests for the unified per-workspace command allow/deny rule engine UI:
 * approval card command extraction & option selection, optimistic settings patch application,
 * Settings -> Permissions filtering/validation, inline audit rows, and Settings sidebar search.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  type InteractionRequest,
  MAX_COMMAND_RULE_PATTERN_CHARS,
  type Workspace,
  type WorkspaceCommandRule,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  buildWorkspaceRuleScopes,
  filterWorkspaceCommandRules,
  PermissionsSettingsSection,
  validateCommandRulePattern,
} from "@/features/settings/permissions";
import { formatCommandRulePatternError } from "@/features/settings/permissions/permissionRulesModel";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { ApprovalInteractionCard } from "@/features/threads/interactions/ApprovalInteractionCard";
import {
  extractCommandRulePattern,
  hasUnsafeShellSyntaxForAllowRule,
  selectAllowOnceOptionId,
  selectDenyOptionId,
  summarizeApprovalRequest,
} from "@/features/threads/interactions/interactionModel";
import { QuestionInteractionCard } from "@/features/threads/interactions/QuestionInteractionCard";
import { PermissionRuleAuditRow } from "@/features/threads/turn/PermissionRuleAuditRow";
import i18n from "@/i18n";
import { useSettingsStore } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetTestTransports();
  resetAppStateForTests();
});

const SAMPLE_WORKSPACES: Workspace[] = [
  {
    id: "ws-alpha",
    name: "Alpha Repo",
    path: "/projects/alpha",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
  {
    id: "ws-beta",
    name: "Beta Repo",
    path: "/projects/beta",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 2,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
];

const COMMAND_APPROVAL_REQUEST: InteractionRequest = {
  id: "req-cmd-1",
  turnId: "turn-1",
  kind: "approval",
  title: "Run shell command",
  detail: JSON.stringify({ command: "cargo test --lib" }),
  options: [
    { id: "allow_once", label: "Allow once", description: null },
    { id: "allow_always", label: "Allow always", description: null },
    { id: "deny", label: "Deny", description: null },
  ],
  subagentOrigin: null,
};

const NON_COMMAND_APPROVAL_REQUEST: InteractionRequest = {
  id: "req-file-1",
  turnId: "turn-1",
  kind: "approval",
  title: "Edit file",
  detail: JSON.stringify({ path: "src/main.rs" }),
  options: [
    { id: "allow_once", label: "Allow once", description: null },
    { id: "deny", label: "Deny", description: null },
  ],
  subagentOrigin: null,
};

describe("workspace command rules UI and models", () => {
  test("extracts command rule pattern and selects safe allow-once and deny option IDs", () => {
    expect(
      extractCommandRulePattern(
        COMMAND_APPROVAL_REQUEST.title,
        COMMAND_APPROVAL_REQUEST.detail,
      ),
    ).toBe("cargo test --lib");
    expect(
      extractCommandRulePattern(
        NON_COMMAND_APPROVAL_REQUEST.title,
        NON_COMMAND_APPROVAL_REQUEST.detail,
      ),
    ).toBeNull();
    expect(selectAllowOnceOptionId(COMMAND_APPROVAL_REQUEST.options)).toBe(
      "allow_once",
    );
    expect(selectDenyOptionId(COMMAND_APPROVAL_REQUEST.options)).toBe("deny");
  });

  test("applies optimistic workspaceCommandRules patches (upsert, delete, replace, dedupe)", () => {
    const ruleA: WorkspaceCommandRule = {
      id: "rule-1",
      effect: "allow",
      pattern: "git status",
      createdAt: 100,
    };
    const ruleB: WorkspaceCommandRule = {
      id: "rule-2",
      effect: "deny",
      pattern: "rm -rf",
      createdAt: 200,
    };

    const s1 = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, {
      workspaceCommandRules: {
        workspacePath: "/projects/alpha",
        action: { type: "upsert", rule: ruleA },
      },
    });
    expect(s1.workspaceCommandRules["/projects/alpha"]).toEqual([ruleA]);

    // Deduplicates identical effect+pattern with a different id.
    const s1Dup = applySettingsPatch(s1, {
      workspaceCommandRules: {
        workspacePath: "/projects/alpha",
        action: {
          type: "upsert",
          rule: { ...ruleA, id: "rule-dup" },
        },
      },
    });
    expect(s1Dup.workspaceCommandRules["/projects/alpha"]).toHaveLength(1);

    // Upsert second rule and update existing rule by id.
    const s2 = applySettingsPatch(s1, {
      workspaceCommandRules: {
        workspacePath: "/projects/alpha",
        action: { type: "upsert", rule: ruleB },
      },
    });
    expect(s2.workspaceCommandRules["/projects/alpha"]).toHaveLength(2);

    // Delete first rule leaves second.
    const s3 = applySettingsPatch(s2, {
      workspaceCommandRules: {
        workspacePath: "/projects/alpha",
        action: { type: "delete", ruleId: "rule-1" },
      },
    });
    expect(s3.workspaceCommandRules["/projects/alpha"]).toEqual([ruleB]);

    // Replace with empty array removes workspace scope entry.
    const s4 = applySettingsPatch(s3, {
      workspaceCommandRules: {
        workspacePath: "/projects/alpha",
        action: { type: "replace", rules: [] },
      },
    });
    expect(s4.workspaceCommandRules["/projects/alpha"]).toBeUndefined();
  });

  test("filters, groups, and validates workspace command rules", () => {
    const rulesByWorkspace: Record<string, WorkspaceCommandRule[]> = {
      "/projects/alpha": [
        { id: "1", effect: "allow", pattern: "cargo test", createdAt: 1 },
        { id: "2", effect: "deny", pattern: "rm -rf", createdAt: 2 },
      ],
      "/projects/orphan": [
        { id: "3", effect: "allow", pattern: "git status", createdAt: 3 },
      ],
    };

    const scopes = buildWorkspaceRuleScopes(
      rulesByWorkspace,
      SAMPLE_WORKSPACES,
    );
    expect(scopes.map((s) => s.key)).toEqual([
      "/projects/alpha",
      "/projects/beta",
      "/projects/orphan",
    ]);
    expect(scopes[0]?.label).toBe("Alpha Repo");
    expect(scopes[0]?.ruleCount).toBe(2);
    expect(scopes[2]?.label).toBe("orphan");

    const denyOnly = filterWorkspaceCommandRules(
      rulesByWorkspace,
      SAMPLE_WORKSPACES,
      { scopeKey: "all", effect: "deny", query: "" },
    );
    expect(denyOnly).toHaveLength(1);
    expect(denyOnly[0]?.rule.pattern).toBe("rm -rf");

    const queryMatch = filterWorkspaceCommandRules(
      rulesByWorkspace,
      SAMPLE_WORKSPACES,
      { scopeKey: "all", effect: "all", query: "git" },
    );
    expect(queryMatch).toHaveLength(1);
    expect(queryMatch[0]?.scopeKey).toBe("/projects/orphan");

    expect(validateCommandRulePattern("")).toBe("empty");
    expect(validateCommandRulePattern("   ")).toBe("empty");
    expect(validateCommandRulePattern("git status\nrm -rf")).toBe(
      "control_chars",
    );
    expect(validateCommandRulePattern("a".repeat(600))).toBe("too_long");
    expect(validateCommandRulePattern("cargo test")).toBeNull();
  });

  test("renders inline Always/Never allow actions on command approvals only", () => {
    const commandMarkup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ApprovalInteractionCard
          request={COMMAND_APPROVAL_REQUEST}
          queueCount={1}
          submitting={false}
          errorMessage={null}
          onRespond={() => {}}
          onSaveCommandRule={() => {}}
        />
      </I18nextProvider>,
    );
    expect(commandMarkup).toContain("approval-always-allow-button");
    expect(commandMarkup).toContain("approval-never-allow-button");

    const fileMarkup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ApprovalInteractionCard
          request={NON_COMMAND_APPROVAL_REQUEST}
          queueCount={1}
          submitting={false}
          errorMessage={null}
          onRespond={() => {}}
          onSaveCommandRule={() => {}}
        />
      </I18nextProvider>,
    );
    expect(fileMarkup).not.toContain("approval-always-allow-button");
    expect(fileMarkup).not.toContain("approval-never-allow-button");
  });

  test("renders PermissionRuleAuditRow and PermissionsSettingsSection cleanly", () => {
    const allowAuditMarkup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <PermissionRuleAuditRow
          item={{
            kind: "permission_rule_audit",
            id: "audit-1",
            effect: "allow",
            pattern: "cargo test",
            command: "cargo test --lib",
            createdAt: 1,
          }}
        />
      </I18nextProvider>,
    );
    expect(allowAuditMarkup).toContain("permission-rule-audit-row");
    expect(allowAuditMarkup).toContain("cargo test --lib");
    expect(allowAuditMarkup).toContain("cargo test");

    const queryClient = new QueryClient();
    const settingsMarkup = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <PermissionsSettingsSection />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    expect(settingsMarkup).toContain("settings-permissions-section");
    expect(settingsMarkup).toContain("permission-rule-add-button");
    expect(settingsMarkup).toContain("w-full");

    const matchedNav = filterSettingsNavItems("permissions", (key) =>
      String(i18n.t(key)),
    );
    expect(matchedNav.some((item) => item.id === "permissions")).toBe(true);

    // Ensure too_long error always interpolates MAX_COMMAND_RULE_PATTERN_CHARS instead of raw {{max}}.
    const tooLongMessage = formatCommandRulePatternError(
      "too_long",
      i18n.t.bind(i18n),
    );
    expect(tooLongMessage).not.toContain("{{max}}");
    expect(tooLongMessage).toContain(String(MAX_COMMAND_RULE_PATTERN_CHARS));

    // Empty state renders cleanly without a nested dashed box, and effect picker uses a segmented control.
    expect(settingsMarkup).toContain('data-testid="permission-rules-empty"');
    expect(settingsMarkup).not.toContain("border-dashed");
    expect(settingsMarkup).toContain('data-slot="toggle-group"');

    // Non-matching filter query returns empty list while preserving workspace scope enumeration.
    const rulesByWorkspace: Record<string, WorkspaceCommandRule[]> = {
      "/projects/alpha": [
        { id: "r1", effect: "allow", pattern: "cargo test", createdAt: 1 },
      ],
    };
    expect(
      filterWorkspaceCommandRules(rulesByWorkspace, SAMPLE_WORKSPACES, {
        scopeKey: "all",
        effect: "all",
        query: "no-such-command",
      }),
    ).toEqual([]);
    expect(
      filterWorkspaceCommandRules(rulesByWorkspace, SAMPLE_WORKSPACES, {
        scopeKey: "/projects/deleted",
        effect: "all",
        query: "",
      }),
    ).toEqual([]);
    expect(
      buildWorkspaceRuleScopes(rulesByWorkspace, SAMPLE_WORKSPACES).map(
        (scope) => scope.key,
      ),
    ).toEqual(["/projects/alpha", "/projects/beta"]);
  });

  test("upsertWorkspaceCommandRule returns false and preserves prior rules on IPC error", async () => {
    const initialRule: WorkspaceCommandRule = {
      id: "existing-1",
      effect: "allow",
      pattern: "cargo test",
      createdAt: 1,
    };
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS,
        workspaceCommandRules: {
          "/projects/alpha": [initialRule],
        },
      },
    });
    installTestTransports({
      shell: {
        updateDesktopSettings: async () => {
          throw new Error("disk full");
        },
      },
    });

    const ok = await useSettingsStore
      .getState()
      .upsertWorkspaceCommandRule("/projects/alpha", {
        id: "new-2",
        effect: "deny",
        pattern: "rm -rf",
        createdAt: 2,
      });
    expect(ok).toBe(false);
    expect(
      useSettingsStore.getState().settings.workspaceCommandRules[
        "/projects/alpha"
      ],
    ).toEqual([initialRule]);
  });

  test("round12: handles camelCase persistent ids, CommandLine aliases, and .exe POSIX wrappers", () => {
    for (const id of [
      "allowSession",
      "allowAlways",
      "allowWorkspace",
      "approveForever",
    ]) {
      expect(
        selectAllowOnceOptionId([{ id, label: "Allow", description: null }]),
      ).toBeNull();
    }
    expect(
      selectDenyOptionId([
        { id: "denyAlways", label: "Deny", description: null },
      ]),
    ).toBeNull();

    for (const key of ["CommandLine", "command_line", "commandLine"] as const) {
      const detail = JSON.stringify({ [key]: "cargo test --lib" });
      expect(extractCommandRulePattern("run_shell_command", detail)).toBe(
        "cargo test --lib",
      );
      expect(
        summarizeApprovalRequest("run_shell_command", detail),
      ).toMatchObject({
        impactKind: "command",
        targetSummary: "cargo test --lib",
      });
    }

    for (const cmd of [
      "bash.exe -c 'echo hi'",
      "sh.exe -c 'echo hi'",
      "env.exe -S 'echo hi'",
      "busybox.exe sh -c 'echo hi'",
    ]) {
      expect(hasUnsafeShellSyntaxForAllowRule(cmd)).toBe(true);
    }

    // Round 13: routine queue counts render as plain metadata (no StatusBadge), and Question footer buttons match size="sm".
    const approvalQueuedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ApprovalInteractionCard
          request={COMMAND_APPROVAL_REQUEST}
          queueCount={3}
          submitting={false}
          errorMessage={null}
          onRespond={() => {}}
        />
      </I18nextProvider>,
    );
    expect(approvalQueuedHtml).toContain("1 / 3");
    expect(approvalQueuedHtml).toMatch(
      /<span class="font-mono text-xs tabular-nums text-muted-foreground">[^<]*1 \/ 3<\/span>/,
    );
    expect(approvalQueuedHtml).not.toMatch(
      /data-slot="badge"[^>]*>[^<]*1 \/ 3/,
    );

    const questionHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <QuestionInteractionCard
          request={{
            id: "req-q-1",
            turnId: "turn-1",
            kind: "question",
            questions: [
              {
                id: "q1",
                prompt: "Pick one",
                options: [
                  { id: "a", label: "A", description: null },
                  { id: "b", label: "B", description: null },
                ],
                multiple: false,
                allowsText: false,
                sensitive: false,
                required: true,
              },
              {
                id: "q2",
                prompt: "Pick two",
                options: [{ id: "c", label: "C", description: null }],
                multiple: false,
                allowsText: false,
                sensitive: false,
                required: true,
              },
            ],
            subagentOrigin: null,
          }}
          queueCount={2}
          draft={{}}
          submitting={false}
          errorMessage={null}
          onDraftChange={() => {}}
          onRespond={() => {}}
        />
      </I18nextProvider>,
    );
    expect(questionHtml).toContain("1 / 2");
    expect(questionHtml).not.toContain('data-slot="badge"');
    expect(questionHtml).not.toContain('data-size="default"');
  });
});
