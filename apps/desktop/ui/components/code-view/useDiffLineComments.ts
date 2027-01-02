/**
 * Reusable controller hook shared by `GitDiffViewerPane` and `CheckpointDiffPane` for inline
 * diff line comments, refresh anchor reconciliation, annotation list assembly, and pane-scoped
 * `Mod+Enter` batch review submission.
 */
import type {
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { TFunction } from "i18next";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  type DiffLineCatalog,
  type DiffLineComment,
  type DiffLineRange,
  extractDiffCodeExcerpt,
  extractDiffLineCatalog,
  MAX_DIFF_COMMENT_BODY_CHARS,
  MAX_DIFF_COMMENTS_PER_ROOT,
  normalizeDiffLineRange,
} from "@/lib/diff-comments";
import { isImeComposing, useShortcut } from "@/lib/shortcuts";
import {
  appToast,
  type DiffCommentMutationFailureReason,
  filterDiffCommentsForFile,
  selectRootDiffComments,
  useDiffCommentStore,
} from "@/state";
import type { CodeViewDiffAnnotation } from "./codeViewModel";

interface ActiveDiffCommentComposer {
  rootKey: string;
  filePath: string;
  range: DiffLineRange;
  initialBody: string;
  editingCommentId: string | null;
}

export interface UseDiffLineCommentsParams {
  rootKey: string | null;
  filePath: string | null;
  fileDiffs: readonly FileDiffMetadata[] | null;
  enabled: boolean;
  paneRef: RefObject<HTMLElement | null>;
  submitting?: boolean;
  onSubmitReview?: () => void;
}

// Walks through any nested Shadow DOM activeElement to inspect the real focused control.
function resolveDeepActiveElement(): Element | null {
  if (typeof document === "undefined") return null;
  let current: Element | null = document.activeElement;
  while (current?.shadowRoot?.activeElement) {
    current = current.shadowRoot.activeElement;
  }
  return current;
}

// Checks whether the currently focused element is an editable text field or textarea.
function isEditableFocusTarget(element: Element | null): boolean {
  if (!element) return false;
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea" || tag === "input") return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  return element.getAttribute("contenteditable") === "true";
}

// Checks whether `pane` contains `document.activeElement` (including inside Shadow DOM descendants).
function isFocusInsidePane(pane: HTMLElement | null): boolean {
  if (!pane || typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!active) return false;
  if (pane.contains(active)) return true;
  let node: Node | null = active;
  while (node) {
    if (node === pane) return true;
    const root = node.getRootNode();
    if (root instanceof ShadowRoot) {
      node = root.host;
    } else {
      break;
    }
  }
  return false;
}

// Surfaces a localized toast for bounded diff comment mutation failures.
function notifyCommentMutationFailure(
  reason: DiffCommentMutationFailureReason,
  t: TFunction,
): void {
  if (reason === "empty") {
    appToast.error(t("diffComments.errorEmptyComment"));
    return;
  }
  if (reason === "single_limit") {
    appToast.error(
      t("diffComments.errorCommentTooLong", {
        max: MAX_DIFF_COMMENT_BODY_CHARS,
      }),
    );
    return;
  }
  if (reason === "count_limit") {
    appToast.error(
      t("diffComments.errorCountLimit", { max: MAX_DIFF_COMMENTS_PER_ROOT }),
    );
    return;
  }
  if (reason === "total_limit") {
    appToast.error(t("diffComments.errorTotalLimit"));
  }
}

