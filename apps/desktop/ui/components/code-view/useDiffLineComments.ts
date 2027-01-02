/**
 * Reusable controller hook shared by `WorkspaceFilePreviewPane`, `GitDiffViewerPane`, and
 * `CheckpointDiffPane` for unified inline file/diff comments, content-aware line relocation,
 * annotation assembly, one-click line quoting, direct draft/send actions, and `Mod+Enter` submit.
 */
import type {
  DiffLineAnnotation,
  FileDiffMetadata,
  LineAnnotation,
  SelectedLineRange,
} from "@pierre/diffs";
import type { TFunction } from "i18next";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  buildLineRangeSelectionQuote,
  createDiffCommentId,
  type DiffLineCatalog,
  type DiffLineComment,
  type DiffLineRange,
  extractDiffCodeExcerpt,
  extractDiffLineCatalog,
  extractFileCodeExcerpt,
  extractFileLineCatalog,
  MAX_DIFF_COMMENT_BODY_CHARS,
  MAX_DIFF_COMMENTS_PER_ROOT,
  normalizeDiffLineRange,
  normalizeFileLineRange,
} from "@/lib/diff-comments";
import { normalizeRelativePath } from "@/lib/executionRoot";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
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
  fileDiffs?: readonly FileDiffMetadata[] | null;
  fileContent?: string | null;
  enabled: boolean;
  paneRef: RefObject<HTMLElement | null>;
  submitting?: boolean;
  onSubmitReview?: () => void;
  onQuoteSelection?: (quote: SelectionQuoteItem) => boolean;
  onAddCommentToDraft?: (
    comment: DiffLineComment,
  ) => boolean | Promise<boolean>;
  onSendCommentNow?: (comment: DiffLineComment) => boolean | Promise<boolean>;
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

// Surfaces a localized toast for bounded comment mutation failures.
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

