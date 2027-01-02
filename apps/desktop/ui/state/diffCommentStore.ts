/**
 * Bounded persisted Zustand store for pending inline code-file and diff review comments.
 * Keyed by scope (`ExecutionRootContext.rootKey` or checkpoint scope key) with 64-scope LRU
 * eviction, per-scope count caps (`MAX_DIFF_COMMENTS_PER_ROOT`), total serialized `pamu-quote`
 * character bounds, Zod-validated `localStorage` persistence, and lifecycle cleanup helpers.
 */
import { MAX_SELECTION_QUOTES_TOTAL_CHARS } from "@pamu/contracts";
import { z } from "zod";
import { create } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";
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
  matchesCheckpointCommentScope,
  matchesExecutionRootCommentScope,
  matchesThreadCheckpointCommentScope,
  matchesWorkspaceCommentScope,
  reconcileDiffCommentsWithCatalog,
  totalDiffCommentsQuoteChars,
} from "@/lib/diff-comments";
import { normalizeRelativePath } from "@/lib/executionRoot";
import { DIFF_COMMENT_SIDES } from "@/lib/selection-quotes";
import { upsertLruRecord } from "@/lib/utils";

export const DIFF_COMMENTS_STORAGE_KEY = "pamu.diffComments.v1";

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
  clearExecutionRootComments: (rootKey: string) => void;
  clearWorkspaceComments: (workspaceId: string) => void;
  clearThreadCheckpointComments: (threadId: string) => void;
  clearCheckpointComments: (threadId: string, turnId: string) => void;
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

