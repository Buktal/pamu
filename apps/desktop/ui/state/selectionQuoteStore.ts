/**
 * Bounded per-scope selection-quote queue store plus pending cross-feature handoff for opening
 * a read-only right-pane Side Chat tab pre-loaded with a quoted excerpt.
 */
import { create } from "zustand";
import {
  type AppendSelectionQuoteResult,
  appendBoundedSelectionQuote,
  type SelectionQuoteItem,
  type SelectionQuotePayload,
} from "@/lib/selection-quotes";
import { MAX_CACHED_THREADS, upsertLruRecord } from "@/lib/utils";

export const HOME_COMPOSER_SCOPE = "home";

// Returns the isolated selection-quote scope key backing queued follow-up editing for one thread.
export function followupEditQuoteScope(threadId: string): string {
  return `__followup-edit-quotes__:${threadId}`;
}

// Returns the workspace-scoped Home selection-quote queue key, falling back to `HOME_COMPOSER_SCOPE`.
export function homeQuoteScope(workspaceId?: string | null): string {
  return workspaceId
    ? `${HOME_COMPOSER_SCOPE}:${workspaceId}`
    : HOME_COMPOSER_SCOPE;
}

export interface PendingSideChatOpenRequest {
  seq: number;
  parentThreadId: string;
  quote: SelectionQuoteItem;
}

export interface SelectionQuoteStoreState {
  quotesByScope: Record<string, SelectionQuoteItem[]>;
  scopeOrder: string[];
  focusSeqByScope: Record<string, number>;
  editingQuoteThreads: Record<string, boolean>;
  editingQuoteThreadOrder: string[];
  pendingSideChatRequest: PendingSideChatOpenRequest | null;
  appendQuote: (
    scopeId: string,
    quote: SelectionQuoteItem,
  ) => AppendSelectionQuoteResult;
  removeQuote: (scopeId: string, quoteId: string) => void;
  replaceQuotes: (
    scopeId: string,
    quotes: readonly (SelectionQuoteItem | SelectionQuotePayload)[],
  ) => void;
  moveQuotes: (fromScopeId: string, toScopeId: string) => void;
  clearQuotes: (scopeId: string) => void;
  setQuoteEditMode: (threadId: string, active: boolean) => void;
  resolveTargetQuoteScope: (scopeId: string) => string;
  requestOpenSideChatWithQuote: (
    parentThreadId: string,
    quote: SelectionQuoteItem,
  ) => void;
  consumePendingSideChatRequest: (seq: number) => void;
  reset: () => void;
}

const INITIAL_STATE = {
  quotesByScope: {} as Record<string, SelectionQuoteItem[]>,
  scopeOrder: [] as string[],
  focusSeqByScope: {} as Record<string, number>,
  editingQuoteThreads: {} as Record<string, boolean>,
  editingQuoteThreadOrder: [] as string[],
  pendingSideChatRequest: null as PendingSideChatOpenRequest | null,
};

