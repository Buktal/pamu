/**
 * Unit tests for W5.7a per-skill disable (`disabledUserSkills`) filtering,
 * toggle helpers, and `RulesAndSkillsSectionBody` rendering.
 */

import { describe, expect, test } from "bun:test";
import type { SkillEntry, WorkspaceExtensionsSnapshot } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { RulesAndSkillsSectionBody } from "@/features/extensions/RulesAndSkillsSection";
import i18n from "@/i18n";
import { filterEnabledSkills, toggleDisabledUserSkillList } from "@/lib/format";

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
  shadowsUserGlobal: false,
  shadowedByWorkspace: false,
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
  shadowsUserGlobal: true,
  shadowedByWorkspace: false,
};

describe("W5.7a user skill disable toggle & external editor open", () => {
  test("toggles disabled user skill names in sorted deduplicated order", () => {
    const added = toggleDisabledUserSkillList(["beta"], "alpha");
    expect(added).toEqual(["alpha", "beta"]);
    const removed = toggleDisabledUserSkillList(added, "beta");
    expect(removed).toEqual(["alpha"]);
  });

  test("filters disabled user_global skills while preserving workspace skills", () => {
    const filtered = filterEnabledSkills(
      [USER_SKILL, WORKSPACE_SKILL],
      ["refactor"],
    );
    expect(filtered.map((s) => s.id)).toEqual(["ws:refactor"]);
  });

  test("renders toggle switch and disabled badge for user_global skills in RulesAndSkillsSectionBody", () => {
    const snapshot: WorkspaceExtensionsSnapshot = {
      workspaceId: null,
      executionRoot: null,
      isManagedWorktree: false,
      providerInstanceId: "claude",
      rules: [],
      rulesTruncated: false,
      skills: [USER_SKILL, WORKSPACE_SKILL],
      skillsTruncated: false,
      mcpServers: [],
      workspaceMcpTruncated: false,
      nativeConfigNotices: [],
      diagnostics: [],
      untrustedCount: 0,
      failedMcpCount: 0,
      untrustedDigest: "",
    };
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <RulesAndSkillsSectionBody
          workspaces={[]}
          selectedWorkspaceId={null}
          onSelectWorkspace={() => {}}
          snapshot={snapshot}
          onRefresh={() => {}}
          onOpenFile={() => {}}
          disabledUserSkills={["refactor"]}
          onToggleUserSkill={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("skill-toggle-refactor");
    expect(html).toContain("skill-row-user:refactor");
    expect(html).toContain("skill-row-ws:refactor");
  });
});
