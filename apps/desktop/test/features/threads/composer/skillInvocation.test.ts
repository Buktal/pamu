/**
 * Tests for structured multi-agent skill compatibility filtering, dual-trigger `/` and `$`
 * extraction (with currency/math/path/URL guards), Lexical `SkillMentionNode` round-trip
 * serialization, and live agent-switch incompatibility marking.
 */
import { describe, expect, test } from "bun:test";
import { MAX_TURN_SKILLS, type SkillEntry } from "@pamu/contracts";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
} from "lexical";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  $collectSkillMentionNodes,
  $collectSkillReferences,
  $reconcileEditorSkillCompatibility,
  insertSkillMentionInEditor,
  SkillMentionNode,
} from "@/features/threads/composer-editor/SkillMentionNode";
import { createSlashTriggerSnapshot } from "@/features/threads/composer-editor/slashCommandHelpers";
import {
  extractActiveSkillTrigger,
  extractMidPromptSlashSkillTrigger,
} from "@/features/threads/composer-editor/tokenTriggers";
import {
  $getComposerPromptMarkdown,
  WorkspaceReferenceNode,
} from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import i18n from "@/i18n";
import {
  deduplicateSkillReferences,
  filterEnabledSkills,
  isSkillCompatibleWithProvider,
  rankComposerSkills,
  reconcileDraftSkillCompatibility,
} from "@/lib/skillUtils";

function makeSkill(
  overrides: Partial<SkillEntry> & Pick<SkillEntry, "id" | "name">,
): SkillEntry {
  return {
    description: `${overrides.name} description`,
    descriptionTruncated: false,
    scope: "workspace",
    sourceLabel: ".claude/skills",
    displayPath: `.claude/skills/${overrides.name}/SKILL.md`,
    relativePath: `.claude/skills/${overrides.name}/SKILL.md`,
    workspaceId: "ws-1",
    recognizedBy: ["claude"],
    userInvocable: true,
    userInvocationOnly: false,
    shadowsUserGlobal: false,
    shadowedByWorkspace: false,
    disabledInWorkspace: false,
    canonicalSlug: null,
    managedByPamu: false,
    syncConflicts: [],
    ...overrides,
  };
}

describe("skillUtils compatibility filtering, shadowing, and dedup", () => {
  test("filters by activeProvider, userInvocable, disabled lists, and deduplicates post-filter", () => {
    const claudeWs = makeSkill({
      id: "ws-claude-deploy",
      name: "deploy",
      description: "Claude workspace deploy",
      scope: "workspace",
      recognizedBy: ["claude"],
    });
    const codexUser = makeSkill({
      id: "user-codex-deploy",
      name: "deploy",
      description: "Codex user deploy",
      scope: "user_global",
      relativePath: null,
      workspaceId: null,
      recognizedBy: ["codex"],
      shadowedByWorkspace: true,
    });
    const hiddenSkill = makeSkill({
      id: "ws-hidden",
      name: "background-only",
      recognizedBy: ["claude"],
      userInvocable: false,
    });
    const universal = makeSkill({
      id: "native-universal",
      name: "audit",
      scope: "provider_native",
      recognizedBy: [],
    });

    expect(isSkillCompatibleWithProvider(claudeWs, "claude")).toBe(true);
    expect(isSkillCompatibleWithProvider(claudeWs, "codex")).toBe(false);
    expect(isSkillCompatibleWithProvider(universal, "codex")).toBe(true);

    const claudeEnabled = filterEnabledSkills(
      [claudeWs, codexUser, hiddenSkill, universal],
      [],
      { activeProvider: "claude" },
    );
    expect(claudeEnabled.map((s) => s.id)).toEqual([
      "ws-claude-deploy",
      "native-universal",
    ]);

    const withHidden = filterEnabledSkills([hiddenSkill], [], {
      activeProvider: "claude",
      includeNonUserInvocable: true,
    });
    expect(withHidden.map((s) => s.id)).toEqual(["ws-hidden"]);

    // Post-filter scope precedence must keep Codex user skill visible even if Claude workspace shares the name.
    expect(
      rankComposerSkills([claudeWs, codexUser], "dep", "codex").map(
        (s) => s.id,
      ),
    ).toEqual(["user-codex-deploy"]);

    expect(
      reconcileDraftSkillCompatibility("deploy", [claudeWs], [], "codex"),
    ).toEqual({ compatible: false, entry: null });
    expect(
      reconcileDraftSkillCompatibility("deploy", [claudeWs], [], "claude")
        .compatible,
    ).toBe(true);
  });

  test("deduplicates skill references case-insensitively and caps to MAX_TURN_SKILLS", () => {
    const raw = [
      {
        name: "$Deploy",
        path: ".claude/skills/deploy/SKILL.md",
        userInvocationOnly: false,
      },
      { name: "deploy", path: null, userInvocationOnly: true },
      ...Array.from({ length: MAX_TURN_SKILLS + 4 }, (_, idx) => ({
        name: `skill-${idx}`,
        path: null,
        userInvocationOnly: false,
      })),
    ];
    const result = deduplicateSkillReferences(raw);
    expect(result).toHaveLength(MAX_TURN_SKILLS);
    expect(result[0]).toEqual({
      name: "Deploy",
      path: ".claude/skills/deploy/SKILL.md",
      userInvocationOnly: false,
    });
  });
});