// Creates a stable random ID for one newly quoted excerpt without pulling Node-only APIs.
export function createSelectionQuoteId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `quote-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Removes `scopeId` from the quote map and LRU order when empty or cleared.
function removeScopeQuotesPatch(
  state: SelectionQuoteStoreState,
  scopeId: string,
): Partial<SelectionQuoteStoreState> | SelectionQuoteStoreState {
  if (!(scopeId in state.quotesByScope)) return state;
  const next = { ...state.quotesByScope };
  delete next[scopeId];
  return {
    quotesByScope: next,
    scopeOrder: state.scopeOrder.filter((id) => id !== scopeId),
  };
}

// Normalizes and bounds a replacement quote list, preserving explicit IDs when provided.
function buildBoundedQuoteList(
  quotes: readonly (SelectionQuoteItem | SelectionQuotePayload)[],
): SelectionQuoteItem[] {
  let nextList: SelectionQuoteItem[] = [];
  for (const entry of quotes) {
    const candidate: SelectionQuoteItem =
      "id" in entry && typeof entry.id === "string" && entry.id.length > 0
        ? { ...entry }
        : { ...entry, id: createSelectionQuoteId() };
    const result = appendBoundedSelectionQuote(nextList, candidate);
    if (result.ok) {
      nextList = result.quotes;
    }
  }
  return nextList;
}

// Builds edit-mode routing and pending side-chat handoff actions for the selection-quote store.
function createQuoteRoutingActions(
  set: (
    partial:
      | Partial<SelectionQuoteStoreState>
      | ((
          state: SelectionQuoteStoreState,
        ) => Partial<SelectionQuoteStoreState> | SelectionQuoteStoreState),
  ) => void,
  get: () => SelectionQuoteStoreState,
): Pick<
  SelectionQuoteStoreState,
  | "setQuoteEditMode"
  | "resolveTargetQuoteScope"
  | "requestOpenSideChatWithQuote"
  | "consumePendingSideChatRequest"
  | "reset"
> {
  return {
    // Records whether `threadId` currently routes incoming quotes to its queued follow-up edit slot.
    setQuoteEditMode: (threadId, active) =>
      set((state) => {
        if (!active) {
          if (!(threadId in state.editingQuoteThreads)) return state;
          const next = { ...state.editingQuoteThreads };
          delete next[threadId];
          return {
            editingQuoteThreads: next,
            editingQuoteThreadOrder: state.editingQuoteThreadOrder.filter(
              (id) => id !== threadId,
            ),
          };
        }
        const nextModes = upsertLruRecord(
          state.editingQuoteThreads,
          state.editingQuoteThreadOrder,
          threadId,
          true,
          threadId,
          MAX_CACHED_THREADS,
        );
        return {
          editingQuoteThreads: nextModes.record,
          editingQuoteThreadOrder: nextModes.order,
        };
      }),

    // Resolves the live target quote scope, redirecting to the edit slot while editing a queued follow-up.
    resolveTargetQuoteScope: (scopeId) =>
      get().editingQuoteThreads[scopeId]
        ? followupEditQuoteScope(scopeId)
        : scopeId,

    // Queues opening a fresh right-pane side-chat tab anchored to `parentThreadId` with `quote`.
    requestOpenSideChatWithQuote: (parentThreadId, quote) =>
      set((state) => ({
        pendingSideChatRequest: {
          seq: (state.pendingSideChatRequest?.seq ?? 0) + 1,
          parentThreadId,
          quote,
        },
      })),

    // Clears one queued side-chat open request once the shell coordinator consumes it.
    consumePendingSideChatRequest: (seq) =>
      set((state) =>
        state.pendingSideChatRequest?.seq === seq
          ? { pendingSideChatRequest: null }
          : state,
      ),

    // Resets all quote queues and pending handoffs (used in tests and shell teardown).
    reset: () => set({ ...INITIAL_STATE }),
  };
}

// Zustand store owning bounded composer quote queues across primary threads and side-chat tabs.
export const useSelectionQuoteStore = create<SelectionQuoteStoreState>(
  (set, get) => ({
    ...INITIAL_STATE,

    // Appends one validated quote to `scopeId` enforcing count, single, total, and LRU scope caps.
    appendQuote: (scopeId, quote) => {
      const current = get().quotesByScope[scopeId] ?? [];
      const result = appendBoundedSelectionQuote(current, quote);
      if (!result.ok) return result;
      set((state) => {
        const nextScopes = upsertLruRecord(
          state.quotesByScope,
          state.scopeOrder,
          scopeId,
          result.quotes,
          scopeId,
          MAX_CACHED_THREADS,
        );
        const nextFocus = upsertLruRecord(
          state.focusSeqByScope,
          state.scopeOrder,
          scopeId,
          (state.focusSeqByScope[scopeId] ?? 0) + 1,
          scopeId,
          MAX_CACHED_THREADS,
        );
        return {
          quotesByScope: nextScopes.record,
          scopeOrder: nextScopes.order,
          focusSeqByScope: nextFocus.record,
        };
      });
      return result;
    },

    // Removes a single queued quote chip from `scopeId`.
    removeQuote: (scopeId, quoteId) =>
      set((state) => {
        const existing = state.quotesByScope[scopeId];
        if (!existing) return state;
        const filtered = existing.filter((item) => item.id !== quoteId);
        if (filtered.length === existing.length) return state;
        if (filtered.length === 0)
          return removeScopeQuotesPatch(state, scopeId);
        return {
          quotesByScope: { ...state.quotesByScope, [scopeId]: filtered },
        };
      }),

    // Replaces all quotes in `scopeId` within configured bounds, preserving item IDs when provided.
    replaceQuotes: (scopeId, quotes) =>
      set((state) => {
        const nextList = buildBoundedQuoteList(quotes);
        if (nextList.length === 0)
          return removeScopeQuotesPatch(state, scopeId);
        const nextScopes = upsertLruRecord(
          state.quotesByScope,
          state.scopeOrder,
          scopeId,
          nextList,
          scopeId,
          MAX_CACHED_THREADS,
        );
        return {
          quotesByScope: nextScopes.record,
          scopeOrder: nextScopes.order,
        };
      }),

    // Moves queued quotes atomically from a draft scope to a newly created thread scope.
    moveQuotes: (fromScopeId, toScopeId) =>
      set((state) => {
        if (fromScopeId === toScopeId) return state;
        const source = state.quotesByScope[fromScopeId];
        if (!source || source.length === 0) return state;
        const nextScopes = upsertLruRecord(
          state.quotesByScope,
          state.scopeOrder,
          toScopeId,
          source,
          toScopeId,
          MAX_CACHED_THREADS,
        );
        const cleaned = { ...nextScopes.record };
        delete cleaned[fromScopeId];
        return {
          quotesByScope: cleaned,
          scopeOrder: nextScopes.order.filter((id) => id !== fromScopeId),
        };
      }),

    // Clears all queued quotes attached to `scopeId` after turn submission or thread deletion.
    clearQuotes: (scopeId) =>
      set((state) => removeScopeQuotesPatch(state, scopeId)),

    ...createQuoteRoutingActions(set, get),
  }),
);
