/**
 * Behavior and rendering tests for split Skills and Project rules discovery UI:
 * Settings -> Skills and Settings -> Project rules views, domain-scoped diagnostics,
 * external-file opening, Settings sidebar search indexing, and composer `$` skill trigger & ranking.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Workspace, WorkspaceExtensionsSnapshot } from "@pamu/contracts";
import { createEditor } from "lexical";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
} from "#test/support/transportHarness";
import type { ShellTransport } from "@/agent/transport";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  filterMcpDiagnostics,
  filterProjectRules,
  filterRuleDiagnostics,
  filterSkillDiagnostics,
  filterSkills,
  groupProjectRules,
  groupSkills,
  openWorkspaceExtensionFile,
  RulesSectionBody,
  resolveExtensionFileTarget,
  resolveProviderRuleHints,
  resolveSelectedExtensionsProviderId,
  SkillsSectionBody,
  scopeProjectRulesForProvider,
  summarizeDiagnostics,
} from "@/features/extensions";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import {
  $createSkillMentionNode,
  $isSkillMentionNode,
  SkillMentionNode,
} from "@/features/threads/composer-editor/SkillMentionNode";
import {
  extractActiveComposerTrigger,
  extractActiveSkillTrigger,
} from "@/features/threads/composer-editor/tokenTriggers";
import i18n from "@/i18n";
import { formatInsertedSkillToken, rankComposerSkills } from "@/lib/skillUtils";
import {
  resolveExistingWorkspaceId,
  useLayoutStore,
  useNavigationStore,
} from "@/state";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetAppStateForTests();
});

const SAMPLE_WORKSPACES: Workspace[] = [
  {
    id: "ws-1",
    name: "pamu-demo",
    path: "/repo/pamu-demo",
    lastOpenedAt: 1000,
    isGitRepo: true,
    available: true,
    gitBranch: "main",
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
  },
];

const SAMPLE_SNAPSHOT: WorkspaceExtensionsSnapshot = {
  workspaceId: "ws-1",
  executionRoot: "/repo/pamu-demo",
  isManagedWorktree: false,
  providerInstanceId: "claude",
  activeProvider: "claude",
  providerSupportsExternalMcp: true,
  rules: [
    {
      id: "workspace:CLAUDE.md",
      title: "CLAUDE.md",
      scope: "repo_root",
      effectiveness: "active",
      recognizedBy: ["claude"],
      displayPath: "CLAUDE.md",
      relativePath: "CLAUDE.md",
      workspaceId: "ws-1",
      sizeBytes: 512,
      truncated: false,
      preview: "# Claude Rules",
      diagnostic: null,
    },
    {
      id: "workspace:AGENTS.md",
      title: "AGENTS.md",
      scope: "repo_root",
      effectiveness: "other_provider",
      recognizedBy: ["codex", "opencode", "pi"],
      displayPath: "AGENTS.md",
      relativePath: "AGENTS.md",
      workspaceId: "ws-1",
      sizeBytes: 1024,
      truncated: true,
      preview: "# Agents Rules",
      diagnostic: null,
    },
    {
      id: "user:.codex/AGENTS.md",
      title: "AGENTS.md",
      scope: "user_global",
      effectiveness: "other_provider",
      recognizedBy: ["codex"],
      displayPath: "~/.codex/AGENTS.md",
      relativePath: null,
      workspaceId: null,
      sizeBytes: 256,
      truncated: false,
      preview: "# Global Codex Rules",
      diagnostic: null,
    },
  ],
  rulesTruncated: false,
  skills: [
    {
      id: "workspace:.agents/skills/deploy/SKILL.md",
      name: "deploy",
      description: "Deploy project to staging",
      descriptionTruncated: false,
      scope: "workspace",
      sourceLabel: ".agents/skills",
      displayPath: ".agents/skills/deploy/SKILL.md",
      relativePath: ".agents/skills/deploy/SKILL.md",
      workspaceId: "ws-1",
      shadowedByWorkspace: false,
      shadowsUserGlobal: true,
      disabledInWorkspace: false,
      recognizedBy: ["codex", "opencode"],
      userInvocable: true,
      userInvocationOnly: false,
      canonicalSlug: "deploy",
      managedByPamu: true,
      syncConflicts: [],
    },
    {
      id: "user:~/.agents/skills/deploy/SKILL.md",
      name: "deploy",
      description: "User global deploy",
      descriptionTruncated: false,
      scope: "user_global",
      sourceLabel: "~/.agents/skills",
      displayPath: "~/.agents/skills/deploy/SKILL.md",
      relativePath: null,
      workspaceId: null,
      shadowedByWorkspace: true,
      shadowsUserGlobal: false,
      disabledInWorkspace: false,
      recognizedBy: ["codex"],
      userInvocable: true,
      userInvocationOnly: false,
      canonicalSlug: "deploy",
      managedByPamu: true,
      syncConflicts: [],
    },
    {
      id: "workspace:.claude/skills/tdd/SKILL.md",
      name: "tdd",
      description: "Test driven development workflow",
      descriptionTruncated: false,
      scope: "workspace",
      sourceLabel: ".claude/skills",
      displayPath: ".claude/skills/tdd/SKILL.md",
      relativePath: ".claude/skills/tdd/SKILL.md",
      workspaceId: "ws-1",
      shadowedByWorkspace: false,
      shadowsUserGlobal: false,
      disabledInWorkspace: false,
      recognizedBy: ["claude"],
      userInvocable: true,
      userInvocationOnly: false,
      canonicalSlug: null,
      managedByPamu: false,
      syncConflicts: [],
    },
  ],
  skillsTruncated: false,
  mcpServers: [],
  workspaceMcpTruncated: false,
  diagnostics: [
    {
      domain: "skill",
      code: "skill_frontmatter_invalid",
      severity: "warning",
      path: ".agents/skills/broken/SKILL.md",
      message: "Missing closing frontmatter delimiter",
    },
    {
      domain: "rule",
      code: "rule_unreadable",
      severity: "error",
      path: ".claude/rules/locked.md",
      message: "permission denied (EACCES)",
    },
    {
      domain: "rule",
      code: "symlink_escape",
      severity: "warning",
      path: "packages/skills/AGENTS.md",
      message: "Blocked rule symlink inside skills folder",
    },
    {
      domain: "skill",
      code: "symlink_escape",
      severity: "warning",
      path: ".agents/skills/escape",
      message: "Blocked skill symlink escape",
    },
    {
      domain: "mcp",
      code: "symlink_escape",
      severity: "warning",
      path: ".mcp.json",
      message: "Blocked MCP symlink escape",
    },
  ],
  failedMcpCount: 0,
};

function renderWithProviders(
  element: ReturnType<typeof createElement>,
): string {
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, { delay: 0 }, element),
    ),
  );
}

describe("composer $ skill trigger and ranking", () => {
  test("triggers on valid $ skill queries and rejects numeric currency or mid-word $", () => {
    expect(extractActiveSkillTrigger("$")).toEqual({ trigger: "$", query: "" });
    expect(extractActiveSkillTrigger("$tdd")).toEqual({
      trigger: "$",
      query: "tdd",
    });
    expect(extractActiveSkillTrigger("请帮我运行$code-review")).toEqual({
      trigger: "$",
      query: "code-review",
    });
    expect(
      extractActiveComposerTrigger("run $my_skill.v2", ["@", "/", "$"]),
    ).toEqual({
      trigger: "$",
      query: "my_skill.v2",
    });

    // Must NEVER false-trigger on currency amounts or mid-word `$`.
    expect(extractActiveSkillTrigger("$5")).toBeNull();
    expect(extractActiveSkillTrigger("costs $100")).toBeNull();
    expect(extractActiveSkillTrigger("price is $0.99")).toBeNull();
    expect(extractActiveSkillTrigger("USD$10")).toBeNull();
    expect(extractActiveSkillTrigger("foo$bar")).toBeNull();
  });

  test("ranks effective non-shadowed skills and formats inserted $ token", () => {
    const rankedAll = rankComposerSkills(SAMPLE_SNAPSHOT.skills, "");
    expect(rankedAll.map((s) => `${s.scope}:${s.name}`)).toEqual([
      "workspace:deploy",
      "workspace:tdd",
    ]);

    const rankedQuery = rankComposerSkills(SAMPLE_SNAPSHOT.skills, "td");
    expect(rankedQuery.map((s) => s.name)).toEqual(["tdd"]);
    expect(formatInsertedSkillToken("tdd")).toBe("$tdd");
  });
});

describe("domain-scoped helpers for Skills and Project rules", () => {
  test("filters diagnostics strictly by domain without cross-leaking rule, skill, or MCP errors", () => {
    const skillDiags = filterSkillDiagnostics(SAMPLE_SNAPSHOT.diagnostics);
    expect(skillDiags.map((d) => d.path)).toEqual([
      ".agents/skills/broken/SKILL.md",
      ".agents/skills/escape",
    ]);
    expect(summarizeDiagnostics(skillDiags)).toEqual({
      errors: 0,
      warnings: 2,
      total: 2,
    });

    const ruleDiags = filterRuleDiagnostics(SAMPLE_SNAPSHOT.diagnostics);
    expect(ruleDiags.map((d) => d.path)).toEqual([
      ".claude/rules/locked.md",
      "packages/skills/AGENTS.md",
    ]);
    expect(summarizeDiagnostics(ruleDiags)).toEqual({
      errors: 1,
      warnings: 1,
      total: 2,
    });

    const mcpDiags = filterMcpDiagnostics(SAMPLE_SNAPSHOT.diagnostics);
    expect(mcpDiags.map((d) => d.path)).toEqual([".mcp.json"]);
    expect(summarizeDiagnostics(mcpDiags)).toEqual({
      errors: 0,
      warnings: 1,
      total: 1,
    });

    expect(filterRuleDiagnostics([], true)).toEqual([
      {
        domain: "rule",
        code: "rules_truncated",
        severity: "warning",
        path: null,
        message: "",
      },
    ]);
    expect(filterSkillDiagnostics([], true)).toEqual([
      {
        domain: "skill",
        code: "skills_truncated",
        severity: "warning",
        path: null,
        message: "",
      },
    ]);
    const existingRuleTruncated = filterRuleDiagnostics(
      [
        {
          domain: "rule",
          code: "rules_truncated",
          severity: "warning",
          path: null,
          message: "Existing warning",
        },
      ],
      true,
    );
    expect(existingRuleTruncated).toHaveLength(1);
  });

  test("filters and groups rules and skills independently", () => {
    expect(
      filterProjectRules(SAMPLE_SNAPSHOT.rules, "Claude Code").map((r) => r.id),
    ).toEqual(["workspace:CLAUDE.md"]);
    expect(
      filterSkills(SAMPLE_SNAPSHOT.skills, "tdd").map((s) => s.name),
    ).toEqual(["tdd"]);

    const groupedRules = groupProjectRules(SAMPLE_SNAPSHOT.rules);
    expect(groupedRules.workspace.map((r) => r.id)).toEqual([
      "workspace:CLAUDE.md",
      "workspace:AGENTS.md",
    ]);
    expect(groupedRules.userGlobal.map((r) => r.id)).toEqual([
      "user:.codex/AGENTS.md",
    ]);

    const groupedSkills = groupSkills(SAMPLE_SNAPSHOT.skills);
    expect(groupedSkills.workspace.map((s) => s.name)).toEqual([
      "deploy",
      "tdd",
    ]);
    expect(groupedSkills.userGlobal.map((s) => s.name)).toEqual(["deploy"]);
    expect(groupedSkills.providerNative).toHaveLength(0);

    expect(
      scopeProjectRulesForProvider(SAMPLE_SNAPSHOT.rules, "claude").map(
        (r) => r.id,
      ),
    ).toEqual(["workspace:CLAUDE.md"]);
    expect(
      scopeProjectRulesForProvider(
        SAMPLE_SNAPSHOT.rules.map((r) => ({ ...r, effectiveness: "active" })),
        "codex",
      ).map((r) => r.id),
    ).toEqual(["workspace:AGENTS.md", "user:.codex/AGENTS.md"]);
    expect(
      scopeProjectRulesForProvider(SAMPLE_SNAPSHOT.rules, "unknown-agent"),
    ).toEqual([]);
    expect(
      scopeProjectRulesForProvider(SAMPLE_SNAPSHOT.rules, null).map(
        (r) => r.id,
      ),
    ).toEqual([
      "workspace:CLAUDE.md",
      "workspace:AGENTS.md",
      "user:.codex/AGENTS.md",
    ]);
    expect(resolveProviderRuleHints("codex")).toEqual({
      workspace: "AGENTS.md / AGENTS.override.md",
      userGlobal: "~/.codex/AGENTS.md",
    });
    expect(resolveProviderRuleHints("unknown")).toBeNull();
  });
});

describe("Settings Skills and Project rules views", () => {
  test("renders dedicated Skills page with scoped diagnostics, shadowing badges, clean rows, and native skills", async () => {
    await i18n.changeLanguage("zh-CN");
    const builtins = Object.values(createDefaultBuiltinInstances());
    const nativeSnapshot: WorkspaceExtensionsSnapshot = {
      ...SAMPLE_SNAPSHOT,
      providerInstanceId: "codex",
      skills: [
        ...SAMPLE_SNAPSHOT.skills,
        {
          id: "native:codex:review",
          name: "review",
          description: "Native code review command",
          descriptionTruncated: false,
          scope: "provider_native",
          sourceLabel: "Provider Built-in",
          displayPath: null,
          relativePath: null,
          workspaceId: null,
          shadowedByWorkspace: false,
          shadowsUserGlobal: false,
          disabledInWorkspace: false,
          recognizedBy: ["codex"],
          userInvocable: true,
          userInvocationOnly: false,
          canonicalSlug: null,
          managedByPamu: false,
          syncConflicts: [],
        },
      ],
    };

    const html = renderWithProviders(
      createElement(SkillsSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: () => {},
        providerInstances: builtins,
        selectedProviderInstanceId: "codex",
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: () => {},
        snapshot: nativeSnapshot,
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );

    expect(html).toContain('data-testid="skills-section"');
    expect(html).toContain("技能");
    expect(html).not.toContain("规则与技能");
    expect(html).toContain('data-testid="skills-scope-selector"');
    expect(html).toContain('data-testid="extensions-provider-selector"');
    expect(html).toContain('data-testid="skills-refresh-btn"');
    expect(html).toContain('data-testid="skills-workspace-section"');
    expect(html).toContain('data-testid="skills-global-section"');
    expect(html).toContain('data-testid="skills-native-section"');
    expect(html).toContain("替代同名全局技能");
    expect(html).toContain("被工作区同名技能替代");
    expect(html).toContain("技能加载诊断：0 个错误，2 个警告");
    expect(html).toContain('data-testid="extensions-diagnostics-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Missing closing frontmatter delimiter");
    expect(html).not.toContain("permission denied (EACCES)");
    expect(html).not.toContain("CLAUDE.md");
    expect(html).not.toContain('role="switch"');

    const emptyGlobalHtml = renderWithProviders(
      createElement(SkillsSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: null,
        onSelectWorkspace: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          skills: [],
          diagnostics: [],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(emptyGlobalHtml).toContain('data-testid="skills-global-empty"');
    expect(emptyGlobalHtml).not.toContain(
      'data-testid="extensions-diagnostics-banner"',
    );
  });

  test("renders restrained canonical skill import controls, conditional conflict badges, and conflict/uninstall dialogs", async () => {
    await i18n.changeLanguage("zh-CN");
    const conflictSkill = {
      ...SAMPLE_SNAPSHOT.skills[0],
      syncConflicts: [
        {
          providerId: "antigravity",
          displayPath: ".gemini/antigravity/skills/deploy",
          reason: "locally_modified" as const,
        },
      ],
    };

    const populatedHtml = renderWithProviders(
      createElement(SkillsSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          skills: [conflictSkill, SAMPLE_SNAPSHOT.skills[2]],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
        onImportFolder: () => {},
        onImportArchive: () => {},
        onOpenRemoteInstall: () => {},
        onSyncSkill: () => {},
        onUninstallSkill: () => {},
      }),
    );

    // Populated scope uses outline header import/discover buttons (zero filled default buttons on screen).
    expect(populatedHtml).toContain('data-testid="skills-import-btn"');
    expect(populatedHtml).toContain('data-testid="skills-discover-btn"');
    expect(populatedHtml).not.toContain(
      'data-testid="skills-empty-import-btn"',
    );
    expect(populatedHtml).not.toContain('data-variant="default"');
    // Canonical `.agents/skills` entry gets overflow actions; legacy `.claude/skills` entry does not.
    expect(populatedHtml).toContain(
      `data-testid="skill-more-btn-${conflictSkill.id}"`,
    );
    expect(populatedHtml).not.toContain(
      `data-testid="skill-more-btn-${SAMPLE_SNAPSHOT.skills[2].id}"`,
    );
    // Sync conflict warning badge renders ONLY when syncConflicts is non-empty.
    expect(populatedHtml).toContain(
      `data-testid="skill-conflict-badge-${conflictSkill.id}"`,
    );
    expect(populatedHtml).toContain("同步冲突");

    // Empty active scope renders strictly ONE filled primary (`default`) import CTA.
    const emptyWorkspaceHtml = renderWithProviders(
      createElement(SkillsSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          skills: [SAMPLE_SNAPSHOT.skills[1]],
          diagnostics: [],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
        onImportFolder: () => {},
        onImportArchive: () => {},
        onOpenRemoteInstall: () => {},
      }),
    );
    expect(emptyWorkspaceHtml).toContain(
      'data-testid="skills-empty-import-btn"',
    );
    expect(emptyWorkspaceHtml).toContain(
      'data-testid="skills-empty-discover-btn"',
    );
    expect(
      emptyWorkspaceHtml.match(/data-variant="default"/g)?.length ?? 0,
    ).toBe(1);

    // English copy check on empty global scope.
    await i18n.changeLanguage("en-US");
    const emptyGlobalEn = renderWithProviders(
      createElement(SkillsSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: null,
        onSelectWorkspace: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          skills: [],
          diagnostics: [],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
        onImportFolder: () => {},
        onImportArchive: () => {},
      }),
    );
    expect(emptyGlobalEn).toContain("Import skill");
    expect(emptyGlobalEn.match(/data-variant="default"/g)?.length ?? 0).toBe(1);
  });

  test("renders dedicated Project rules page with formatted providers, corner dot cutout, and scoped diagnostics", async () => {
    await i18n.changeLanguage("zh-CN");
    const builtins = Object.values(createDefaultBuiltinInstances());
    const html = renderWithProviders(
      createElement(RulesSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: () => {},
        providerInstances: builtins,
        selectedProviderInstanceId: "claude",
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: () => {},
        snapshot: SAMPLE_SNAPSHOT,
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );

    expect(html).toContain('data-testid="rules-section"');
    expect(html).toContain(">规则<");
    expect(html).not.toContain("项目规则");
    expect(html).not.toContain("规则与技能");
    expect(html).toContain('data-testid="rules-scope-selector"');
    expect(html).toContain('data-testid="extensions-provider-selector"');
    expect(html).toContain('data-testid="rules-refresh-btn"');
    expect(html).toContain('data-testid="rules-workspace-section"');
    expect(html).not.toContain('data-testid="rules-global-section"');
    expect(html).toContain("CLAUDE.md");
    expect(html).toContain('title="当前生效"');
    expect(html).not.toContain("仅其他智能体使用");
    expect(html).not.toContain('data-slot="badge"');
    expect(html).toContain("bg-card");
    expect(html).toContain("Claude Code");
    expect(html).not.toContain("Codex, OpenCode, Pi");
    expect(html).toContain("规则加载诊断：1 个错误，1 个警告");
    expect(html).toContain('data-testid="extensions-diagnostics-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("deploy");
    expect(html).not.toContain("Blocked MCP symlink escape");
    expect(html).toContain('data-testid="rule-open-workspace:CLAUDE.md"');
    expect(html).not.toContain('data-testid="rule-open-user:.codex/AGENTS.md"');

    // Switching to Codex shows Codex rules and never displays Claude's CLAUDE.md.
    const codexSnapshot: WorkspaceExtensionsSnapshot = {
      ...SAMPLE_SNAPSHOT,
      providerInstanceId: "codex",
      activeProvider: "codex",
      rules: SAMPLE_SNAPSHOT.rules.map((r) => ({
        ...r,
        effectiveness: r.recognizedBy.includes("codex")
          ? "active"
          : "other_provider",
      })),
    };
    const codexHtml = renderWithProviders(
      createElement(RulesSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: () => {},
        providerInstances: builtins,
        selectedProviderInstanceId: "codex",
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: () => {},
        snapshot: codexSnapshot,
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(codexHtml).toContain('data-testid="rules-workspace-section"');
    expect(codexHtml).toContain('data-testid="rules-global-section"');
    expect(codexHtml).toContain("AGENTS.md");
    expect(codexHtml).toContain(
      'data-testid="rule-open-user:.codex/AGENTS.md"',
    );
    expect(codexHtml).not.toContain("CLAUDE.md");

    // Empty state for a selected non-Claude provider shows that agent's rule path hints, never CLAUDE.md.
    const emptyCodexGlobalHtml = renderWithProviders(
      createElement(RulesSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: null,
        onSelectWorkspace: () => {},
        providerInstances: builtins,
        selectedProviderInstanceId: "codex",
        defaultProviderInstanceId: "claude",
        onSelectProviderInstance: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          providerInstanceId: "codex",
          activeProvider: "codex",
          rules: [SAMPLE_SNAPSHOT.rules[0]],
          diagnostics: [],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(emptyCodexGlobalHtml).toContain('data-testid="rules-global-empty"');
    expect(emptyCodexGlobalHtml).toContain("~/.codex/AGENTS.md");
    expect(emptyCodexGlobalHtml).not.toContain("CLAUDE.md");

    // IDE rules report honest discovered_only status and formatted IDE labels.
    const ideRulesHtml = renderWithProviders(
      createElement(RulesSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          rules: [
            {
              id: "workspace:.cursorrules",
              title: ".cursorrules",
              scope: "repo_root",
              effectiveness: "discovered_only",
              recognizedBy: ["cursor"],
              displayPath: ".cursorrules",
              relativePath: ".cursorrules",
              workspaceId: "ws-1",
              sizeBytes: 120,
              truncated: false,
              preview: "Always run tests.",
              diagnostic: null,
            },
            {
              id: "workspace:.github/copilot-instructions.md",
              title: "copilot-instructions.md",
              scope: "repo_root",
              effectiveness: "discovered_only",
              recognizedBy: ["copilot"],
              displayPath: ".github/copilot-instructions.md",
              relativePath: ".github/copilot-instructions.md",
              workspaceId: "ws-1",
              sizeBytes: 80,
              truncated: false,
              preview: "# Copilot",
              diagnostic: null,
            },
          ],
          diagnostics: [],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(ideRulesHtml).toContain("Cursor");
    expect(ideRulesHtml).toContain("GitHub Copilot");
    expect(ideRulesHtml).toContain("仅发现（不注入提示词）");

    // Truncation renders inside the single collapsible diagnostics alert (no duplicate StatusAlert).
    const truncatedHtml = renderWithProviders(
      createElement(RulesSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: "ws-1",
        onSelectWorkspace: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          rulesTruncated: true,
          diagnostics: [
            {
              domain: "rule",
              code: "rules_truncated",
              severity: "warning",
              path: null,
              message: "Exceeded cap",
            },
          ],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(truncatedHtml.match(/role="alert"/g)?.length ?? 0).toBe(1);

    const emptyGlobalHtml = renderWithProviders(
      createElement(RulesSectionBody, {
        workspaces: SAMPLE_WORKSPACES,
        selectedWorkspaceId: null,
        onSelectWorkspace: () => {},
        snapshot: {
          ...SAMPLE_SNAPSHOT,
          rules: [],
          diagnostics: [],
        },
        onRefresh: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(emptyGlobalHtml).toContain('data-testid="rules-global-empty"');
    expect(emptyGlobalHtml).not.toContain(
      'data-testid="extensions-diagnostics-banner"',
    );
  });

  test("opens workspace rules and skills through the external application boundary", async () => {
    const requested: Array<
      Parameters<ShellTransport["openInExternalEditor"]>[0]
    > = [];
    installTestTransports({
      shell: {
        openInExternalEditor: async (params) => {
          requested.push(params);
        },
      },
    });
    useNavigationStore.getState().setSettingsSection("extensions-skills");
    await openWorkspaceExtensionFile({
      workspaceId: "ws-1",
      worktreePath: "/worktree",
      relativePath: ".claude/skills/tdd/SKILL.md",
    });
    expect(requested).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: "/worktree",
        relativePath: ".claude/skills/tdd/SKILL.md",
      },
    ]);
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useLayoutStore.getState().sidePaneOpen).toBe(false);
  });

  test("surfaces external-file failures with the host error identifier", async () => {
    installTestTransports({
      shell: {
        openInExternalEditor: async () => {
          throw createCommandFailure(
            "host_open_failed",
            "Cannot open workspace file",
            "ERR-OPEN",
          );
        },
      },
    });
    const toast = createToastCapture();
    try {
      await openWorkspaceExtensionFile({
        workspaceId: "ws-1",
        relativePath: "AGENTS.md",
      });
      expect(toast.latestError()).toBe("Cannot open workspace file\nERR-OPEN");

      installTestTransports({
        shell: {
          openInExternalEditor: async () => {
            throw new Error("");
          },
        },
      });
      await openWorkspaceExtensionFile({
        workspaceId: "ws-1",
        relativePath: "CLAUDE.md",
      });
      expect(toast.latestErrorKey()).toBe("errors.openExternalEditorFailed");
    } finally {
      toast.dispose();
    }
  });

  test("indexes External MCP, Skills, and Project rules independently in Settings sidebar search", async () => {
    await i18n.changeLanguage("zh-CN");
    const mcpHits = filterSettingsNavItems("mcp", (key) => i18n.t(key));
    expect(mcpHits.some((item) => item.id === "extensions-mcp")).toBe(true);
    const skillsHits = filterSettingsNavItems("技能", (key) => i18n.t(key));
    expect(skillsHits.map((item) => item.id)).toContain("extensions-skills");
    const rulesHits = filterSettingsNavItems("规则", (key) => i18n.t(key));
    expect(rulesHits.map((item) => item.id)).toContain("extensions-rules");
    const claudeMdHits = filterSettingsNavItems("CLAUDE.md", (key) =>
      i18n.t(key),
    );
    expect(claudeMdHits.map((item) => item.id)).toEqual(["extensions-rules"]);
  });

  test("filters deleted workspace IDs and routes provider selection cleanly", () => {
    expect(resolveExistingWorkspaceId(null, SAMPLE_WORKSPACES)).toBeNull();
    expect(resolveExistingWorkspaceId("ws-1", SAMPLE_WORKSPACES)).toBe("ws-1");
    expect(
      resolveExistingWorkspaceId("ws-deleted", SAMPLE_WORKSPACES),
    ).toBeNull();

    const builtins = createDefaultBuiltinInstances();
    const instances = Object.values(builtins);
    expect(
      resolveSelectedExtensionsProviderId("codex", instances, "claude"),
    ).toBe("codex");
    expect(
      resolveSelectedExtensionsProviderId("deleted-id", instances, "pi"),
    ).toBe("pi");
    expect(resolveSelectedExtensionsProviderId("missing", [], null)).toBe(
      "claude",
    );

    useNavigationStore
      .getState()
      .setSelectedExtensionsProviderInstanceId("opencode");
    expect(
      useNavigationStore.getState().selectedExtensionsProviderInstanceId,
    ).toBe("opencode");
    useNavigationStore
      .getState()
      .reconcileDeletedInstance("opencode", ["claude", "codex"]);
    expect(
      useNavigationStore.getState().selectedExtensionsProviderInstanceId,
    ).toBeNull();
  });

  test("SkillMentionNode serializes to verbatim $skill text and round-trips JSON", () => {
    const editor = createEditor({
      namespace: "skill-mention-test",
      nodes: [SkillMentionNode],
      onError: (err) => {
        throw err;
      },
    });
    editor.update(
      () => {
        const node = $createSkillMentionNode({ name: "$deploy" });
        expect($isSkillMentionNode(node)).toBe(true);
        expect(node.getSkillName()).toBe("deploy");
        expect(node.getTextContent()).toBe("$deploy");
        const serialized = node.exportJSON();
        expect(serialized.type).toBe("skill-mention");
        expect(serialized.name).toBe("deploy");
        const restored = SkillMentionNode.importJSON(serialized);
        expect($isSkillMentionNode(restored)).toBe(true);
        expect(restored.getTextContent()).toBe("$deploy");
      },
      { discrete: true },
    );
  });

  test("resolveExtensionFileTarget accepts workspace paths, ~/ user paths, and custom config root paths", () => {
    expect(
      resolveExtensionFileTarget({
        scope: "workspace",
        workspaceId: "ws-1",
        relativePath: ".claude/skills/tdd/SKILL.md",
        displayPath: ".claude/skills/tdd/SKILL.md",
      }),
    ).toEqual({
      workspaceId: "ws-1",
      relativePath: ".claude/skills/tdd/SKILL.md",
    });

    expect(
      resolveExtensionFileTarget({
        scope: "user_global",
        workspaceId: null,
        relativePath: null,
        displayPath: "~/.claude/CLAUDE.md",
      }),
    ).toEqual({ userExtensionPath: "~/.claude/CLAUDE.md" });

    expect(
      resolveExtensionFileTarget({
        scope: "user_global",
        workspaceId: null,
        relativePath: null,
        displayPath: "  /opt/custom-claude/skills/tdd/SKILL.md  ",
      }),
    ).toEqual({
      userExtensionPath: "/opt/custom-claude/skills/tdd/SKILL.md",
    });

    expect(
      resolveExtensionFileTarget({
        scope: "provider_native",
        workspaceId: null,
        relativePath: null,
        displayPath: null,
      }),
    ).toBeNull();
  });
});