describe("dual-trigger / and $ extraction guards", () => {
  test("excludes currency, mid-word dollars, and closing inline math while matching valid skill mentions", () => {
    expect(extractActiveSkillTrigger("$dep")).toEqual({
      trigger: "$",
      query: "dep",
    });
    expect(extractActiveSkillTrigger("run $rev")).toEqual({
      trigger: "$",
      query: "rev",
    });
    expect(extractActiveSkillTrigger("price is $100")).toBeNull();
    expect(extractActiveSkillTrigger("$x+y$")).toBeNull();
    expect(extractActiveSkillTrigger("$公式$")).toBeNull();
    expect(extractActiveSkillTrigger("foo$bar")).toBeNull();
  });

  test("distinguishes prompt_start and mid_prompt slash triggers while excluding paths and URLs", () => {
    expect(
      createSlashTriggerSnapshot(
        {
          nodeKey: "n1",
          text: "/rev",
          textBeforeCursor: "/rev",
          cursorOffset: 4,
        },
        true,
      ),
    ).toEqual({
      mode: "prompt_start",
      snapshot: {
        trigger: "/",
        query: "rev",
        nodeKey: "n1",
        tokenStart: 0,
        tokenEnd: 4,
        tokenText: "/rev",
      },
    });

    expect(
      createSlashTriggerSnapshot(
        {
          nodeKey: "n1",
          text: "please run /dep",
          textBeforeCursor: "please run /dep",
          cursorOffset: 15,
        },
        false,
      ),
    ).toEqual({
      mode: "mid_prompt",
      snapshot: {
        trigger: "/",
        query: "dep",
        nodeKey: "n1",
        tokenStart: 11,
        tokenEnd: 15,
        tokenText: "/dep",
      },
    });

    expect(extractMidPromptSlashSkillTrigger("check src/foo")).toBeNull();
    expect(
      extractMidPromptSlashSkillTrigger("open https://example.com/a"),
    ).toBeNull();
    expect(extractMidPromptSlashSkillTrigger("请使用/rev")).toEqual({
      trigger: "/",
      query: "rev",
    });
  });
});

describe("Lexical SkillMentionNode integration", () => {
  test("inserts structured SkillReference pills, serializes $name, and marks incompatible pills on agent switch", () => {
    const editor = createEditor({
      namespace: "skill-mention-test",
      nodes: [SkillMentionNode, WorkspaceReferenceNode],
      onError: (err) => {
        throw err;
      },
    });

    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        const text = $createTextNode("Ship");
        p.append(text);
        root.append(p);
        text.selectEnd();
      },
      { discrete: true },
    );

    insertSkillMentionInEditor(editor, {
      name: "deploy",
      path: ".claude/skills/deploy/SKILL.md",
      userInvocationOnly: true,
    });

    const beforeSwitch = editor.getEditorState().read(() => ({
      prompt: $getComposerPromptMarkdown(),
      skills: $collectSkillReferences(),
    }));
    expect(beforeSwitch.prompt.trim()).toBe("Ship $deploy");
    expect(beforeSwitch.skills).toEqual([
      {
        name: "deploy",
        path: ".claude/skills/deploy/SKILL.md",
        userInvocationOnly: true,
      },
    ]);

    const snapshot = [
      makeSkill({
        id: "ws-deploy",
        name: "deploy",
        recognizedBy: ["claude"],
        userInvocationOnly: true,
      }),
    ];
    let changed = 0;
    editor.update(
      () => {
        changed = $reconcileEditorSkillCompatibility(snapshot, [], "codex");
      },
      { discrete: true },
    );
    expect(changed).toBe(1);

    const html = editor.getEditorState().read(() => {
      const node = $collectSkillMentionNodes()[0];
      expect(node?.isIncompatible()).toBe(true);
      return node
        ? renderToStaticMarkup(
            createElement(I18nextProvider, { i18n }, node.decorate()),
          )
        : "";
    });
    expect(html).toContain('data-skill-incompatible="true"');
    expect(html).toContain("$deploy");
  });

  test("triggers mid_prompt slash skill completion on line 2+ and paragraph 2+ while ignoring paths", () => {
    const lineStart = createSlashTriggerSnapshot(
      {
        cursorOffset: 7,
        nodeKey: "line-2",
        text: "/review",
        textBeforeCursor: "/review",
      },
      false,
      true,
    );
    expect(lineStart).toEqual({
      mode: "mid_prompt",
      snapshot: {
        trigger: "/",
        query: "review",
        nodeKey: "line-2",
        tokenStart: 0,
        tokenEnd: 7,
        tokenText: "/review",
      },
    });

    const pathLike = createSlashTriggerSnapshot(
      {
        cursorOffset: 8,
        nodeKey: "line-2",
        text: "/usr/bin",
        textBeforeCursor: "/usr/bin",
      },
      false,
      true,
    );
    expect(pathLike).toBeNull();
  });

  test("preserves skill-only drafts in recovery fallback and emptiness guards", async () => {
    const { buildComposerRichDraftFallback, isSubmissionPayloadEmpty } =
      await import("@/features/threads/submission/submissionRecovery");
    const skills = [
      {
        name: "review",
        path: ".claude/skills/review/SKILL.md",
        userInvocationOnly: false,
      },
    ];
    expect(buildComposerRichDraftFallback(null, [], skills)).toEqual({
      editorStateJson: "",
      references: [],
      skills,
    });
    expect(isSubmissionPayloadEmpty({ text: "", skills })).toBe(false);
    expect(isSubmissionPayloadEmpty({ text: "   ", skills: [] })).toBe(true);
  });
});
