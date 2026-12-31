/**
 * Bounded workspace-scoped Zustand store for pending inline diff review comments.
 * Keyed by execution root (`ExecutionRootContext.rootKey`) with 64-root LRU eviction,
 * per-root count caps (`MAX_DIFF_COMMENTS_PER_ROOT`), and total serialized `pamu-quote` char bounds.
 */
import { MAX_SELECTION_QUOTES_TOTAL_CHARS } from "@pamu/contracts";
import { create } from "zustand";
import {
  createDiffCommentId,
  type DiffLineCatalog,
  type DiffLineComment,
  type DiffLineCommentDraftInput,
  diffCommentToSelectionQuote,
  MAX_DIFF_COMMENT_BODY_CHARS,
  MAX_DIFF_COMMENT_EXCERPT_CHARS,
  MAX_DIFF_COMMENT_ROOTS,
  MAX_DIFF_COMMENTS_PER_ROOT,
  reconcileDiffCommentsWithCatalog,
  totalDiffCommentsQuoteChars,
} from "@/lib/diff-comments";
import { normalizeRelativePath } from "@/lib/executionRoot";
import { upsertLruRecord } from "@/lib/utils";

export type DiffCommentMutationFailureReason =
  "empty" | "single_limit" | "count_limit" | "total_limit" | "not_found";

export type DiffCommentMutationResult =
  | { ok: true; comment: DiffLineComment }
  | { ok: false; reason: DiffCommentMutationFailureReason };

export interface DiffCommentStoreState {
  commentsByRoot: Record<string, DiffLineComment[]>;
  rootOrder: string[];
  addComment: (
    rootKey: string,
    input: DiffLineCommentDraftInput,
  ) => DiffCommentMutationResult;
  updateComment: (
    rootKey: string,
    commentId: string,
    body: string,
  ) => DiffCommentMutationResult;
  deleteComment: (rootKey: string, commentId: string) => void;
  deleteComments: (rootKey: string, commentIds: readonly string[]) => void;
  clearRootComments: (rootKey: string) => void;
  reconcileFileComments: (
    rootKey: string,
    filePath: string,
    catalog: DiffLineCatalog,
  ) => void;
  reset: () => void;
}

const EMPTY_COMMENTS: readonly DiffLineComment[] = [];

const INITIAL_STATE = {
  commentsByRoot: {} as Record<string, DiffLineComment[]>,
  rootOrder: [] as string[],
};

// Removes a root bucket and its LRU entry once no pending diff comments remain.
function removeRootBucketPatch(
  state: DiffCommentStoreState,
  rootKey: string,
): Partial<DiffCommentStoreState> | DiffCommentStoreState {
  if (!(rootKey in state.commentsByRoot)) return state;
  const next = { ...state.commentsByRoot };
  delete next[rootKey];
  return {
    commentsByRoot: next,
    rootOrder: state.rootOrder.filter((key) => key !== rootKey),
  };
}

// Clamps an excerpt string to the bounded diff-comment excerpt ceiling.
function clampDiffExcerpt(raw: string): string {
  if (raw.length <= MAX_DIFF_COMMENT_EXCERPT_CHARS) return raw;
  return `${raw.slice(0, MAX_DIFF_COMMENT_EXCERPT_CHARS - 1)}…`;
}

// Validates and builds a new bounded diff comment along with its updated root list.
function validateNewDiffComment(
  current: readonly DiffLineComment[],
  rootKey: string,
  input: DiffLineCommentDraftInput,
):
  | { ok: true; comment: DiffLineComment; nextList: DiffLineComment[] }
  | { ok: false; reason: DiffCommentMutationFailureReason } {
  const trimmedBody = input.body.trim();
  if (trimmedBody.length === 0) return { ok: false, reason: "empty" };
  if (trimmedBody.length > MAX_DIFF_COMMENT_BODY_CHARS) {
    return { ok: false, reason: "single_limit" };
  }
  if (current.length >= MAX_DIFF_COMMENTS_PER_ROOT) {
    return { ok: false, reason: "count_limit" };
  }
  const now = Date.now();
  const startLine = Math.max(1, Math.min(input.startLine, input.endLine));
  const endLine = Math.max(startLine, Math.max(input.startLine, input.endLine));
  const comment: DiffLineComment = {
    id: createDiffCommentId(),
    rootKey,
    filePath: normalizeRelativePath(input.filePath),
    side: input.side,
    startLine,
    endLine,
    codeExcerpt: clampDiffExcerpt(input.codeExcerpt),
    body: trimmedBody,
    outdated: false,
    createdAt: now,
    updatedAt: now,
  };
  const nextTotalChars =
    totalDiffCommentsQuoteChars(current) +
    diffCommentToSelectionQuote(comment).text.length;
  if (nextTotalChars > MAX_SELECTION_QUOTES_TOTAL_CHARS) {
    return { ok: false, reason: "total_limit" };
  }
  return { ok: true, comment, nextList: [...current, comment] };
}

