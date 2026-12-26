/**
 * Behavior tests for `/` slash command panel:
 * prompt-start triggering, Chinese `、` normalization, fuzzy match ranking, non-shadowing of
 * provider native commands by local `/model` & `/mode`, history/programmatic update suppression,
 * and headless Lexical `SlashCommandNode` atomic serialization preserving verbatim `/<cmd> [args]`.
 */
import { describe, expect, test } from "bun:test";
import type { SlashCommandInfo } from "@pamu/contracts";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
} from "lexical";
import { renderToStaticMarkup } from "react-dom/server";
import {
  $collectSlashCommandNodes,
  $createSlashCommandNode,
  SlashCommandNode,
} from "@/features/threads/composer-editor/SlashCommandNode";
import {
  createPromptStartSlashSnapshot,
  extractPromptStartSlashTrigger,
  formatSlashCommandDescription,
  isSlashPopupSuppressedByUpdateTags,
  mergeSlashCommandCandidates,
  normalizeLeadingChineseSlash,
  rankSlashCommandCandidates,
  shouldNormalizeLeadingChineseSlash,
} from "@/features/threads/composer-editor/slashCommandHelpers";
import { extractActiveSkillTrigger } from "@/features/threads/composer-editor/tokenTriggers";
import {
  createTokenPopoverKeyController,
  resolveSafeSelectedIndex,
} from "@/features/threads/composer-editor/useLexicalTokenPopover";
import {
  $createWorkspaceReferenceNode,
  $getComposerPromptMarkdown,
  WorkspaceReferenceNode,
} from "@/features/threads/composer-editor/WorkspaceReferenceNode";

const LOCAL_DESCRIPTIONS = {
  model: "Open model and reasoning effort picker",
  mode: "Open permission mode selector",
};

describe("slashCommandHelpers trigger, Chinese normalization, and suppression", () => {
  test("triggers only at prompt start and normalizes leading Chinese dunhao", () => {
    expect(normalizeLeadingChineseSlash("、review")).toBe("/review");
    expect(normalizeLeadingChineseSlash("hello、world")).toBe("hello、world");

    expect(extractPromptStartSlashTrigger("/", true)).toEqual({
      trigger: "/",
      query: "",
    });
    expect(extractPromptStartSlashTrigger("/rev", true)).toEqual({
      trigger: "/",
      query: "rev",
    });
    expect(extractPromptStartSlashTrigger("、mod", true)).toEqual({
      trigger: "/",
      query: "mod",
    });

    // Mid-sentence, path segments, or non-prompt-start nodes must NOT trigger slash commands.
    expect(extractPromptStartSlashTrigger("src/main.rs", true)).toBeNull();
    expect(
      extractPromptStartSlashTrigger("please check /review", true),
    ).toBeNull();
    expect(extractPromptStartSlashTrigger("/review", false)).toBeNull();
    expect(extractPromptStartSlashTrigger("/review arg", true)).toBeNull();
    // Chinese prose starting with dunhao (`、`) must never open the slash popover.
    expect(extractPromptStartSlashTrigger("、中文内容", true)).toBeNull();
    expect(extractPromptStartSlashTrigger("、", true)).toEqual({
      trigger: "/",
      query: "",
    });
  });

  test("refuses Chinese dunhao normalization during IME composition or on CJK prose", () => {
    expect(
      shouldNormalizeLeadingChineseSlash({
        text: "、",
        cursorOffset: 1,
        isAtPromptStart: true,
        isComposing: true,
      }),
    ).toBe(false);
    expect(
      shouldNormalizeLeadingChineseSlash({
        text: "、mod",
        cursorOffset: 4,
        isAtPromptStart: true,
        isComposing: false,
      }),
    ).toBe(true);
    expect(
      shouldNormalizeLeadingChineseSlash({
        text: "、",
        cursorOffset: 1,
        isAtPromptStart: true,
        isComposing: false,
      }),
    ).toBe(true);
    // Pasted or composed CJK prose starting with `、` must not be rewritten into `/`.
    expect(
      shouldNormalizeLeadingChineseSlash({
        text: "、中文内容",
        cursorOffset: 5,
        isAtPromptStart: true,
        isComposing: false,
      }),
    ).toBe(false);
    expect(
      shouldNormalizeLeadingChineseSlash({
        text: "、",
        cursorOffset: 1,
        isAtPromptStart: false,
        isComposing: false,
      }),
    ).toBe(false);
  });

  test("suppresses slash popup during programmatic hydration and undo/redo history navigation", () => {
    expect(
      isSlashPopupSuppressedByUpdateTags(
        new Set(["pamu-composer-programmatic"]),
      ),
    ).toBe(true);
    expect(isSlashPopupSuppressedByUpdateTags(new Set(["historic"]))).toBe(
      true,
    );
    expect(isSlashPopupSuppressedByUpdateTags(new Set(["history-merge"]))).toBe(
      true,
    );
    expect(
      isSlashPopupSuppressedByUpdateTags(new Set(["pamu-composer-history"])),
    ).toBe(true);
    expect(isSlashPopupSuppressedByUpdateTags(new Set())).toBe(false);
  });

  test("creates prompt-start snapshot with exact replacement range", () => {
    const snap = createPromptStartSlashSnapshot(
      {
        cursorOffset: 4,
        nodeKey: "n1",
        text: "/rev src/main.rs",
        textBeforeCursor: "/rev",
      },
      true,
    );
    expect(snap).toEqual({
      trigger: "/",
      query: "rev",
      nodeKey: "n1",
      tokenStart: 0,
      tokenEnd: 4,
      tokenText: "/rev",
    });
  });
});

