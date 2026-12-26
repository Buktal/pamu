/**
 * Lexical plugin implementing `$` workspace skill autocomplete reusing `ComposerTokenPopover`
 * and `useLexicalTokenPopover`. Lazily queries discovered skills via shared React Query cache
 * (`useSafeQueryClient`), excluding numeric currency inputs (`$5`, `$100`) and shadowed
 * user-global duplicates.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { SkillEntry } from "@pamu/contracts";
import {
  $createTextNode,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  type EditorState,
  type TextNode,
} from "lexical";
import { WandSparkles } from "lucide-react";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { filterEnabledSkills, rankComposerSkills } from "@/lib/skillUtils";
import { useSettingsStore, useWorkspaceExtensionsQuery } from "@/state";
import {
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
import { $createSkillMentionNode } from "./SkillMentionNode";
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

// Lexical plugin managing `$` skill search, preview, and `$<skillName> ` insertion inside the composer.
export function SkillMentionPlugin({
  workspaceId,
  worktreePath = null,
  disabled = false,
  onOpenChange,
}: SkillMentionPluginProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const commitCandidateRef = useRef<(index: number) => void>(() => {});
  const rankedSkillsRef = useRef<SkillEntry[]>([]);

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

  // Lazily loads skills via shared React Query cache when the `$` popover opens.
  const { query: skillsQuery } = useWorkspaceExtensionsQuery({
    workspaceId,
    worktreePath,
    enabled: popover.isOpen,
  });
  const skills = skillsQuery.data?.skills ?? EMPTY_SKILLS;
  const isLoading = skillsQuery.isFetching;

  const disabledUserSkills = useSettingsStore(
    (state) => state.settings.disabledUserSkills,
  );
  const activeQuery = popover.activeToken?.query ?? "";
  const rankedSkills = useMemo(
    () =>
      rankComposerSkills(
        filterEnabledSkills(skills, disabledUserSkills),
        activeQuery,
      ),
    [activeQuery, disabledUserSkills, skills],
  );
  rankedSkillsRef.current = rankedSkills;

  const commitCandidate = useCallback(
    (index: number) => {
      const skill = rankedSkills[index];
      const tokenSnapshot = popover.activeTokenRef.current;
      if (!skill || !tokenSnapshot) return;

      editor.update(() => {
        const current = readCollapsedTextSelection();
        if (!current) return;
        const range = getTokenReplacementRange(tokenSnapshot, current.snapshot);
        if (!range) return;

        const { textNode, snapshot: sel } = current;
        const before = sel.text.slice(0, range.start);
        const after = sel.text.slice(range.end);
        const skillNode = $createSkillMentionNode({ name: skill.name });
        const trailingText = after.startsWith(" ") ? after : ` ${after}`;
        const trailingNode = $createTextNode(trailingText);

        if (before.length > 0) {
          textNode.setTextContent(before);
          textNode.insertAfter(skillNode);
        } else {
          textNode.replace(skillNode);
        }
        skillNode.insertAfter(trailingNode);
        trailingNode.select(1, 1);
      });

      popover.clearActiveToken();
    },
    [editor, popover, rankedSkills],
  );
  commitCandidateRef.current = commitCandidate;

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () =>
      rankedSkills.map((skill) => {
        const scopeLabel = t(`extensions.skillScopeInline.${skill.scope}`);
        const detail = skill.description.trim();
        return {
          id: skill.id,
          label: skill.name,
          secondary: detail ? `${scopeLabel} · ${detail}` : scopeLabel,
          kind: "command",
          icon: (
            <WandSparkles className="size-4 shrink-0 text-muted-foreground" />
          ),
        };
      }),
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
