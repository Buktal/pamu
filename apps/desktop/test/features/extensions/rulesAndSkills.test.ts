/**
 * Behavior and rendering tests for Rules & Skills discovery UI:
 * Settings -> Extensions -> Rules & Skills view, external-file opening,
 * Settings sidebar search indexing, and composer `$` skill trigger & ranking (currency-safe).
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
import {
  filterRulesAndSkills,
  openWorkspaceExtensionFile,
  RulesAndSkillsSectionBody,
  resolveSelectedExtensionsProviderId,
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
  },
];

const SAMPLE_SNAPSHOT: WorkspaceExtensionsSnapshot = {
  workspaceId: "ws-1",
  executionRoot: "/repo/pamu-demo",
  isManagedWorktree: false,
  providerInstanceId: "claude",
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
    },
  ],
  skillsTruncated: false,
  mcpServers: [],
  workspaceMcpTruncated: false,
  nativeConfigNotices: [],
  diagnostics: [
    {
      code: "skill_frontmatter_invalid",
      severity: "warning",
      path: ".agents/skills/broken/SKILL.md",
      message: "Missing closing frontmatter delimiter",
    },
    {
      code: "rule_unreadable",
      severity: "error",
      path: ".claude/rules/locked.md",
      message: "permission denied (EACCES)",
    },
  ],
  untrustedCount: 0,
  failedMcpCount: 0,
  untrustedDigest: "",
};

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

describe("Settings Rules & Skills view, diagnostics, and external-file opening", () => {
  test("renders scope switcher, diagnostic banner, rule attribution, and skill shadowing without toggle switches", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RulesAndSkillsSectionBody, {
          workspaces: SAMPLE_WORKSPACES,
          selectedWorkspaceId: "ws-1",
          onSelectWorkspace: () => {},
          snapshot: SAMPLE_SNAPSHOT,
          onRefresh: () => {},
          onOpenFile: () => {},
        }),
      ),
    );

    expect(html).toContain("规则与技能");
    expect(html).toContain("pamu-demo");
    expect(html).toContain("CLAUDE.md");
    expect(html).toContain("当前生效");
    expect(html).toContain("仅其他智能体使用");
    expect(html).toContain("替代同名全局技能");
    expect(html).toContain("被工作区同名技能替代");
    expect(html).toContain("1 个错误，1 个警告");
    // Per-skill disable switches are intentionally disallowed.
    expect(html).not.toContain('role="switch"');

    expect(summarizeDiagnostics(SAMPLE_SNAPSHOT.diagnostics)).toEqual({
      errors: 1,
      warnings: 1,
      total: 2,
    });
    const filtered = filterRulesAndSkills(
      SAMPLE_SNAPSHOT.rules,
      SAMPLE_SNAPSHOT.skills,
      "tdd",
    );
    expect(filtered.rules).toHaveLength(0);
    expect(filtered.skills.map((s) => s.name)).toEqual(["tdd"]);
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
    useNavigationStore.getState().setSettingsSection("extensions-rules-skills");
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

  test("indexes External MCP and Rules & Skills in Settings sidebar search", async () => {
    await i18n.changeLanguage("zh-CN");
    const mcpHits = filterSettingsNavItems("mcp", (key) => i18n.t(key));
    expect(mcpHits.some((item) => item.id === "extensions-mcp")).toBe(true);
    const rulesHits = filterSettingsNavItems("技能", (key) => i18n.t(key));
    expect(
      rulesHits.some((item) => item.id === "extensions-rules-skills"),
    ).toBe(true);
  });

  test("filters deleted workspace IDs from Rules & Skills workspace selection", () => {
    expect(resolveExistingWorkspaceId(null, SAMPLE_WORKSPACES)).toBeNull();
    expect(resolveExistingWorkspaceId("ws-1", SAMPLE_WORKSPACES)).toBe("ws-1");
    expect(
      resolveExistingWorkspaceId("ws-deleted", SAMPLE_WORKSPACES),
    ).toBeNull();
  });

  test("resolves extensions provider instance selection, displays selector + native skills, and reconciles deleted instances", async () => {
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
      .openExtensionsSettings("rules-skills", "ws-1");
    useNavigationStore
      .getState()
      .setSelectedExtensionsProviderInstanceId("codex");
    expect(
      useNavigationStore.getState().selectedExtensionsProviderInstanceId,
    ).toBe("codex");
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

    await i18n.changeLanguage("zh-CN");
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
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RulesAndSkillsSectionBody, {
          workspaces: SAMPLE_WORKSPACES,
          selectedWorkspaceId: "ws-1",
          onSelectWorkspace: () => {},
          providerInstances: instances,
          selectedProviderInstanceId: "codex",
          defaultProviderInstanceId: "claude",
          onSelectProviderInstance: () => {},
          snapshot: nativeSnapshot,
          onRefresh: () => {},
          onOpenFile: () => {},
        }),
      ),
    );
    expect(html).toContain('data-testid="extensions-provider-selector"');
    expect(html).toContain("Codex");
    expect(html).toContain("review");
    expect(html).toContain("Native code review command");
  });

  test("renders diagnostics flat without a collapsible disclosure and shows a single empty state when empty", async () => {
    await i18n.changeLanguage("zh-CN");
    const withDiagHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RulesAndSkillsSectionBody, {
          workspaces: SAMPLE_WORKSPACES,
          selectedWorkspaceId: "ws-1",
          onSelectWorkspace: () => {},
          snapshot: SAMPLE_SNAPSHOT,
          onRefresh: () => {},
          onOpenFile: () => {},
        }),
      ),
    );
    expect(withDiagHtml).toContain('data-testid="extensions-filter-tab-all"');
    expect(withDiagHtml).toContain('data-testid="extensions-filter-tab-rules"');
    expect(withDiagHtml).toContain(
      'data-testid="extensions-filter-tab-skills"',
    );
    const bannerStart = withDiagHtml.indexOf(
      'data-testid="extensions-diagnostics-banner"',
    );
    expect(bannerStart).toBeGreaterThan(-1);
    expect(withDiagHtml).toContain(
      'data-testid="extensions-diagnostics-toggle"',
    );
    expect(withDiagHtml).toContain('aria-expanded="false"');
    expect(withDiagHtml).not.toContain("Missing closing frontmatter delimiter");
    expect(withDiagHtml).not.toContain("permission denied (EACCES)");

    const emptyHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RulesAndSkillsSectionBody, {
          workspaces: SAMPLE_WORKSPACES,
          selectedWorkspaceId: null,
          onSelectWorkspace: () => {},
          snapshot: {
            ...SAMPLE_SNAPSHOT,
            rules: [],
            skills: [],
            diagnostics: [],
          },
          onRefresh: () => {},
          onOpenFile: () => {},
        }),
      ),
    );
    expect(emptyHtml).toContain('data-testid="extensions-rules-skills-empty"');
    expect(emptyHtml).not.toContain("rule-row-");
    expect(emptyHtml).not.toContain("skill-row-");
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
});
