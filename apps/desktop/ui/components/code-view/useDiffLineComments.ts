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
import type { CodeViewHandle } from "@pierre/diffs/react";
import type { TFunction } from "i18next";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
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
import {
  buildDiffCodeViewItemId,
  type CodeViewDiffAnnotation,
} from "./codeViewModel";

interface ActiveDiffCommentComposer {
  rootKey: string;
  filePath: string;
  range: DiffLineRange;
  initialBody: string;
  editingCommentId: string | null;
  focusNonce: number;
}

export interface UseDiffLineCommentsParams {
  rootKey: string | null;
  filePath: string | null;
  fileDiffs: readonly FileDiffMetadata[] | null;
  enabled: boolean;
  paneRef: RefObject<HTMLElement | null>;
  codeViewerRef?: RefObject<CodeViewHandle<
    CodeViewDiffAnnotation | undefined,
    undefined
  > | null>;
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

// Returns the currently focused control when it supports programmatic `.focus()`, excluding `document.body`.
function resolveFocusableActiveElement(): HTMLElement | null {
  const active = resolveDeepActiveElement();
  if (
    !active ||
    (typeof document !== "undefined" && active === document.body)
  ) {
    return null;
  }
  if (typeof (active as HTMLElement).focus !== "function") return null;
  return active as HTMLElement;
}

// Restores keyboard focus to the recorded invoking control (when still connected) or falls back to `paneRef`.
export function restoreDiffCommentFocus(
  invokerRef: RefObject<HTMLElement | null>,
  paneRef: RefObject<HTMLElement | null>,
  options?: { skipActiveElement?: boolean },
): void {
  const candidate = invokerRef.current;
  invokerRef.current = null;
  const active = options?.skipActiveElement ? resolveDeepActiveElement() : null;
  if (
    candidate?.isConnected &&
    (!options?.skipActiveElement || candidate !== active)
  ) {
    candidate.focus();
    return;
  }
  paneRef.current?.focus();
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
          focusNonce: composer.focusNonce,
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
        focusNonce: composer.focusNonce,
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
    { scope: "thread", enabled: Boolean(onSubmitReview) && hasComments },
  );
}

// Registers the pane-scoped `Mod+Shift+C` shortcut to open `DiffLinePickerDialog` with IME and focus guards.
function useAddDiffCommentShortcut(params: {
  paneRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  isEditorOpen: boolean;
  isPickerOpen: boolean;
  onOpenPicker: (invoker?: HTMLElement | null) => void;
}) {
  const { paneRef, enabled, isEditorOpen, isPickerOpen, onOpenPicker } = params;
  useShortcut(
    "add-diff-comment",
    (event) => {
      if (!enabled || isEditorOpen || isPickerOpen || isImeComposing(event)) {
        return false;
      }
      if (!isFocusInsidePane(paneRef.current)) return false;
      if (isEditableFocusTarget(resolveDeepActiveElement())) return false;
      onOpenPicker(resolveFocusableActiveElement());
      return true;
    },
    { scope: "thread", enabled: enabled && !isEditorOpen && !isPickerOpen },
  );
}

// Computes the next inline comment composer state when triggered for a line range.
function buildTriggeredComposer(
  prev: ActiveDiffCommentComposer | null,
  params: { rootKey: string; filePath: string; range: DiffLineRange },
): ActiveDiffCommentComposer {
  const { rootKey, filePath, range } = params;
  const sameRange =
    prev !== null &&
    prev.editingCommentId === null &&
    prev.rootKey === rootKey &&
    prev.filePath === filePath &&
    prev.range.side === range.side &&
    prev.range.startLine === range.startLine &&
    prev.range.endLine === range.endLine;
  return {
    rootKey,
    filePath,
    range,
    initialBody: sameRange ? prev.initialBody : "",
    editingCommentId: null,
    focusNonce: (prev?.focusNonce ?? 0) + 1,
  };
}

// Owns inline diff comment composer state, focus restoration, and store mutation callbacks for one active file.
function useDiffCommentMutations(params: {
  rootKey: string | null;
  filePath: string | null;
  fileDiffs: readonly FileDiffMetadata[] | null;
  enabled: boolean;
  paneRef: RefObject<HTMLElement | null>;
  invokerRef: RefObject<HTMLElement | null>;
}) {
  const { rootKey, filePath, fileDiffs, enabled, paneRef, invokerRef } = params;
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
      if (!invokerRef.current) {
        invokerRef.current = resolveFocusableActiveElement();
      }
      const normalized = normalizeDiffLineRange(range);
      setComposer((prev) =>
        buildTriggeredComposer(prev, { rootKey, filePath, range: normalized }),
      );
    },
    [enabled, filePath, invokerRef, rootKey],
  );

  const handleEditComment = useCallback(
    (comment: DiffLineComment) => {
      if (!rootKey) return;
      invokerRef.current = resolveFocusableActiveElement();
      setComposer((prev) => ({
        rootKey,
        filePath: comment.filePath,
        range: {
          side: comment.side,
          startLine: comment.startLine,
          endLine: comment.endLine,
        },
        initialBody: comment.body,
        editingCommentId: comment.id,
        focusNonce: (prev?.focusNonce ?? 0) + 1,
      }));
    },
    [invokerRef, rootKey],
  );

  const handleDeleteComment = useCallback(
    (commentId: string) => {
      if (!rootKey) return;
      useDiffCommentStore.getState().deleteComment(rootKey, commentId);
      setComposer((prev) =>
        prev?.editingCommentId === commentId ? null : prev,
      );
      restoreDiffCommentFocus(invokerRef, paneRef, { skipActiveElement: true });
    },
    [invokerRef, paneRef, rootKey],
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
      restoreDiffCommentFocus(invokerRef, paneRef);
      return true;
    },
    [composer, fileDiffs, invokerRef, paneRef, rootKey, t],
  );

  const handleCancelComposer = useCallback(() => {
    setComposer(null);
    restoreDiffCommentFocus(invokerRef, paneRef);
  }, [invokerRef, paneRef]);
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