// Builds `@pierre/diffs` diff line annotations for saved diff comments and the active editor.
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
    if (comment.side === "file") continue;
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

  if (
    composer &&
    composer.editingCommentId === null &&
    composer.range.side !== "file"
  ) {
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

// Builds `@pierre/diffs` plain-file line annotations for saved file comments and the active editor.
function buildFileCommentAnnotations(params: {
  enabled: boolean;
  filePath: string | null;
  fileComments: readonly DiffLineComment[];
  catalog: DiffLineCatalog | null;
  composer: ActiveDiffCommentComposer | null;
}): LineAnnotation<CodeViewDiffAnnotation>[] {
  const { enabled, filePath, fileComments, catalog, composer } = params;
  if (!enabled || !filePath) return [];
  const items: LineAnnotation<CodeViewDiffAnnotation>[] = [];
  const maxLine = Math.max(1, catalog?.file?.size ?? 1);

  for (const comment of fileComments) {
    if (comment.side !== "file") continue;
    const anchorLine = Math.min(Math.max(1, comment.endLine), maxLine);

    if (composer?.editingCommentId === comment.id) {
      items.push({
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
      lineNumber: anchorLine,
      metadata: { kind: "comment", comment },
    });
  }

  if (
    composer &&
    composer.editingCommentId === null &&
    composer.range.side === "file"
  ) {
    items.push({
      lineNumber: Math.min(Math.max(1, composer.range.endLine), maxLine),
      metadata: {
        kind: "editor",
        id: `new:file:${composer.range.startLine}:${composer.range.endLine}`,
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

// Builds a validated transient `DiffLineComment` for direct inline Add-to-draft / Send-now actions.
function buildTransientInlineComment(params: {
  composer: ActiveDiffCommentComposer;
  body: string;
  codeExcerpt: string;
  t: TFunction;
}): DiffLineComment | null {
  const trimmed = params.body.trim();
  if (trimmed.length === 0) {
    notifyCommentMutationFailure("empty", params.t);
    return null;
  }
  if (trimmed.length > MAX_DIFF_COMMENT_BODY_CHARS) {
    notifyCommentMutationFailure("single_limit", params.t);
    return null;
  }
  const now = Date.now();
  return {
    id: createDiffCommentId(),
    rootKey: params.composer.rootKey,
    filePath: normalizeRelativePath(params.composer.filePath),
    side: params.composer.range.side,
    startLine: params.composer.range.startLine,
    endLine: params.composer.range.endLine,
    codeExcerpt: params.codeExcerpt,
    body: trimmed,
    outdated: false,
    createdAt: now,
    updatedAt: now,
  };
}

// Binds inline Quote, direct Add-to-draft, and direct Send-now actions for the active composer.
function useInlineCommentDirectActions(params: {
  composer: ActiveDiffCommentComposer | null;
  extractExcerpt: (range: DiffLineRange) => string;
  closeComposer: () => void;
  onQuoteSelection?: (quote: SelectionQuoteItem) => boolean;
  onAddCommentToDraft?: (
    comment: DiffLineComment,
  ) => boolean | Promise<boolean>;
  onSendCommentNow?: (comment: DiffLineComment) => boolean | Promise<boolean>;
}) {
  const {
    composer,
    extractExcerpt,
    closeComposer,
    onQuoteSelection,
    onAddCommentToDraft,
    onSendCommentNow,
  } = params;
  const { t } = useTranslation();

  const handleQuoteSelection = useCallback((): boolean => {
    if (!composer || !onQuoteSelection) return false;
    const quote = buildLineRangeSelectionQuote({
      filePath: composer.filePath,
      side: composer.range.side,
      startLine: composer.range.startLine,
      endLine: composer.range.endLine,
      codeExcerpt: extractExcerpt(composer.range),
    });
    const ok = onQuoteSelection(quote);
    if (ok) closeComposer();
    return ok;
  }, [closeComposer, composer, extractExcerpt, onQuoteSelection]);

  const runDirectCommentAction = useCallback(
    async (
      body: string,
      action:
        | ((comment: DiffLineComment) => boolean | Promise<boolean>)
        | undefined,
    ): Promise<boolean> => {
      if (!composer || !action) return false;
      const transient = buildTransientInlineComment({
        composer,
        body,
        codeExcerpt: extractExcerpt(composer.range),
        t,
      });
      if (!transient) return false;
      const ok = await action(transient);
      if (ok) closeComposer();
      return ok;
    },
    [closeComposer, composer, extractExcerpt, t],
  );

  const handleAddCommentToDraft = useCallback(
    (body: string) => runDirectCommentAction(body, onAddCommentToDraft),
    [onAddCommentToDraft, runDirectCommentAction],
  );

  const handleSendCommentNow = useCallback(
    (body: string) => runDirectCommentAction(body, onSendCommentNow),
    [onSendCommentNow, runDirectCommentAction],
  );

  return {
    handleQuoteSelection: onQuoteSelection ? handleQuoteSelection : undefined,
    handleAddCommentToDraft: onAddCommentToDraft
      ? handleAddCommentToDraft
      : undefined,
    handleSendCommentNow: onSendCommentNow ? handleSendCommentNow : undefined,
  };
}

// Slices the bounded code excerpt for `range` from either plain file text or parsed diffs.
function extractInlineRangeExcerpt(params: {
  isFileMode: boolean;
  fileContent?: string | null;
  fileDiffs?: readonly FileDiffMetadata[] | null;
  range: DiffLineRange;
}): string {
  if (params.isFileMode) {
    return params.fileContent !== null && params.fileContent !== undefined
      ? extractFileCodeExcerpt(
          params.fileContent,
          params.range.startLine,
          params.range.endLine,
        )
      : "";
  }
  return params.fileDiffs
    ? extractDiffCodeExcerpt(
        params.fileDiffs,
        params.range.side,
        params.range.startLine,
        params.range.endLine,
      )
    : "";
}

// Checks whether an existing create-mode composer already targets the same file, side, and lines.
function isSameNewComposer(
  prev: ActiveDiffCommentComposer | null,
  rootKey: string,
  filePath: string,
  range: DiffLineRange,
): boolean {
  return Boolean(
    prev &&
      prev.editingCommentId === null &&
      prev.rootKey === rootKey &&
      prev.filePath === filePath &&
      prev.range.side === range.side &&
      prev.range.startLine === range.startLine &&
      prev.range.endLine === range.endLine,
  );
}

// Owns inline comment composer state and store mutations for one active file or diff.
function useDiffCommentMutations(params: {
  rootKey: string | null;
  filePath: string | null;
  fileDiffs?: readonly FileDiffMetadata[] | null;
  fileContent?: string | null;
  isFileMode: boolean;
  enabled: boolean;
}) {
  const { rootKey, filePath, fileDiffs, fileContent, isFileMode, enabled } =
    params;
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

  const extractExcerpt = useCallback(
    (range: DiffLineRange) =>
      extractInlineRangeExcerpt({ isFileMode, fileContent, fileDiffs, range }),
    [fileContent, fileDiffs, isFileMode],
  );

  const handleLineCommentTrigger = useCallback(
    (range: SelectedLineRange) => {
      if (!enabled || !rootKey || !filePath) return;
      const normalized = isFileMode
        ? normalizeFileLineRange(range)
        : normalizeDiffLineRange(range);
      setComposer((prev) =>
        isSameNewComposer(prev, rootKey, filePath, normalized)
          ? prev
          : {
              rootKey,
              filePath,
              range: normalized,
              initialBody: "",
              editingCommentId: null,
            },
      );
    },
    [enabled, filePath, isFileMode, rootKey],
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
            codeExcerpt: extractExcerpt(composer.range),
            body,
          });
      if (!result.ok) {
        notifyCommentMutationFailure(result.reason, t);
        return false;
      }
      setComposer(null);
      return true;
    },
    [composer, extractExcerpt, rootKey, t],
  );

  const handleCancelComposer = useCallback(() => setComposer(null), []);
  const handleClearAll = useCallback(() => {
    if (!rootKey) return;
    useDiffCommentStore.getState().clearRootComments(rootKey);
    setComposer(null);
  }, [rootKey]);

  return {
    composer,
    extractExcerpt,
    handleLineCommentTrigger,
    handleEditComment,
    handleDeleteComment,
    handleSaveComment,
    handleCancelComposer,
    handleClearAll,
  };
}

// Converts an active inline comment composer range into a `@pierre/diffs` selection range.
function toSelectedLineRange(
  composer: ActiveDiffCommentComposer | null,
): SelectedLineRange | null {
  if (!composer) return null;
  const { range } = composer;
  if (range.side === "file") {
    return { start: range.startLine, end: range.endLine };
  }
  return {
    start: range.startLine,
    end: range.endLine,
    side: range.side,
    endSide: range.side,
  };
}

// Coordinates inline file/diff comments, content-aware relocation, annotations, and `Mod+Enter` submit.
export function useDiffLineComments({
  rootKey,
  filePath,
  fileDiffs = null,
  fileContent,
  enabled,
  paneRef,
  submitting = false,
  onSubmitReview,
  onQuoteSelection,
  onAddCommentToDraft,
  onSendCommentNow,
}: UseDiffLineCommentsParams) {
  const isFileMode = fileContent !== undefined;
  const getRootComments = useCallback(
    () => selectRootDiffComments(useDiffCommentStore.getState(), rootKey),
    [rootKey],
  );
  const rootComments = useSyncExternalStore(
    useDiffCommentStore.subscribe,
    getRootComments,
    getRootComments,
  );
  const mutations = useDiffCommentMutations({
    rootKey,
    filePath,
    fileDiffs,
    fileContent,
    isFileMode,
    enabled,
  });
  const directActions = useInlineCommentDirectActions({
    composer: mutations.composer,
    extractExcerpt: mutations.extractExcerpt,
    closeComposer: mutations.handleCancelComposer,
    onQuoteSelection,
    onAddCommentToDraft,
    onSendCommentNow,
  });

  const catalog = useMemo(() => {
    if (isFileMode) {
      return fileContent !== null ? extractFileLineCatalog(fileContent) : null;
    }
    return fileDiffs && fileDiffs.length > 0
      ? extractDiffLineCatalog(fileDiffs)
      : null;
  }, [fileContent, fileDiffs, isFileMode]);

  useEffect(() => {
    if (!rootKey || !filePath || !catalog) return;
    useDiffCommentStore
      .getState()
      .reconcileFileComments(rootKey, filePath, catalog);
  }, [catalog, filePath, rootKey]);

  const fileComments = useMemo(
    () =>
      filterDiffCommentsForFile(rootComments, filePath).filter((comment) =>
        isFileMode ? comment.side === "file" : comment.side !== "file",
      ),
    [filePath, isFileMode, rootComments],
  );
  const diffAnnotations = useMemo(
    () =>
      isFileMode
        ? []
        : buildDiffCommentAnnotations({
            enabled,
            filePath,
            fileComments,
            catalog,
            composer: mutations.composer,
          }),
    [catalog, enabled, fileComments, filePath, isFileMode, mutations.composer],
  );
  const fileAnnotations = useMemo(
    () =>
      isFileMode
        ? buildFileCommentAnnotations({
            enabled,
            filePath,
            fileComments,
            catalog,
            composer: mutations.composer,
          })
        : [],
    [catalog, enabled, fileComments, filePath, isFileMode, mutations.composer],
  );
  const selectedLineRange = useMemo(
    () => toSelectedLineRange(mutations.composer),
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
    fileCount: new Set(rootComments.map((item) => item.filePath)).size,
    outdatedCount: rootComments.filter((item) => item.outdated).length,
    diffAnnotations,
    fileAnnotations,
    selectedLineRange,
    isEditorOpen: mutations.composer !== null,
    handleLineCommentTrigger: mutations.handleLineCommentTrigger,
    handleEditComment: mutations.handleEditComment,
    handleDeleteComment: mutations.handleDeleteComment,
    handleSaveComment: mutations.handleSaveComment,
    handleQuoteSelection: directActions.handleQuoteSelection,
    handleAddCommentToDraft: directActions.handleAddCommentToDraft,
    handleSendCommentNow: directActions.handleSendCommentNow,
    handleCancelComposer: mutations.handleCancelComposer,
    handleClearAll: mutations.handleClearAll,
  };
}
