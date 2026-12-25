/**
 * Lexical plugin implementing `@` workspace file/directory mention completion.
 * Reuses `useLexicalTokenPopover` for IME freezing, Escape memory, and keyboard navigation,
 * queries Rust's `realpath`-bounded workspace index, and inserts atomic `WorkspaceReferenceNode` chips.
 */

import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { WorkspaceFileEntry } from "@pamu/contracts";
import { debounce } from "es-toolkit";
import {
  $createTextNode,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  type EditorState,
} from "lexical";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { searchWorkspaceFiles } from "@/agent/client";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { extractErrorMessage } from "@/i18n";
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
import { $createWorkspaceReferenceNode } from "./WorkspaceReferenceNode";

export interface WorkspaceMentionPluginProps {
  workspaceId?: string | null;
  worktreePath?: string | null;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const SEARCH_DEBOUNCE_MS = 60;

// Reads the current collapsed TextNode selection from Lexical, or null when selection is non-text or expanded.
function readCurrentTextSelection(): {
  node: ReturnType<typeof $createTextNode>;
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
    node,
    snapshot: {
      cursorOffset: anchor.offset,
      nodeKey: node.getKey(),
      text,
      textBeforeCursor: text.slice(0, anchor.offset),
    },
  };
}

// Lexical plugin managing `@` workspace file search, virtualized popover rendering, and atomic chip insertion.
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
  const commitEntryRef = useRef<(index: number) => void>(() => {});
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  // Extracts the active `@` token from the current collapsed text selection.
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
        const current = readCurrentTextSelection();
        if (!current) {
          nextToken = null;
          return;
        }
        nextToken = reconcileActiveTokenSnapshot(
          previousToken,
          current.snapshot,
          selectionOnly,
          ["@"],
        );
      });
      return { nextToken };
    },
    [],
  );

  const popover = useLexicalTokenPopover({
    trigger: "@",
    enabled: !disabled && Boolean(workspaceId?.trim()),
    getItemCount: () => entriesRef.current.length,
    readNextToken,
    onCommitIndex: (index) => commitEntryRef.current(index),
    onOpenChange,
  });

  // Queries Rust workspace file index whenever the active `@` query or execution root changes.
  const activeQuery = popover.activeToken?.query ?? "";
  const setSelectedIndex = popover.setSelectedIndex;

  // Executes one execution-root mention search and reconciles response state against the latest request sequence.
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

  // Cancels any pending debounced mention search on unmount or runner recreation.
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

  // Replaces the active `@query` span with an atomic WorkspaceReferenceNode followed by a trailing space.
  const commitEntry = useCallback(
    (index: number) => {
      const entry = entries[index];
      const snapshot = popover.activeTokenRef.current;
      if (!entry || !snapshot) return;

      editor.update(() => {
        const current = readCurrentTextSelection();
        if (!current) return;
        const range = getTokenReplacementRange(snapshot, current.snapshot);
        if (!range) return;

        const { node, snapshot: sel } = current;
        const before = sel.text.slice(0, range.start);
        const after = sel.text.slice(range.end);
        const refNode = $createWorkspaceReferenceNode({
          relativePath: entry.relativePath,
          label: entry.label,
          kind: entry.kind,
        });
        const trailingText = after.startsWith(" ") ? after : ` ${after}`;
        const trailingNode = $createTextNode(trailingText);

        if (before.length > 0) {
          node.setTextContent(before);
          node.insertAfter(refNode);
          refNode.insertAfter(trailingNode);
        } else {
          node.replace(refNode);
          refNode.insertAfter(trailingNode);
        }
        trailingNode.select(1, 1);
      });

      popover.clearActiveToken();
    },
    [editor, entries, popover],
  );
  commitEntryRef.current = commitEntry;

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () =>
      entries.map((entry) => ({
        id: `${entry.kind}:${entry.relativePath}`,
        label: entry.label,
        secondary:
          entry.relativePath !== entry.label ? entry.relativePath : undefined,
        kind: entry.kind,
        icon: (
          <WorkspaceFileIcon
            name={entry.label}
            kind={entry.kind}
            className="size-4 shrink-0"
          />
        ),
      })),
    [entries],
  );

  return (
    <ComposerTokenPopover
      open={popover.isOpen}
      trigger="@"
      title={t("composer.mentionPopoverTitle")}
      items={popoverItems}
      selectedIndex={popover.selectedIndex}
      loading={loading}
      errorText={errorText}
      emptyText={
        activeQuery
          ? t("composer.mentionNoMatches", { query: activeQuery })
          : t("composer.mentionEmptyWorkspace")
      }
      footerHint={t("composer.mentionKeyboardHint")}
      onSelect={commitEntry}
      onHover={popover.setSelectedIndex}
    />
  );
}