// Builds `@pierre/diffs` line annotations for saved comments and the active inline editor.
function buildDiffCommentAnnotations(params: {
  enabled: boolean;
  filePath: string | null;
  fileComments: readonly DiffLineComment[];
  catalog: DiffLineCatalog | null;
  composer: ActiveDiffCommentComposer | null;
}): DiffLineAnnotation<CodeViewDiffAnnotation>[] {
  const { enabled, filePath, fileComments, catalog, composer } = params;
  if (!enabled || !filePath) return [];
  const items: DiffLineAnnotation<CodeViewDiffAnnotation>[] = [];

  for (const comment of fileComments) {
    const validSet =
      comment.side === "deletions" ? catalog?.deletions : catalog?.additions;
    const anchorLine =
      validSet && !validSet.has(comment.endLine) ? 0 : comment.endLine;

    if (composer?.editingCommentId === comment.id) {
      items.push({
        side: comment.side,
        lineNumber: anchorLine,
        metadata: {
          kind: "editor",
          id: `edit:${comment.id}`,
          filePath: comment.filePath,
          range: composer.range,
          initialBody: composer.initialBody,
          editingCommentId: comment.id,
        },
      });
      continue;
    }

    items.push({
      side: comment.side,
      lineNumber: anchorLine,
      metadata: { kind: "comment", comment },
    });
  }

  if (composer && composer.editingCommentId === null) {
    items.push({
      side: composer.range.side,
      lineNumber: composer.range.endLine,
      metadata: {
        kind: "editor",
        id: `new:${composer.range.side}:${composer.range.startLine}:${composer.range.endLine}`,
        filePath: composer.filePath,
        range: composer.range,
        initialBody: composer.initialBody,
        editingCommentId: null,
      },
    });
  }

  return items;
}

// Registers the pane-scoped `Mod+Enter` shortcut for batch review submission with IME and focus guards.
function useDiffReviewSubmitShortcut(params: {
  paneRef: RefObject<HTMLElement | null>;
  hasComments: boolean;
  isEditorOpen: boolean;
  submitting: boolean;
  onSubmitReview?: () => void;
}) {
  const { paneRef, hasComments, isEditorOpen, submitting, onSubmitReview } =
    params;
  useShortcut(
    "submit-diff-review",
    (event) => {
      if (
        !onSubmitReview ||
        submitting ||
        !hasComments ||
        isEditorOpen ||
        isImeComposing(event)
      ) {
        return false;
      }
      if (!isFocusInsidePane(paneRef.current)) return false;
      if (isEditableFocusTarget(resolveDeepActiveElement())) return false;
      onSubmitReview();
      return true;
    },
    {
      scope: "thread",
      enabled: Boolean(onSubmitReview) && hasComments,
      containerRef: paneRef,
    },
  );
}

// Owns inline diff comment composer state and store mutation callbacks for one active file.
function useDiffCommentMutations(params: {
  rootKey: string | null;
  filePath: string | null;
  fileDiffs: readonly FileDiffMetadata[] | null;
  enabled: boolean;
}) {
  const { rootKey, filePath, fileDiffs, enabled } = params;
  const { t } = useTranslation();
  const [composer, setComposer] = useState<ActiveDiffCommentComposer | null>(
    null,
  );

  useEffect(() => {
    setComposer((prev) =>
      prev && prev.filePath === filePath && prev.rootKey === rootKey
        ? prev
        : null,
    );
  }, [filePath, rootKey]);

  const handleLineCommentTrigger = useCallback(
    (range: SelectedLineRange) => {
      if (!enabled || !rootKey || !filePath) return;
      const normalized = normalizeDiffLineRange(range);
      setComposer((prev) => {
        if (
          prev &&
          prev.editingCommentId === null &&
          prev.rootKey === rootKey &&
          prev.filePath === filePath &&
          prev.range.side === normalized.side &&
          prev.range.startLine === normalized.startLine &&
          prev.range.endLine === normalized.endLine
        ) {
          return prev;
        }
        return {
          rootKey,
          filePath,
          range: normalized,
          initialBody: "",
          editingCommentId: null,
        };
      });
    },
    [enabled, filePath, rootKey],
  );

  const handleEditComment = useCallback(
    (comment: DiffLineComment) => {
      if (!rootKey) return;
      setComposer({
        rootKey,
        filePath: comment.filePath,
        range: {
          side: comment.side,
          startLine: comment.startLine,
          endLine: comment.endLine,
        },
        initialBody: comment.body,
        editingCommentId: comment.id,
      });
    },
    [rootKey],
  );

  const handleDeleteComment = useCallback(
    (commentId: string) => {
      if (!rootKey) return;
      useDiffCommentStore.getState().deleteComment(rootKey, commentId);
      setComposer((prev) =>
        prev?.editingCommentId === commentId ? null : prev,
      );
    },
    [rootKey],
  );

  const handleSaveComment = useCallback(
    (body: string): boolean => {
      if (!rootKey || !composer) return false;
      const store = useDiffCommentStore.getState();
      const result = composer.editingCommentId
        ? store.updateComment(rootKey, composer.editingCommentId, body)
        : store.addComment(rootKey, {
            filePath: composer.filePath,
            side: composer.range.side,
            startLine: composer.range.startLine,
            endLine: composer.range.endLine,
            codeExcerpt: fileDiffs
              ? extractDiffCodeExcerpt(
                  fileDiffs,
                  composer.range.side,
                  composer.range.startLine,
                  composer.range.endLine,
                )
              : "",
            body,
          });
      if (!result.ok) {
        notifyCommentMutationFailure(result.reason, t);
        return false;
      }
      setComposer(null);
      return true;
    },
    [composer, fileDiffs, rootKey, t],
  );

  const handleCancelComposer = useCallback(() => setComposer(null), []);
  const handleClearAll = useCallback(() => {
    if (!rootKey) return;
    useDiffCommentStore.getState().clearRootComments(rootKey);
    setComposer(null);
  }, [rootKey]);

  return {
    composer,
    handleLineCommentTrigger,
    handleEditComment,
    handleDeleteComment,
    handleSaveComment,
    handleCancelComposer,
    handleClearAll,
  };
}

