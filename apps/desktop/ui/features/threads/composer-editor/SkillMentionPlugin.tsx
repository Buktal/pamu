/**
 * Lexical plugin implementing `$` workspace skill autocomplete reusing `ComposerTokenPopover`
 * and `useLexicalTokenPopover`. Lazily fetches discovered skills on open without requiring a
 * surrounding React Query provider, excluding numeric currency inputs (`$5`, `$100`) and shadowed
 * user-global duplicates.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { SkillEntry } from "@pamu/contracts";
import {
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  type EditorState,
  type TextNode,
} from "lexical";
import { Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getWorkspaceExtensions } from "@/agent/extensions";
import {
  filterEnabledSkills,
  formatInsertedSkillToken,
  rankComposerSkills,
} from "@/lib/skillUtils";
import { useSettingsStore } from "@/state";
import {
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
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
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);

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

  // Lazily loads skills from backend discovery when the `$` popover opens for the active workspace.
  useEffect(() => {
    if (!popover.isOpen) return;
    let cancelled = false;
    setIsLoading(true);
    void getWorkspaceExtensions({
      workspaceId,
      worktreePath,
      forceRefresh: false,
    })
      .then((snap) => {
        if (!cancelled) {
          setSkills(snap.skills);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSkills([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [popover.isOpen, workspaceId, worktreePath]);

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
        const token = formatInsertedSkillToken(skill.name);
        const spacer = after.startsWith(" ") ? "" : " ";
        const nextText = `${before}${token}${spacer}${after}`;
        const nextCaret = before.length + token.length + spacer.length;
        textNode.setTextContent(nextText);
        textNode.select(nextCaret, nextCaret);
      });

      popover.clearActiveToken();
    },
    [editor, popover, rankedSkills],
  );
  commitCandidateRef.current = commitCandidate;

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () =>
      rankedSkills.map((skill) => ({
        id: skill.id,
        label: `$${skill.name}`,
        secondary: skill.description || skill.sourceLabel,
        kind: "command",
        badge: t(`extensions.scopeBadge.${skill.scope}`),
        icon: <Sparkles className="size-3.5 shrink-0 text-muted-foreground" />,
      })),
    [rankedSkills, t],
  );

  return (
    <ComposerTokenPopover
      open={popover.isOpen}
      trigger="$"
      title={t("extensions.composerSkillPopoverTitle")}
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
      footerHint={t("extensions.composerSkillKeyboardHint")}
      onSelect={commitCandidate}
      onHover={popover.setSelectedIndex}
    />
  );
}
