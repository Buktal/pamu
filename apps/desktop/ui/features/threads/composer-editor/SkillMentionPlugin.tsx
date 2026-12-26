/**
 * Lexical plugin implementing `$` workspace skill autocomplete and in-place agent-switch
 * compatibility reconciliation for existing draft `SkillMentionNode` pills.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { SkillEntry } from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  type EditorState,
  type LexicalEditor,
  type TextNode,
} from "lexical";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { filterEnabledSkills, rankComposerSkills } from "@/lib/skillUtils";
import { useSettingsStore, useWorkspaceExtensionsQuery } from "@/state";
import {
  buildSkillPopoverItem,
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
import { PROGRAMMATIC_UPDATE_TAG } from "./referenceMarkdown";
import {
  $collectSkillMentionNodes,
  $reconcileEditorSkillCompatibility,
  replaceTextTokenWithSkillMention,
} from "./SkillMentionNode";
import {
  type ActiveComposerTokenSnapshot,
  type ComposerTextSelectionSnapshot,
  getTokenReplacementRange,
  reconcileActiveTokenSnapshot,
} from "./tokenTriggers";
import { useLexicalTokenPopover } from "./useLexicalTokenPopover";

export interface SkillMentionPluginProps {
  workspaceId: string | null;
  worktreePath?: string | null;
  providerInstanceId?: string | null;
  activeProvider?: string | null;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
}

// Reads the current collapsed Lexical TextNode selection for `$` skill trigger extraction.
function readCollapsedTextSelection(): {
  textNode: TextNode;
  snapshot: ComposerTextSelectionSnapshot;
} | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return null;
  }
  const { anchor } = selection;
  if (anchor.type !== "text") {
    return null;
  }
  const node = anchor.getNode();
  if (!$isTextNode(node)) {
    return null;
  }
  const text = node.getTextContent();
  return {
    textNode: node,
    snapshot: {
      cursorOffset: anchor.offset,
      nodeKey: node.getKey(),
      text,
      textBeforeCursor: text.slice(0, anchor.offset),
    },
  };
}

const EMPTY_SKILLS: readonly SkillEntry[] = [];

// Replaces the active `$query` token in Lexical with an atomic SkillMentionNode pill.
function commitSkillCandidateInEditor(
  editor: LexicalEditor,
  skill: SkillEntry,
  tokenSnapshot: ActiveComposerTokenSnapshot,
): void {
  editor.update(() => {
    const current = readCollapsedTextSelection();
    if (!current) return;
    const range = getTokenReplacementRange(tokenSnapshot, current.snapshot);
    if (!range) return;

    replaceTextTokenWithSkillMention(
      current.textNode,
      range.start,
      range.end,
      skill,
    );
  });
}

// Projects ranked skills into popover rows for `ComposerTokenPopover`.
function buildSkillPopoverItems(
  rankedSkills: readonly SkillEntry[],
  t: TFunction,
): ComposerTokenPopoverItem[] {
  return rankedSkills.map((skill) => buildSkillPopoverItem(skill, t));
}

// Lexical plugin managing `$` skill search, preview, `$<skillName>` insertion, and compatibility reconciliation.
export function SkillMentionPlugin({
  workspaceId,
  worktreePath = null,
  providerInstanceId = null,
  activeProvider = null,
  disabled = false,
  onOpenChange,
}: SkillMentionPluginProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const commitCandidateRef = useRef<(index: number) => void>(() => {});
  const rankedSkillsRef = useRef<SkillEntry[]>([]);
  const [hasDraftSkills, setHasDraftSkills] = useState(false);

  const readNextToken = useCallback(
    ({
      editorState,
      previousToken,
      selectionOnly,
    }: {
      editorState: EditorState;
      previousToken: ActiveComposerTokenSnapshot | null;
      selectionOnly: boolean;
    }) => {
      let nextToken: ActiveComposerTokenSnapshot | null = null;
      editorState.read(() => {
        const current = readCollapsedTextSelection();
        if (!current) {
          nextToken = null;
          return;
        }
        nextToken = reconcileActiveTokenSnapshot(
          previousToken,
          current.snapshot,
          selectionOnly,
          ["$"],
        );
      });
      return { nextToken };
    },
    [],
  );

  const popover = useLexicalTokenPopover({
    trigger: "$",
    enabled: !disabled,
    getItemCount: () => rankedSkillsRef.current.length,
    readNextToken,
    onCommitIndex: (index) => commitCandidateRef.current(index),
    onOpenChange,
  });

  // Tracks whether the editor holds any draft SkillMentionNode so compatibility reconciliation stays fresh.
  useEffect(() => {
    const syncHasSkills = () => {
      let present = false;
      editor.getEditorState().read(() => {
        present = $collectSkillMentionNodes().length > 0;
      });
      setHasDraftSkills((prev) => (prev === present ? prev : present));
    };
    syncHasSkills();
    return editor.registerUpdateListener(() => {
      syncHasSkills();
    });
  }, [editor]);

  // Lazily loads skills via shared React Query cache when the `$` popover opens or draft pills exist.
  const { query: skillsQuery } = useWorkspaceExtensionsQuery({
    workspaceId,
    worktreePath,
    providerInstanceId,
    enabled: popover.isOpen || hasDraftSkills,
  });
  const skills = skillsQuery.data?.skills ?? EMPTY_SKILLS;
  const isLoading = skillsQuery.isFetching;

  const disabledUserSkills = useSettingsStore(
    (state) => state.settings.disabledUserSkills,
  );
  const effectiveProvider =
    activeProvider ?? skillsQuery.data?.activeProvider ?? null;

  // Reconciles draft SkillMentionNode pills in place when the selected agent or extension snapshot changes.
  useEffect(() => {
    if (!hasDraftSkills) return;
    editor.update(
      () => {
        $reconcileEditorSkillCompatibility(
          skillsQuery.data?.skills,
          disabledUserSkills,
          effectiveProvider,
        );
      },
      { tag: PROGRAMMATIC_UPDATE_TAG },
    );
  }, [
    disabledUserSkills,
    editor,
    effectiveProvider,
    hasDraftSkills,
    skillsQuery.data?.skills,
  ]);

  const activeQuery = popover.activeToken?.query ?? "";
  const rankedSkills = useMemo(
    () =>
      rankComposerSkills(
        filterEnabledSkills(skills, disabledUserSkills, {
          activeProvider: effectiveProvider,
        }),
        activeQuery,
        effectiveProvider,
      ),
    [activeQuery, disabledUserSkills, effectiveProvider, skills],
  );
  rankedSkillsRef.current = rankedSkills;

  const commitCandidate = useCallback(
    (index: number) => {
      const skill = rankedSkills[index];
      const tokenSnapshot = popover.activeTokenRef.current;
      if (!skill || !tokenSnapshot) return;
      commitSkillCandidateInEditor(editor, skill, tokenSnapshot);
      popover.clearActiveToken();
    },
    [editor, popover, rankedSkills],
  );
  commitCandidateRef.current = commitCandidate;

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () => buildSkillPopoverItems(rankedSkills, t),
    [rankedSkills, t],
  );

  return (
    <ComposerTokenPopover
      open={popover.isOpen}
      trigger="$"
      title={t("extensions.composerSkillPopoverTitle")}
      showHeader={false}
      items={popoverItems}
      selectedIndex={popover.selectedIndex}
      loading={isLoading}
      errorText={null}
      emptyText={
        activeQuery
          ? t("extensions.composerSkillNoMatches", {
              token: `$${activeQuery}`,
            })
          : t("extensions.composerSkillEmpty")
      }
      hasQuery={activeQuery.length > 0}
      searchHint={t("extensions.composerSkillSearchHint")}
      onSelect={commitCandidate}
      onHover={popover.setSelectedIndex}
    />
  );
}