describe("slashCommandHelpers non-shadowing merge & fuzzy ranking", () => {
  test("local /model and /mode never shadow provider native commands of the same name", () => {
    const nativeCommands: SlashCommandInfo[] = [
      {
        name: "review",
        description: "Review staged changes",
        argumentHint: "[path]",
        source: "native",
      },
      {
        name: "model",
        description: "Provider native model command",
        argumentHint: "<model>",
        source: "native",
      },
      {
        name: "mode",
        description: "Provider native mode command",
        argumentHint: null,
        source: "native",
      },
    ];

    const merged = mergeSlashCommandCandidates(
      nativeCommands,
      LOCAL_DESCRIPTIONS,
    );
    const modelEntries = merged.filter((item) => item.name === "model");
    expect(modelEntries.map((item) => item.id)).toEqual([
      "native:model",
      "local:model",
    ]);
    const modeEntries = merged.filter((item) => item.name === "mode");
    expect(modeEntries.map((item) => item.id)).toEqual([
      "native:mode",
      "local:mode",
    ]);

    // Exact query `/model` keeps native command first AND local UI command distinctly selectable.
    const rankedModel = rankSlashCommandCandidates(merged, "model");
    expect(rankedModel.map((item) => item.id)).toEqual([
      "native:model",
      "local:model",
    ]);
  });

  test("ranks exact, prefix, and fuzzy subsequence matches with best match pre-highlighted at index 0", () => {
    const nativeCommands: SlashCommandInfo[] = [
      {
        name: "code-review",
        description: "Review pull request diff",
        argumentHint: "[target]",
        source: "native",
      },
      {
        name: "review",
        description: "Quick code review",
        argumentHint: null,
        source: "native",
      },
      {
        name: "refactor",
        description: "Refactor selected symbol",
        argumentHint: null,
        source: "native",
      },
    ];
    const merged = mergeSlashCommandCandidates(
      nativeCommands,
      LOCAL_DESCRIPTIONS,
    );

    // Fuzzy subsequence "cr" matches "code-review" first.
    const fuzzyCr = rankSlashCommandCandidates(merged, "cr");
    expect(fuzzyCr[0]?.name).toBe("code-review");

    // Prefix "rev" ranks "review" above "code-review".
    const prefixRev = rankSlashCommandCandidates(merged, "rev");
    expect(prefixRev[0]?.name).toBe("review");
    expect(prefixRev[1]?.name).toBe("code-review");

    // Provider with zero native commands (e.g. Codex) still exposes local /model and /mode cleanly.
    const codexOnly = mergeSlashCommandCandidates([], LOCAL_DESCRIPTIONS);
    expect(codexOnly.map((item) => item.id)).toEqual([
      "local:model",
      "local:mode",
    ]);
  });
});