// Validates and builds an updated comment list for `commentId` within single and total char bounds.
function validateUpdatedDiffComment(
  current: readonly DiffLineComment[],
  commentId: string,
  body: string,
):
  | { ok: true; comment: DiffLineComment; nextList: DiffLineComment[] }
  | { ok: false; reason: DiffCommentMutationFailureReason } {
  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) return { ok: false, reason: "empty" };
  if (trimmedBody.length > MAX_DIFF_COMMENT_BODY_CHARS) {
    return { ok: false, reason: "single_limit" };
  }
  const targetIndex = current.findIndex((item) => item.id === commentId);
  const existing = targetIndex >= 0 ? current[targetIndex] : undefined;
  if (!existing) return { ok: false, reason: "not_found" };
  const updated: DiffLineComment = {
    ...existing,
    body: trimmedBody,
    updatedAt: Date.now(),
  };
  const nextList = current.map((item, idx) =>
    idx === targetIndex ? updated : item,
  );
  if (
    totalDiffCommentsQuoteChars(nextList) > MAX_SELECTION_QUOTES_TOTAL_CHARS
  ) {
    return { ok: false, reason: "total_limit" };
  }
  return { ok: true, comment: updated, nextList };
}

// Zustand store owning pending inline diff review comments across files and diff view modes.
export const useDiffCommentStore = create<DiffCommentStoreState>(
  (set, get) => ({
    ...INITIAL_STATE,

    addComment: (rootKey, input) => {
      const current = get().commentsByRoot[rootKey] ?? [];
      const validated = validateNewDiffComment(current, rootKey, input);
      if (!validated.ok) return validated;
      set((state) => {
        const nextRoots = upsertLruRecord(
          state.commentsByRoot,
          state.rootOrder,
          rootKey,
          validated.nextList,
          rootKey,
          MAX_DIFF_COMMENT_ROOTS,
        );
        return {
          commentsByRoot: nextRoots.record,
          rootOrder: nextRoots.order,
        };
      });
      return { ok: true, comment: validated.comment };
    },

    updateComment: (rootKey, commentId, body) => {
      const current = get().commentsByRoot[rootKey] ?? [];
      const validated = validateUpdatedDiffComment(current, commentId, body);
      if (!validated.ok) return validated;
      set((state) => ({
        commentsByRoot: {
          ...state.commentsByRoot,
          [rootKey]: validated.nextList,
        },
      }));
      return { ok: true, comment: validated.comment };
    },

    deleteComment: (rootKey, commentId) =>
      set((state) => {
        const existing = state.commentsByRoot[rootKey];
        if (!existing) return state;
        const filtered = existing.filter((item) => item.id !== commentId);
        if (filtered.length === existing.length) return state;
        if (filtered.length === 0) return removeRootBucketPatch(state, rootKey);
        return {
          commentsByRoot: { ...state.commentsByRoot, [rootKey]: filtered },
        };
      }),

    deleteComments: (rootKey, commentIds) =>
      set((state) => {
        if (commentIds.length === 0) return state;
        const existing = state.commentsByRoot[rootKey];
        if (!existing) return state;
        const toDelete = new Set(commentIds);
        const filtered = existing.filter((item) => !toDelete.has(item.id));
        if (filtered.length === existing.length) return state;
        if (filtered.length === 0) return removeRootBucketPatch(state, rootKey);
        return {
          commentsByRoot: { ...state.commentsByRoot, [rootKey]: filtered },
        };
      }),

    clearRootComments: (rootKey) =>
      set((state) => removeRootBucketPatch(state, rootKey)),

    reconcileFileComments: (rootKey, filePath, catalog) =>
      set((state) => {
        const existing = state.commentsByRoot[rootKey];
        if (!existing || existing.length === 0) return state;
        const reconciled = reconcileDiffCommentsWithCatalog(
          existing,
          filePath,
          catalog,
        );
        if (!reconciled.changed) return state;
        return {
          commentsByRoot: {
            ...state.commentsByRoot,
            [rootKey]: reconciled.comments,
          },
        };
      }),

    reset: () => set({ ...INITIAL_STATE }),
  }),
);

// Selects all pending diff comments for one execution root with a stable empty reference.
export function selectRootDiffComments(
  state: Pick<DiffCommentStoreState, "commentsByRoot">,
  rootKey: string | null | undefined,
): readonly DiffLineComment[] {
  if (!rootKey) return EMPTY_COMMENTS;
  return state.commentsByRoot[rootKey] ?? EMPTY_COMMENTS;
}

// Filters pending diff comments belonging to one normalized file path.
export function filterDiffCommentsForFile(
  comments: readonly DiffLineComment[],
  filePath: string | null | undefined,
): DiffLineComment[] {
  if (!filePath || comments.length === 0) return [];
  const normalized = normalizeRelativePath(filePath);
  return comments.filter(
    (comment) => normalizeRelativePath(comment.filePath) === normalized,
  );
}

// Builds a per-file pending comment count map for rendering indicators in `GitChangeList`.
export function countDiffCommentsByFile(
  comments: readonly DiffLineComment[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const comment of comments) {
    const key = normalizeRelativePath(comment.filePath);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
