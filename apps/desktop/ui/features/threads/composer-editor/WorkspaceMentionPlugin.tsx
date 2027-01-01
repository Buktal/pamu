/**
 * Lexical plugin implementing `@` workspace file, directory, and virtual context (`@git`, `@diff`,
 * `@branch`, `@terminal`) completion. Reuses `useLexicalTokenPopover` for IME freezing, Escape
 * memory, and keyboard navigation, inserting atomic `WorkspaceReferenceNode` chips.
 */

import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { WorkspaceFileEntry, WorkspaceReference } from "@pamu/contracts";
import { debounce } from "es-toolkit";
import type { TFunction } from "i18next";
import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { searchWorkspaceFiles } from "@/agent/client";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { extractErrorMessage } from "@/i18n";
import { getParentRelativeDir } from "@/lib/executionRoot";
import { appToast } from "@/state";
import {
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
import {
  type ActiveComposerTokenSnapshot,
  getTokenReplacementRange,
} from "./tokenTriggers";
import {
  $readCollapsedTextSelection,
  createReconciledTokenReader,
  useLexicalTokenPopover,
} from "./useLexicalTokenPopover";
import {
  filterVirtualMentionEntries,
  resolveVirtualMentionContext,
  type VirtualMentionEntry,
} from "./virtual-context/virtualContextMentions";
import { $createWorkspaceReferenceNode } from "./WorkspaceReferenceNode";

export interface WorkspaceMentionPluginProps {
  workspaceId?: string | null;
  worktreePath?: string | null;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
}

type MentionCandidate =
  | { type: "virtual"; entry: VirtualMentionEntry }
  | { type: "file"; entry: WorkspaceFileEntry };

const SEARCH_DEBOUNCE_MS = 60;
const READ_WORKSPACE_MENTION_TOKEN = createReconciledTokenReader(["@"]);

// Replaces the active `@query` span with an atomic workspace reference chip followed by a space or Markdown block.
function insertWorkspaceRefChipInSelection(
  snapshot: ActiveComposerTokenSnapshot,
  reference: WorkspaceReference,
  trailingMarkdown?: string,
): void {
  const current = $readCollapsedTextSelection();
  const chipNode = $createWorkspaceReferenceNode({
    relativePath: reference.relativePath,
    label: reference.label,
    kind: reference.kind,
  });

  if (current) {
    const range = getTokenReplacementRange(snapshot, current.snapshot);
    if (range) {
      const { node, snapshot: sel } = current;
      const before = sel.text.slice(0, range.start);
      const after = sel.text.slice(range.end);
      const suffix = trailingMarkdown
        ? `\n${trailingMarkdown}\n${after}`
        : after.startsWith(" ")
          ? after
          : ` ${after}`;
      const trailingNode = $createTextNode(suffix);
      if (before.length > 0) {
        node.setTextContent(before);
        node.insertAfter(chipNode);
        chipNode.insertAfter(trailingNode);
      } else {
        node.replace(chipNode);
        chipNode.insertAfter(trailingNode);
      }
      const caretOffset = trailingMarkdown
        ? `\n${trailingMarkdown}\n`.length
        : 1;
      trailingNode.select(caretOffset, caretOffset);
      return;
    }
  }

  if (!trailingMarkdown) return;
  const root = $getRoot();
  const paragraph = $createParagraphNode();
  paragraph.append(chipNode);
  const blockNode = $createTextNode(`\n${trailingMarkdown}\n`);
  paragraph.append(blockNode);
  root.append(paragraph);
  blockNode.selectEnd();
}

// Converts virtual context and workspace file/folder candidates into popover row descriptors.
function buildMentionPopoverItems(
  candidates: readonly MentionCandidate[],
  t: TFunction,
): ComposerTokenPopoverItem[] {
  return candidates.map((candidate) => {
    if (candidate.type === "virtual") {
      const { entry } = candidate;
      return {
        id: `virtual:${entry.id}`,
        label: entry.label,
        secondary: t(entry.descriptionKey),
        icon: (
          <WorkspaceFileIcon
            name={entry.label}
            kind={entry.kind}
            className="size-4 shrink-0"
          />
        ),
      };
    }
    const { entry } = candidate;
    const parentDir = getParentRelativeDir(entry.relativePath);
    return {
      id: `${entry.kind}:${entry.relativePath}`,
      label: entry.label,
      secondary: parentDir.length > 0 ? parentDir : undefined,
      kind: entry.kind === "directory" ? "directory" : "file",
      icon: (
        <WorkspaceFileIcon
          name={entry.label}
          kind={entry.kind}
          className="size-4 shrink-0"
        />
      ),
    };
  });
}

// Lexical plugin managing `@` search across virtual Git/terminal context and workspace files.
export function WorkspaceMentionPlugin({
  workspaceId = null,
  worktreePath = null,
  disabled = false,
  onOpenChange,
}: WorkspaceMentionPluginProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const [entries, setEntries] = useState<WorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const virtualResolveSeqRef = useRef(0);
  const commitCandidateRef = useRef<(index: number) => void>(() => {});
  const candidatesRef = useRef<MentionCandidate[]>([]);

  const popover = useLexicalTokenPopover({
    trigger: "@",
    enabled: !disabled && Boolean(workspaceId?.trim()),
    getItemCount: () => candidatesRef.current.length,
    readNextToken: READ_WORKSPACE_MENTION_TOKEN,
    onCommitIndex: (index) => commitCandidateRef.current(index),
    onOpenChange,
  });

  const activeQuery = popover.activeToken?.query ?? "";
  const setSelectedIndex = popover.setSelectedIndex;

  const virtualEntries = useMemo(
    () => filterVirtualMentionEntries(activeQuery),
    [activeQuery],
  );

  const candidates = useMemo<MentionCandidate[]>(
    () => [
      ...virtualEntries.map(
        (entry): MentionCandidate => ({ type: "virtual", entry }),
      ),
      ...entries.map((entry): MentionCandidate => ({ type: "file", entry })),
    ],
    [entries, virtualEntries],
  );
  candidatesRef.current = candidates;

  const runSearch = useCallback(
    (params: {
      workspaceId: string;
      worktreePath: string | null;
      query: string;
      requestSeq: number;
      errorFallback: string;
    }) => {
      void searchWorkspaceFiles({
        workspaceId: params.workspaceId,
        worktreePath: params.worktreePath,
        query: params.query,
      })
        .then((response) => {
          if (requestSeqRef.current !== params.requestSeq) return;
          setEntries(response.entries);
          setSelectedIndex(0);
          setLoading(false);
        })
        .catch((error) => {
          if (requestSeqRef.current !== params.requestSeq) return;
          setEntries([]);
          setErrorText(extractErrorMessage(error) || params.errorFallback);
          setLoading(false);
        });
    },
    [setSelectedIndex],
  );

  const debouncedSearch = useMemo(
    () => debounce(runSearch, SEARCH_DEBOUNCE_MS),
    [runSearch],
  );

  useEffect(() => () => debouncedSearch.cancel(), [debouncedSearch]);

  useEffect(() => {
    const targetWorkspaceId = workspaceId?.trim();
    if (!popover.isOpen || !targetWorkspaceId) {
      debouncedSearch.cancel();
      requestSeqRef.current += 1;
      setEntries([]);
      setLoading(false);
      setErrorText(null);
      return;
    }

    const requestSeq = ++requestSeqRef.current;
    setLoading(true);
    setErrorText(null);
    const params = {
      workspaceId: targetWorkspaceId,
      worktreePath,
      query: activeQuery,
      requestSeq,
      errorFallback: t("composer.mentionSearchFailed"),
    };

    if (activeQuery.length === 0) {
      debouncedSearch.cancel();
      runSearch(params);
    } else {
      debouncedSearch(params);
    }
  }, [
    activeQuery,
    debouncedSearch,
    popover.isOpen,
    runSearch,
    t,
    workspaceId,
    worktreePath,
  ]);

  const commitCandidate = useCallback(
    (index: number) => {
      const candidate = candidatesRef.current[index];
      const snapshot = popover.activeTokenRef.current;
      if (!candidate || !snapshot) return;

      if (candidate.type === "file") {
        editor.update(() =>
          insertWorkspaceRefChipInSelection(snapshot, candidate.entry),
        );
        popover.clearActiveToken();
        return;
      }

      const targetWorkspaceId = workspaceId?.trim();
      popover.clearActiveToken();
      if (!targetWorkspaceId) return;

      const seq = ++virtualResolveSeqRef.current;
      void resolveVirtualMentionContext({
        entry: candidate.entry,
        workspaceId: targetWorkspaceId,
        worktreePath,
      }).then((result) => {
        if (virtualResolveSeqRef.current !== seq) return;
        if (result.status === "empty") {
          appToast.info(t(result.noticeKey));
          return;
        }
        editor.update(() =>
          insertWorkspaceRefChipInSelection(
            snapshot,
            result.reference,
            result.markdownBlock,
          ),
        );
      });
    },
    [editor, popover, t, workspaceId, worktreePath],
  );
  commitCandidateRef.current = commitCandidate;

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () => buildMentionPopoverItems(candidates, t),
    [candidates, t],
  );

  return (
    <ComposerTokenPopover
      open={popover.isOpen}
      trigger="@"
      title={t("composer.mentionPopoverTitle")}
      showHeader={false}
      items={popoverItems}
      selectedIndex={popover.selectedIndex}
      loading={loading}
      errorText={errorText}
      emptyText={
        activeQuery
          ? t("composer.mentionNoMatches", { query: activeQuery })
          : t("composer.mentionEmptyWorkspace")
      }
      hasQuery={activeQuery.length > 0}
      searchHint={t("composer.mentionSearchHint")}
      onSelect={commitCandidate}
      onHover={popover.setSelectedIndex}
    />
  );
}