const PersistedDiffLineCommentSchema = z.object({
  id: z.string().min(1).max(128),
  rootKey: z.string().min(1).max(512),
  filePath: z.string().min(1).max(1024),
  side: z.enum(DIFF_COMMENT_SIDES),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  codeExcerpt: z.string().max(MAX_DIFF_COMMENT_EXCERPT_CHARS),
  body: z.string().min(1).max(MAX_DIFF_COMMENT_BODY_CHARS),
  outdated: z.boolean(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
});

const PersistedDiffCommentStateSchema = z.object({
  commentsByRoot: z.record(z.string(), z.array(PersistedDiffLineCommentSchema)),
  rootOrder: z.array(z.string()).optional(),
});

// Resolves browser `localStorage` dynamically when running in a WebView or DOM test environment.
function readLocalStorage(): Storage | null {
  if (typeof window !== "undefined" && window.localStorage) {
    return window.localStorage;
  }
  if (typeof globalThis !== "undefined" && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

const diffCommentsStorage: StateStorage = {
  getItem: (name) => readLocalStorage()?.getItem(name) ?? null,
  setItem: (name, value) => {
    try {
      readLocalStorage()?.setItem(name, value);
    } catch {
      // Keep in-memory state functional if WebView storage quota is exceeded or unavailable.
    }
  },
  removeItem: (name) => {
    try {
      readLocalStorage()?.removeItem(name);
    } catch {
      // Ignore unavailable storage during cleanup.
    }
  },
};

// Removes a single root bucket and its LRU entry once no pending comments remain.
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

// Removes every scope bucket whose key satisfies `predicate` cleanly without mutating untouched scopes.
function removeMatchingScopesPatch(
  state: DiffCommentStoreState,
  predicate: (scopeKey: string) => boolean,
): Partial<DiffCommentStoreState> | DiffCommentStoreState {
  const keys = Object.keys(state.commentsByRoot);
  let removedAny = false;
  const next: Record<string, DiffLineComment[]> = {};
  for (const key of keys) {
    if (predicate(key)) {
      removedAny = true;
    } else {
      next[key] = state.commentsByRoot[key] ?? [];
    }
  }
  if (!removedAny) return state;
  return {
    commentsByRoot: next,
    rootOrder: state.rootOrder.filter((key) => key in next),
  };
}

// Clamps an excerpt string to the bounded comment excerpt ceiling.
function clampDiffExcerpt(raw: string): string {
  if (raw.length <= MAX_DIFF_COMMENT_EXCERPT_CHARS) return raw;
  return `${raw.slice(0, MAX_DIFF_COMMENT_EXCERPT_CHARS - 1)}…`;
}

// Sanitizes and bounds one rehydrated scope's comments to count and total-character ceilings.
function sanitizePersistedScopeComments(
  scopeKey: string,
  rawList: readonly z.infer<typeof PersistedDiffLineCommentSchema>[],
): DiffLineComment[] {
  const seenIds = new Set<string>();
  const kept: DiffLineComment[] = [];
  let totalChars = 0;

  for (const raw of rawList) {
    if (kept.length >= MAX_DIFF_COMMENTS_PER_ROOT) break;
    if (seenIds.has(raw.id)) continue;
    const trimmedBody = raw.body.trim();
    if (trimmedBody.length === 0) continue;
    const startLine = Math.max(1, Math.min(raw.startLine, raw.endLine));
    const endLine = Math.max(startLine, Math.max(raw.startLine, raw.endLine));
    const normalized: DiffLineComment = {
      id: raw.id,
      rootKey: scopeKey,
      filePath: normalizeRelativePath(raw.filePath),
      side: raw.side,
      startLine,
      endLine,
      codeExcerpt: clampDiffExcerpt(raw.codeExcerpt),
      body: trimmedBody.slice(0, MAX_DIFF_COMMENT_BODY_CHARS),
      outdated: raw.outdated,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    };
    const quoteChars = diffCommentToSelectionQuote(normalized).text.length;
    if (totalChars + quoteChars > MAX_SELECTION_QUOTES_TOTAL_CHARS) continue;
    seenIds.add(normalized.id);
    kept.push(normalized);
    totalChars += quoteChars;
  }

  return kept;
}

// Rebuilds a strictly bounded `{ commentsByRoot, rootOrder }` snapshot from persisted JSON.
function mergePersistedDiffComments(
  persisted: unknown,
  current: DiffCommentStoreState,
): DiffCommentStoreState {
  const parsed = PersistedDiffCommentStateSchema.safeParse(persisted);
  if (!parsed.success) return current;

  const rawByRoot = parsed.data.commentsByRoot;
  const candidateOrder: string[] = [];
  const seenKeys = new Set<string>();
  for (const key of [
    ...(parsed.data.rootOrder ?? []),
    ...Object.keys(rawByRoot),
  ]) {
    if (seenKeys.has(key) || !(key in rawByRoot)) continue;
    seenKeys.add(key);
    candidateOrder.push(key);
  }

  const boundedKeys = candidateOrder.slice(-MAX_DIFF_COMMENT_ROOTS);
  const commentsByRoot: Record<string, DiffLineComment[]> = {};
  const rootOrder: string[] = [];

  for (const key of boundedKeys) {
    const sanitized = sanitizePersistedScopeComments(key, rawByRoot[key] ?? []);
    if (sanitized.length === 0) continue;
    commentsByRoot[key] = sanitized;
    rootOrder.push(key);
  }

  return { ...current, commentsByRoot, rootOrder };
}

// Validates and builds a new bounded inline comment along with its updated scope list.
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

// Persisted Zustand store owning pending inline file and diff review comments across scopes.
export const useDiffCommentStore = create<DiffCommentStoreState>()(
  persist(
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
          if (filtered.length === 0)
            return removeRootBucketPatch(state, rootKey);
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
          if (filtered.length === 0)
            return removeRootBucketPatch(state, rootKey);
          return {
            commentsByRoot: { ...state.commentsByRoot, [rootKey]: filtered },
          };
        }),

      clearRootComments: (rootKey) =>
        set((state) => removeRootBucketPatch(state, rootKey)),

      clearExecutionRootComments: (rootKey) =>
        set((state) =>
          removeMatchingScopesPatch(state, (scopeKey) =>
            matchesExecutionRootCommentScope(scopeKey, rootKey),
          ),
        ),

      clearWorkspaceComments: (workspaceId) =>
        set((state) =>
          removeMatchingScopesPatch(state, (scopeKey) =>
            matchesWorkspaceCommentScope(scopeKey, workspaceId),
          ),
        ),

      clearThreadCheckpointComments: (threadId) =>
        set((state) =>
          removeMatchingScopesPatch(state, (scopeKey) =>
            matchesThreadCheckpointCommentScope(scopeKey, threadId),
          ),
        ),

      clearCheckpointComments: (threadId, turnId) =>
        set((state) =>
          removeMatchingScopesPatch(state, (scopeKey) =>
            matchesCheckpointCommentScope(scopeKey, threadId, turnId),
          ),
        ),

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
    {
      name: DIFF_COMMENTS_STORAGE_KEY,
      storage: createJSONStorage(() => diffCommentsStorage),
      partialize: (state) => ({
        commentsByRoot: state.commentsByRoot,
        rootOrder: state.rootOrder,
      }),
      merge: mergePersistedDiffComments,
    },
  ),
);

// Selects all pending comments for one scope with a stable empty reference.
export function selectRootDiffComments(
  state: Pick<DiffCommentStoreState, "commentsByRoot">,
  rootKey: string | null | undefined,
): readonly DiffLineComment[] {
  if (!rootKey) return EMPTY_COMMENTS;
  return state.commentsByRoot[rootKey] ?? EMPTY_COMMENTS;
}

// Filters pending comments belonging to one normalized file path.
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
