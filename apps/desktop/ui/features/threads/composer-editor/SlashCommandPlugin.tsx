/**
 * Lexical plugin implementing dual-mode `/` completion reusing `ComposerTokenPopover`
 * and `useLexicalTokenPopover`. Prompt-start `/` lists slash commands plus compatible skills
 * (auto-normalizing leading Chinese `、` -> `/`); mid-prompt `/` lists compatible skills only.
 * Selecting a skill inserts an atomic `SkillMentionNode` pill matching `$` and `+`.
 */

import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type {
  ProviderCapabilities,
  ProviderLaunchSpec,
  SkillEntry,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  type EditorState,
  type LexicalEditor,
} from "lexical";
import {
  type MutableRefObject,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useProviderCatalog } from "@/features/threads/composer-catalog/useProviderCatalog";
import { filterEnabledSkills, rankComposerSkills } from "@/lib/skillUtils";
import { useSettingsStore, useWorkspaceExtensionsQuery } from "@/state";
import {
  buildSkillPopoverItem,
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
import { replaceTextTokenWithSkillMention } from "./SkillMentionNode";
import { $createSlashCommandNode } from "./SlashCommandNode";
import {
  createSlashTriggerSnapshot,
  formatSlashCommandDescription,
  isSlashPopupSuppressedByUpdateTags,
  type LocalSlashCommandAction,
  mergeSlashCommandCandidates,
  normalizeLeadingChineseSlash,
  rankSlashCommandCandidates,
  type SlashCommandCandidate,
  type SlashTriggerMode,
  shouldNormalizeLeadingChineseSlash,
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
  workspaceId?: string | null;
  worktreePath?: string | null;
  providerInstanceId?: string | null;
  activeProvider?: string | null;
  disabled?: boolean;
  suppressPopup?: boolean;
  onOpenChange?: (open: boolean) => void;
  onExecuteLocalCommand: (action: LocalSlashCommandAction) => void;
}

type SlashEntry =
  | { kind: "command"; command: SlashCommandCandidate }
  | { kind: "skill"; skill: SkillEntry };

const EMPTY_SKILLS: readonly SkillEntry[] = [];

// Reads the current collapsed TextNode selection and flags prompt-start vs non-first-line-start positions.
function readSlashTextSelection(): {
  node: ReturnType<typeof $createTextNode>;
  snapshot: ComposerTextSelectionSnapshot;
  isAtPromptStart: boolean;
  isAtNonFirstLineStart: boolean;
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
  const previousSibling = node.getPreviousSibling();
  const isAtNonFirstLineStart =
    !isAtPromptStart &&
    (previousSibling === null || $isLineBreakNode(previousSibling));
  const text = node.getTextContent();
  return {
    node,
    isAtPromptStart,
    isAtNonFirstLineStart,
    snapshot: {
      cursorOffset: anchor.offset,
      nodeKey: node.getKey(),
      text,
      textBeforeCursor: text.slice(0, anchor.offset),
    },
  };
}

// Defers leading Chinese `、` -> `/` normalization outside active IME composition.
function scheduleChineseSlashNormalization(
  editor: LexicalEditor,
  normalizingChineseRef: MutableRefObject<boolean>,
): void {
  normalizingChineseRef.current = true;
  queueMicrotask(() => {
    if (editor.isComposing()) {
      normalizingChineseRef.current = false;
      return;
    }
    editor.update(
      () => {
        const current = readSlashTextSelection();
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
}

// Combines ranked slash commands (prompt-start only) and compatible skills without duplicates.
function buildSlashEntries(params: {
  triggerMode: SlashTriggerMode;
  allCandidates: readonly SlashCommandCandidate[];
  skills: readonly SkillEntry[];
  disabledUserSkills: readonly string[];
  activeProvider: string | null;
  activeQuery: string;
}): SlashEntry[] {
  const commandEntries: SlashEntry[] =
    params.triggerMode === "prompt_start"
      ? rankSlashCommandCandidates(
          params.allCandidates,
          params.activeQuery,
        ).map((command) => ({ kind: "command", command }))
      : [];
  const seenCommandNames = new Set(
    commandEntries
      .filter(
        (e): e is { kind: "command"; command: SlashCommandCandidate } =>
          e.kind === "command",
      )
      .map((e) => e.command.name.toLowerCase()),
  );
  const compatibleSkills = rankComposerSkills(
    filterEnabledSkills(params.skills, params.disabledUserSkills, {
      activeProvider: params.activeProvider,
    }),
    params.activeQuery,
    params.activeProvider,
  );
  const skillEntries: SlashEntry[] = compatibleSkills
    .filter((skill) => !seenCommandNames.has(skill.name.toLowerCase()))
    .map((skill) => ({ kind: "skill", skill }));
  return [...commandEntries, ...skillEntries];
}

// Replaces the active `/query` token with either a local command reset, SlashCommandNode, or SkillMentionNode.
function commitSlashEntryInEditor(
  editor: LexicalEditor,
  entry: SlashEntry,
  tokenSnapshot: ActiveComposerTokenSnapshot,
): void {
  editor.update(() => {
    const current = readSlashTextSelection();
    if (!current) return;
    const range = getTokenReplacementRange(tokenSnapshot, current.snapshot);
    if (!range) return;

    const { node, snapshot: sel } = current;
    const after = sel.text.slice(range.end);

    if (entry.kind === "command") {
      const candidate = entry.command;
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
      const trailingNode = $createTextNode(
        after.startsWith(" ") ? after : ` ${after}`,
      );
      node.replace(commandNode);
      commandNode.insertAfter(trailingNode);
      trailingNode.select(1, 1);
      return;
    }

    replaceTextTokenWithSkillMention(node, range.start, range.end, entry.skill);
  });
}

// Projects merged slash entries into popover rows for `ComposerTokenPopover`.
function buildSlashPopoverItems(
  entries: readonly SlashEntry[],
  t: TFunction,
): ComposerTokenPopoverItem[] {
  return entries.map((entry) => {
    if (entry.kind === "command") {
      const candidate = entry.command;
      return {
        id: candidate.id,
        label: `/${candidate.name}`,
        secondary: formatSlashCommandDescription(
          candidate.name,
          candidate.description,
          candidate.argumentHint,
        ),
        kind: "command",
        hideIcon: true,
      };
    }
    return buildSkillPopoverItem(entry.skill, t, `skill:${entry.skill.id}`);
  });
}

// Lexical plugin managing dual-mode `/` command and skill completion inside the composer.
export function SlashCommandPlugin({
  providerSettings,
  providerCapabilities = null,
  allowCompactCommand = false,
  workspacePath,
  workspaceId = null,
  worktreePath = null,
  providerInstanceId = null,
  activeProvider = null,
  disabled = false,
  suppressPopup = false,
  onOpenChange,
  onExecuteLocalCommand,
}: SlashCommandPluginProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const normalizingChineseRef = useRef(false);
  const commitCandidateRef = useRef<(index: number) => void>(() => {});
  const [triggerMode, setTriggerMode] =
    useState<SlashTriggerMode>("prompt_start");

  const readNextToken = useCallback(
    ({
      editorState,
      isComposing,
    }: {
      editorState: EditorState;
      isComposing: boolean;
    }) => {
      let needsNormalization = false;
      let nextToken: ActiveComposerTokenSnapshot | null = null;
      let nextMode: SlashTriggerMode = "prompt_start";
      editorState.read(() => {
        const current = readSlashTextSelection();
        if (!current) return;
        if (
          current.isAtPromptStart &&
          !normalizingChineseRef.current &&
          shouldNormalizeLeadingChineseSlash({
            text: current.snapshot.text,
            cursorOffset: current.snapshot.cursorOffset,
            isAtPromptStart: true,
            isComposing,
          })
        ) {
          needsNormalization = true;
        }
        const detected = createSlashTriggerSnapshot(
          current.snapshot,
          current.isAtPromptStart,
          current.isAtNonFirstLineStart,
        );
        if (detected) {
          nextToken = detected.snapshot;
          nextMode = detected.mode;
        }
      });
      if (needsNormalization) {
        scheduleChineseSlashNormalization(editor, normalizingChineseRef);
        return { nextToken: null, handledMutation: true };
      }
      if (nextToken) {
        setTriggerMode((prev) => (prev === nextMode ? prev : nextMode));
      }
      return { nextToken };
    },
    [editor],
  );

  const entriesRef = useRef<SlashEntry[]>([]);
  const popover = useLexicalTokenPopover({
    trigger: "/",
    enabled: !disabled && !suppressPopup,
    getItemCount: () => entriesRef.current.length,
    shouldSuppressUpdate: isSlashPopupSuppressedByUpdateTags,
    readNextToken,
    onCommitIndex: (index) => commitCandidateRef.current(index),
    onOpenChange,
  });

  const { snapshot, isLoading: catalogLoading } = useProviderCatalog({
    settings: providerSettings,
    workspacePath,
    enabled: popover.isOpen && triggerMode === "prompt_start",
  });
  const effectiveInstanceId =
    providerInstanceId ?? providerSettings.instanceId ?? null;
  const effectiveProvider = activeProvider ?? providerSettings.provider;
  const { query: skillsQuery } = useWorkspaceExtensionsQuery({
    workspaceId,
    worktreePath,
    providerInstanceId: effectiveInstanceId,
    enabled: popover.isOpen,
  });
  const disabledUserSkills = useSettingsStore(
    (state) => state.settings.disabledUserSkills,
  );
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
  const entries = useMemo(
    () =>
      buildSlashEntries({
        triggerMode,
        allCandidates,
        skills: skillsQuery.data?.skills ?? EMPTY_SKILLS,
        disabledUserSkills,
        activeProvider: effectiveProvider,
        activeQuery,
      }),
    [
      activeQuery,
      allCandidates,
      disabledUserSkills,
      effectiveProvider,
      skillsQuery.data?.skills,
      triggerMode,
    ],
  );
  entriesRef.current = entries;

  const commitCandidate = useCallback(
    (index: number) => {
      const entry = entries[index];
      const tokenSnapshot = popover.activeTokenRef.current;
      if (!entry || !tokenSnapshot) return;
      commitSlashEntryInEditor(editor, entry, tokenSnapshot);
      popover.clearActiveToken();
      if (entry.kind === "command" && entry.command.localAction) {
        onExecuteLocalCommand(entry.command.localAction);
      }
    },
    [editor, entries, onExecuteLocalCommand, popover],
  );
  commitCandidateRef.current = commitCandidate;

  const popoverItems = useMemo(
    () => buildSlashPopoverItems(entries, t),
    [entries, t],
  );
  const isLoading =
    (triggerMode === "prompt_start" && catalogLoading) ||
    skillsQuery.isFetching;
  const emptyText =
    triggerMode === "mid_prompt"
      ? activeQuery
        ? t("extensions.composerSkillNoMatches", { token: `/${activeQuery}` })
        : t("extensions.composerSkillEmpty")
      : activeQuery
        ? t("composer.slashNoMatches", { query: activeQuery })
        : t("composer.slashEmpty");

  return (
    <ComposerTokenPopover
      open={popover.isOpen}
      trigger="/"
      title={
        triggerMode === "prompt_start"
          ? t("composer.slashSectionTitle")
          : t("extensions.composerSkillPopoverTitle")
      }
      showHeader={true}
      items={popoverItems}
      selectedIndex={popover.selectedIndex}
      loading={isLoading}
      errorText={null}
      emptyText={emptyText}
      hasQuery={activeQuery.length > 0}
      searchHint={
        triggerMode === "mid_prompt"
          ? t("extensions.composerSkillSearchHint")
          : t("composer.slashSearchHint")
      }
      onSelect={commitCandidate}
      onHover={popover.setSelectedIndex}
    />
  );
}
