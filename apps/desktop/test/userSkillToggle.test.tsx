/**
 * Unit tests for per-skill disable (`disabledUserSkills`) filtering,
 * toggle helpers, and `SkillsSectionBody` rendering.
 */

import { describe, expect, test } from "bun:test";
import type { SkillEntry, WorkspaceExtensionsSnapshot } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SkillsSectionBody } from "@/features/extensions/SkillsSection";
import i18n from "@/i18n";
import {
  filterEnabledSkills,
  toggleDisabledUserSkillList,
} from "@/lib/skillUtils";

const USER_SKILL: SkillEntry = {
  id: "user:refactor",
  name: "refactor",
  description: "Refactor code cleanly",
  descriptionTruncated: false,
  scope: "user_global",
  sourceLabel: "~/.claude/skills/refactor/SKILL.md",
  displayPath: "~/.claude/skills/refactor/SKILL.md",
  workspaceId: null,
  relativePath: null,
  recognizedBy: ["claude"],
  userInvocable: true,
  userInvocationOnly: false,
  shadowsUserGlobal: false,
  shadowedByWorkspace: false,
  disabledInWorkspace: false,
  canonicalSlug: null,
  managedByPamu: false,
  syncConflicts: [],
};

const WORKSPACE_SKILL: SkillEntry = {
  id: "ws:refactor",
  name: "refactor",
  description: "Workspace refactor guide",
  descriptionTruncated: false,
  scope: "workspace",
  sourceLabel: ".claude/skills/refactor/SKILL.md",
  displayPath: ".claude/skills/refactor/SKILL.md",
  workspaceId: "ws-1",
  relativePath: ".claude/skills/refactor/SKILL.md",
  recognizedBy: ["claude"],
  userInvocable: true,
  userInvocationOnly: false,
  shadowsUserGlobal: true,
  shadowedByWorkspace: false,
  disabledInWorkspace: false,
  canonicalSlug: null,
  managedByPamu: false,
  syncConflicts: [],
};

describe("user skill disable toggle & external editor open", () => {
  test("toggles disabled user skill names in sorted deduplicated order", () => {
    const added = toggleDisabledUserSkillList(["beta"], "alpha");
    expect(added).toEqual(["alpha", "beta"]);
    const removed = toggleDisabledUserSkillList(added, "beta");
    expect(removed).toEqual(["alpha"]);
  });

  test("filters disabled user_global skills and workspace-disabled skills", () => {
    const filtered = filterEnabledSkills(
      [USER_SKILL, WORKSPACE_SKILL],
      ["refactor"],
    );
    expect(filtered.map((s) => s.id)).toEqual(["ws:refactor"]);

    const workspaceDisabled = filterEnabledSkills(
      [USER_SKILL, { ...WORKSPACE_SKILL, disabledInWorkspace: true }],
      [],
    );
    expect(workspaceDisabled.map((s) => s.id)).toEqual(["user:refactor"]);
  });

  test("renders toggles for user_global & workspace skills and external open button without decorative disabled badge", async () => {
    await i18n.changeLanguage("zh-CN");
    const snapshot: WorkspaceExtensionsSnapshot = {
      workspaceId: "ws-1",
      executionRoot: "/repo",
      isManagedWorktree: false,
      providerInstanceId: "claude",
      activeProvider: "claude",
      providerSupportsExternalMcp: true,
      rules: [],
      rulesTruncated: false,
      skills: [USER_SKILL, WORKSPACE_SKILL],
      skillsTruncated: false,
      mcpServers: [],
      workspaceMcpTruncated: false,
      diagnostics: [],
      failedMcpCount: 0,
    };
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <SkillsSectionBody
            workspaces={[]}
            selectedWorkspaceId="ws-1"
            onSelectWorkspace={() => {}}
            snapshot={snapshot}
            onRefresh={() => {}}
            onOpenFile={() => {}}
            disabledUserSkills={["refactor"]}
            onToggleUserSkill={() => {}}
            onToggleWorkspaceSkill={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(html).toContain("skill-toggle-refactor");
    expect(html).toContain("workspace-skill-toggle-refactor");
    expect(html).toContain("skill-open-user:refactor");
    expect(html).toContain("skill-row-user:refactor");
    expect(html).toContain("skill-row-ws:refactor");
    expect(html).not.toContain("已停用");
  });
});
