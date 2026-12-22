/**
 * Lexical plugin implementing `/` slash command completion reusing `ComposerTokenPopover`
 * and `useLexicalTokenPopover`. Triggers strictly at prompt start (auto-normalizing leading Chinese
 * `、` -> `/`), executes local UI commands (`/model`, `/mode`) immediately without submitting, and
 * inserts atomic `SlashCommandNode` + space for provider-native commands without shadowing native names.
 */

import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { ProviderCapabilities, ProviderLaunchSpec } from "@pamu/contracts";
import {
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isTextNode,
  type EditorState,
} from "lexical";
import { SlidersHorizontal, Terminal } from "lucide-react";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useProviderCatalog } from "@/features/threads/composer-catalog/useProviderCatalog";
import {
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
import { $createSlashCommandNode } from "./SlashCommandNode";
import {
  createPromptStartSlashSnapshot,
  isSlashPopupSuppressedByUpdateTags,
  type LocalSlashCommandAction,
  mergeSlashCommandCandidates,
  normalizeLeadingChineseSlash,
  rankSlashCommandCandidates,
  shouldNormalizeLeadingChineseSlash,
  slashCommandBadgeKey,
} from "./slashCommandHelpers";
import {
  type ActiveComposerTokenSnapshot,
  type ComposerTextSelectionSnapshot,
  getTokenReplacementRange,
} from "./tokenTriggers";
import { useLexicalTokenPopover } from "./useLexicalTokenPopover";

export interface SlashCommandPluginProps {
  providerSettings: ProviderLaunchSpec;
  providerCapabilities?: ProviderCapabilities | null;
  allowCompactCommand?: boolean;
  workspacePath: string | null;
  disabled?: boolean;
  suppressPopup?: boolean;
  onOpenChange?: (open: boolean) => void;
  onExecuteLocalCommand: (action: LocalSlashCommandAction) => void;
}

// Reads the current collapsed TextNode selection and reports whether that node sits at document prompt start.
function readPromptStartTextSelection(): {
  node: ReturnType<typeof $createTextNode>;
  snapshot: ComposerTextSelectionSnapshot;
  isAtPromptStart: boolean;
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

  const root = $getRoot();
  const firstBlock = root.getFirstChild();
  const isAtPromptStart =
    firstBlock !== null &&
    $isElementNode(firstBlock) &&
    firstBlock.getFirstChild() === node;

  const text = node.getTextContent();
  return {
    node,
    isAtPromptStart,
    snapshot: {
      cursorOffset: anchor.offset,
      nodeKey: node.getKey(),
      text,
      textBeforeCursor: text.slice(0, anchor.offset),
    },
  };
}

// Lexical plugin managing `/` prompt-start slash command discovery, fuzzy ranking, and execution/insertion.
export function SlashCommandPlugin({
  providerSettings,
  providerCapabilities = null,
  allowCompactCommand = false,
  workspacePath,
  disabled = false,
  suppressPopup = false,
  onOpenChange,
  onExecuteLocalCommand,
}: SlashCommandPluginProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const normalizingChineseRef = useRef(false);
  const commitCandidateRef = useRef<(index: number) => void>(() => {});

  // Reads the prompt-start `/` token and defers Chinese `、` -> `/` normalization strictly outside IME composition.
  const readNextToken = useCallback(
    ({
      editorState,
      isComposing,
    }: {
      editorState: EditorState;
      isComposing: boolean;
    }) => {
      let needsChineseSlashNormalization = false;
      let nextToken: ActiveComposerTokenSnapshot | null = null;
      editorState.read(() => {
        const current = readPromptStartTextSelection();
        if (!current?.isAtPromptStart) {
          nextToken = null;
          return;
        }
        if (
          !normalizingChineseRef.current &&
          shouldNormalizeLeadingChineseSlash({
            text: current.snapshot.text,
            cursorOffset: current.snapshot.cursorOffset,
            isAtPromptStart: current.isAtPromptStart,
            isComposing,
          })
        ) {
          needsChineseSlashNormalization = true;
        }
        nextToken = createPromptStartSlashSnapshot(current.snapshot, true);
      });

      if (needsChineseSlashNormalization) {
        normalizingChineseRef.current = true;
        queueMicrotask(() => {
          if (editor.isComposing()) {
            normalizingChineseRef.current = false;
            return;
          }
          editor.update(
            () => {
              const current = readPromptStartTextSelection();
              if (
                !current ||
                !shouldNormalizeLeadingChineseSlash({
                  text: current.snapshot.text,
                  cursorOffset: current.snapshot.cursorOffset,
                  isAtPromptStart: current.isAtPromptStart,
                  isComposing: false,
                })
              ) {
                return;
              }
              const offset = current.snapshot.cursorOffset;
              current.node.setTextContent(
                normalizeLeadingChineseSlash(current.snapshot.text),
              );
              current.node.select(offset, offset);
            },
            {
              onUpdate: () => {
                normalizingChineseRef.current = false;
              },
            },
          );
        });
        return { nextToken: null, handledMutation: true };
      }

      return { nextToken };
    },
    [editor],
  );

  // Placeholder candidate count is reconciled via `rankedCandidates.length` after catalog lookup.
  const rankedCandidatesRef = useRef<
    ReturnType<typeof rankSlashCommandCandidates>
  >([]);

  const popover = useLexicalTokenPopover({
    trigger: "/",
    enabled: !disabled && !suppressPopup,
    getItemCount: () => rankedCandidatesRef.current.length,
    shouldSuppressUpdate: isSlashPopupSuppressedByUpdateTags,
    readNextToken,
    onCommitIndex: (index) => commitCandidateRef.current(index),
    onOpenChange,
  });

  // Fetches provider catalog strictly on demand when the `/` popover opens (reusing React Query cache).
  const { snapshot, isLoading } = useProviderCatalog({
    settings: providerSettings,
    workspacePath,
    enabled: popover.isOpen,
  });

  const activeQuery = popover.activeToken?.query ?? "";
  const allCandidates = useMemo(
    () =>
      mergeSlashCommandCandidates(
        snapshot.slashCommands,
        {
          model: t("composer.slashLocalModelDescription"),
          mode: t("composer.slashLocalModeDescription"),
          compact: t("composer.slashCompactDescription"),
          compactArgumentHint: t("composer.slashCompactArgumentHint"),
        },
        {
          allowCompact: allowCompactCommand,
          compactSupported: Boolean(providerCapabilities?.compact),
          compactCustomInstructions: Boolean(
            providerCapabilities?.compactCustomInstructions,
          ),
        },
      ),
    [
      allowCompactCommand,
      providerCapabilities?.compact,
      providerCapabilities?.compactCustomInstructions,
      snapshot.slashCommands,
      t,
    ],
  );
  const rankedCandidates = useMemo(
    () => rankSlashCommandCandidates(allCandidates, activeQuery),
    [activeQuery, allCandidates],
  );
  rankedCandidatesRef.current = rankedCandidates;

  // Executes a local UI command immediately without submitting, or inserts an atomic native SlashCommandNode + space.
  const commitCandidate = useCallback(
    (index: number) => {
      const candidate = rankedCandidates[index];
      const tokenSnapshot = popover.activeTokenRef.current;
      if (!candidate || !tokenSnapshot) return;

      editor.update(() => {
        const current = readPromptStartTextSelection();
        if (!current) return;
        const range = getTokenReplacementRange(tokenSnapshot, current.snapshot);
        if (!range) return;

        const { node, snapshot: sel } = current;
        const after = sel.text.slice(range.end);

        if (candidate.localAction) {
          const remaining = after.replace(/^\s+/, "");
          node.setTextContent(remaining);
          node.select(0, 0);
          return;
        }

        const commandNode = $createSlashCommandNode({
          name: candidate.name,
          source: candidate.source === "local" ? "native" : candidate.source,
          argumentHint: candidate.argumentHint,
        });
        const trailingText = after.startsWith(" ") ? after : ` ${after}`;
        const trailingNode = $createTextNode(trailingText);
        node.replace(commandNode);
        commandNode.insertAfter(trailingNode);
        trailingNode.select(1, 1);
      });

      popover.clearActiveToken();
      if (candidate.localAction) {
        onExecuteLocalCommand(candidate.localAction);
      }
    },
    [editor, onExecuteLocalCommand, popover, rankedCandidates],
  );
  commitCandidateRef.current = commitCandidate;

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () =>
      rankedCandidates.map((candidate) => {
        const secondaryParts = [
          candidate.argumentHint,
          candidate.description,
        ].filter((part): part is string => Boolean(part && part.length > 0));
        return {
          id: candidate.id,
          label: `/${candidate.name}`,
          secondary:
            secondaryParts.length > 0 ? secondaryParts.join(" · ") : undefined,
          kind: "command",
          badge: t(slashCommandBadgeKey(candidate.source)),
          icon:
            candidate.source === "local" ? (
              <SlidersHorizontal className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
            ),
        };
      }),
    [rankedCandidates, t],
  );

  return (
    <ComposerTokenPopover
      open={popover.isOpen}
      trigger="/"
      title={t("composer.slashPopoverTitle")}
      items={popoverItems}
      selectedIndex={popover.selectedIndex}
      loading={isLoading}
      errorText={null}
      emptyText={
        activeQuery
          ? t("composer.slashNoMatches", { query: activeQuery })
          : t("composer.slashEmpty")
      }
      footerHint={t("composer.slashKeyboardHint")}
      onSelect={commitCandidate}
      onHover={popover.setSelectedIndex}
    />
  );
}