// Coordinates inline diff comment state, anchor reconciliation, annotations, and `Mod+Enter` submission.
export function useDiffLineComments({
  rootKey,
  filePath,
  fileDiffs,
  enabled,
  paneRef,
  submitting = false,
  onSubmitReview,
}: UseDiffLineCommentsParams) {
  const rootComments = useDiffCommentStore((state) =>
    selectRootDiffComments(state, rootKey),
  );
  const mutations = useDiffCommentMutations({
    rootKey,
    filePath,
    fileDiffs,
    enabled,
  });

  const catalog = useMemo(
    () =>
      fileDiffs && fileDiffs.length > 0
        ? extractDiffLineCatalog(fileDiffs)
        : null,
    [fileDiffs],
  );

  useEffect(() => {
    if (!rootKey || !filePath || !catalog) return;
    useDiffCommentStore
      .getState()
      .reconcileFileComments(rootKey, filePath, catalog);
  }, [catalog, filePath, rootKey]);

  const fileComments = useMemo(
    () => filterDiffCommentsForFile(rootComments, filePath),
    [filePath, rootComments],
  );
  const fileCount = useMemo(
    () => new Set(rootComments.map((item) => item.filePath)).size,
    [rootComments],
  );
  const outdatedCount = useMemo(
    () => rootComments.filter((item) => item.outdated).length,
    [rootComments],
  );

  const diffAnnotations = useMemo(
    () =>
      buildDiffCommentAnnotations({
        enabled,
        filePath,
        fileComments,
        catalog,
        composer: mutations.composer,
      }),
    [catalog, enabled, fileComments, filePath, mutations.composer],
  );

  const selectedLineRange = useMemo<SelectedLineRange | null>(
    () =>
      mutations.composer
        ? {
            start: mutations.composer.range.startLine,
            end: mutations.composer.range.endLine,
            side: mutations.composer.range.side,
            endSide: mutations.composer.range.side,
          }
        : null,
    [mutations.composer],
  );

  useDiffReviewSubmitShortcut({
    paneRef,
    hasComments: rootComments.length > 0,
    isEditorOpen: mutations.composer !== null,
    submitting,
    onSubmitReview,
  });

  return {
    rootComments,
    totalCommentCount: rootComments.length,
    fileCount,
    outdatedCount,
    diffAnnotations,
    selectedLineRange,
    isEditorOpen: mutations.composer !== null,
    handleLineCommentTrigger: mutations.handleLineCommentTrigger,
    handleEditComment: mutations.handleEditComment,
    handleDeleteComment: mutations.handleDeleteComment,
    handleSaveComment: mutations.handleSaveComment,
    handleCancelComposer: mutations.handleCancelComposer,
    handleClearAll: mutations.handleClearAll,
  };
}