describe("SlashCommandNode headless Lexical serialization & chip rendering", () => {
  test("serializes leading SlashCommandNode + trailing arguments + @ reference verbatim without prefix", () => {
    const editor = createEditor({
      namespace: "slash-command-test",
      nodes: [SlashCommandNode, WorkspaceReferenceNode],
      onError: (error) => {
        throw error;
      },
    });

    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const paragraph = $createParagraphNode();
        const slashNode = $createSlashCommandNode({
          name: "review",
          source: "native",
          argumentHint: "[file]",
        });
        const refNode = $createWorkspaceReferenceNode({
          relativePath: "src/main.rs",
          label: "main.rs",
          kind: "file",
        });
        paragraph.append(slashNode, $createTextNode(" "), refNode);
        root.append(paragraph);
      },
      { discrete: true },
    );

    let prompt = "";
    let count = 0;
    editor.getEditorState().read(() => {
      prompt = $getComposerPromptMarkdown();
      count = $collectSlashCommandNodes().length;
    });

    expect(count).toBe(1);
    expect(prompt).toBe("/review [main.rs](./src/main.rs)");

    // Round-trips cleanly through Lexical JSON for draft persistence.
    const json = JSON.stringify(editor.getEditorState().toJSON());
    const restored = editor.parseEditorState(json);
    let restoredPrompt = "";
    restored.read(() => {
      restoredPrompt = $getComposerPromptMarkdown();
    });
    expect(restoredPrompt).toBe("/review [main.rs](./src/main.rs)");
  });

  test("renders SlashCommandNode decorator chip cleanly with data attributes", () => {
    const editor = createEditor({
      namespace: "slash-chip-render-test",
      nodes: [SlashCommandNode],
      onError: (error) => {
        throw error;
      },
    });

    let html = "";
    editor.update(
      () => {
        const node = $createSlashCommandNode({
          name: "init",
          source: "native",
          argumentHint: null,
        });
        html = renderToStaticMarkup(node.decorate());
      },
      { discrete: true },
    );

    expect(html).toContain('data-testid="slash-command-chip"');
    expect(html).toContain('data-slash-command="init"');
    expect(html).toContain('data-slash-source="native"');
    expect(html).toContain("/init");
  });

  test("createTokenPopoverKeyController reads dynamic item counts after opening and clamps shrinking lists", () => {
    let items = 0;
    let selectedIndex = 0;
    const commits: number[] = [];
    let dismissed = false;
    let prevented = 0;
    const fakeEvent = {
      isComposing: false,
      keyCode: 40,
      preventDefault: () => {
        prevented += 1;
      },
    } as unknown as KeyboardEvent;

    const controller = createTokenPopoverKeyController({
      getItemCount: () => items,
      getSelectedIndex: () => selectedIndex,
      setSelectedIndex: (next) => {
        selectedIndex = next;
      },
      onCommitIndex: (index) => commits.push(index),
      onDismiss: () => {
        dismissed = true;
      },
    });

    // While list is initially empty, navigation and commit yield false cleanly.
    expect(controller.step(fakeEvent, 1)).toBe(false);
    expect(controller.commit(fakeEvent)).toBe(false);

    // Once async items arrive, live getter reflects 3 entries without re-registering commands.
    items = 3;
    expect(controller.step(fakeEvent, 1)).toBe(true);
    expect(selectedIndex).toBe(1);
    expect(controller.step(fakeEvent, -1)).toBe(true);
    expect(selectedIndex).toBe(0);
    expect(controller.step(fakeEvent, -1)).toBe(true);
    expect(selectedIndex).toBe(2);

    // Shrinking the list clamps commit index instead of passing out-of-bounds index.
    items = 1;
    expect(resolveSafeSelectedIndex(selectedIndex, items)).toBe(0);
    expect(controller.commit(fakeEvent)).toBe(true);
    expect(commits).toEqual([0]);
    expect(prevented).toBe(4);

    // IME composition yields completely without preventing default.
    const imeEvent = {
      isComposing: true,
      keyCode: 229,
      preventDefault: () => {
        prevented += 100;
      },
    } as unknown as KeyboardEvent;
    expect(controller.step(imeEvent, 1)).toBe(false);
    expect(prevented).toBe(4);

    expect(controller.escape(fakeEvent)).toBe(true);
    expect(dismissed).toBe(true);
  });

  test("strips redundant (plugin) prefixes from slash descriptions and accepts yen aliases for skill triggers", () => {
    expect(
      formatSlashCommandDescription(
        "frontend-design:frontend-design",
        "(frontend-design) Guidance for distinctive visual design",
        "[brief]",
      ),
    ).toBe("Guidance for distinctive visual design");
    expect(formatSlashCommandDescription("compact", "", "[focus]")).toBe(
      "[focus]",
    );
    expect(
      formatSlashCommandDescription("compact", "Summarize chat", "[focus]"),
    ).toBe("Summarize chat");

    expect(extractActiveSkillTrigger("¥review")).toEqual({
      trigger: "$",
      query: "review",
    });
    expect(extractActiveSkillTrigger("请用￥")).toEqual({
      trigger: "$",
      query: "",
    });
    expect(extractActiveSkillTrigger("$100")).toBeNull();
    expect(extractActiveSkillTrigger("¥100")).toBeNull();
  });
});