// Manages modal line picker state, `add-diff-comment` shortcut, and `CodeViewHandle.scrollTo` on confirm.
function useDiffLinePickerController(params: {
  rootKey: string | null;
  filePath: string | null;
  fileDiffs: readonly FileDiffMetadata[] | null;
  enabled: boolean;
  isEditorOpen: boolean;
  paneRef: RefObject<HTMLElement | null>;
  invokerRef: RefObject<HTMLElement | null>;
  codeViewerRef?: RefObject<CodeViewHandle<
    CodeViewDiffAnnotation | undefined,
    undefined
  > | null>;
  onTriggerRange: (range: SelectedLineRange) => void;
}) {
  const {
    rootKey,
    filePath,
    fileDiffs,
    enabled,
    isEditorOpen,
    paneRef,
    invokerRef,
    codeViewerRef,
    onTriggerRange,
  } = params;
  const [isLinePickerOpen, setLinePickerOpen] = useState(false);

  useEffect(() => {
    if (!enabled || !filePath || !rootKey) {
      setLinePickerOpen(false);
    }
  }, [enabled, filePath, rootKey]);

  const openLinePicker = useCallback(
    (invoker?: HTMLElement | null) => {
      if (!enabled || !rootKey || !filePath) return;
      invokerRef.current = invoker ?? resolveFocusableActiveElement();
      setLinePickerOpen(true);
    },
    [enabled, filePath, invokerRef, rootKey],
  );

  const handleLinePickerConfirm = useCallback(
    (range: DiffLineRange) => {
      setLinePickerOpen(false);
      onTriggerRange({
        start: range.startLine,
        end: range.endLine,
        side: range.side,
        endSide: range.side,
      });
      const firstDiff = fileDiffs?.[0];
      if (firstDiff && codeViewerRef?.current) {
        codeViewerRef.current.scrollTo({
          type: "line",
          id: buildDiffCodeViewItemId(firstDiff, 0),
          lineNumber: range.endLine,
          side: range.side,
          align: "center",
          behavior: "instant",
        });
      }
    },
    [codeViewerRef, fileDiffs, onTriggerRange],
  );

  useAddDiffCommentShortcut({
    paneRef,
    enabled,
    isEditorOpen,
    isPickerOpen: isLinePickerOpen,
    onOpenPicker: openLinePicker,
  });

  return {
    isLinePickerOpen,
    setLinePickerOpen,
    openLinePicker,
    handleLinePickerConfirm,
  };
}

// Coordinates inline diff comment state, anchor reconciliation, annotations, line picker, and shortcuts.
export function useDiffLineComments({
  rootKey,
  filePath,
  fileDiffs,
  enabled,
  paneRef,
  codeViewerRef,
  submitting = false,
  onSubmitReview,
}: UseDiffLineCommentsParams) {
  const invokerRef = useRef<HTMLElement | null>(null);
  const rootComments = useDiffCommentStore((state) =>
    selectRootDiffComments(state, rootKey),
  );
  const mutations = useDiffCommentMutations({
    rootKey,
    filePath,
    fileDiffs,
    enabled,
    paneRef,
    invokerRef,
  });
  const picker = useDiffLinePickerController({
    rootKey,
    filePath,
    fileDiffs,
    enabled,
    isEditorOpen: mutations.composer !== null,
    paneRef,
    invokerRef,
    codeViewerRef,
    onTriggerRange: mutations.handleLineCommentTrigger,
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
    isLinePickerOpen: picker.isLinePickerOpen,
    setLinePickerOpen: picker.setLinePickerOpen,
    openLinePicker: picker.openLinePicker,
    handleLinePickerConfirm: picker.handleLinePickerConfirm,
    handleLineCommentTrigger: mutations.handleLineCommentTrigger,
    handleEditComment: mutations.handleEditComment,
    handleDeleteComment: mutations.handleDeleteComment,
    handleSaveComment: mutations.handleSaveComment,
    handleCancelComposer: mutations.handleCancelComposer,
    handleClearAll: mutations.handleClearAll,
  };
}
