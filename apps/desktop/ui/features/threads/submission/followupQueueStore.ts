/**
 * UI-only isolated inline edit-slot state and shared contract re-exports for Runtime-backed
 * per-thread follow-up queues.
 */

import {
  type FollowupQueuePauseReason,
  MAX_EDITING_FOLLOWUP_THREADS,
  MAX_QUEUED_FOLLOWUPS_PER_THREAD,
  type QueuedFollowupItem,
  type TurnAttachmentMeta,
  type WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { create } from "zustand";
import type { ComposerAttachmentItem } from "@/features/threads/composer-attachments/attachmentModel";
import type { ComposerRichDraftPayload } from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import {
  parsePromptSelectionQuotes,
  type SelectionQuotePayload,
} from "@/lib/selection-quotes";
import { upsertLruRecord } from "@/lib/utils";
import { followupEditQuoteScope, useSelectionQuoteStore } from "@/state";

export {
  type FollowupQueuePauseReason,
  followupEditQuoteScope,
  MAX_EDITING_FOLLOWUP_THREADS,
  MAX_QUEUED_FOLLOWUPS_PER_THREAD,
  type QueuedFollowupItem,
};

// Returns the isolated attachment scope key backing queued follow-up editing for one thread.
export function followupEditAttachmentScope(threadId: string): string {
  return `__followup-edit__:${threadId}`;
}

// Maps a persisted claimed `TurnAttachmentMeta` entry into a ready composer attachment item for editing.
export function mapClaimedAttachmentToComposerItem(
  meta: TurnAttachmentMeta,
  order: number,
): ComposerAttachmentItem {
  return {
    id: `claimed:${meta.id}`,
    stagedId: meta.id,
    fileName: meta.fileName,
    mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes,
    source: meta.source,
    status: "ready",
    error: null,
    thumbnailDataUrl: meta.thumbnailDataUrl,
    retryInput: {
      kind: "localFile",
      path: meta.claimedPath ?? meta.fileName,
      source: meta.source,
    },
    order,
  };
}

export interface QueuedFollowupEditSession {
  editingItemId: string;
  draftText: string;
  draftRichDraft: ComposerRichDraftPayload | null;
  originalClaimedIds: readonly string[];
  originalQuotes: SelectionQuotePayload[];
  invalidValidations?: WorkspaceReferenceValidation[];
}

export interface ThreadFollowupQueueControls {
  items: readonly QueuedFollowupItem[];
  editingSession: QueuedFollowupEditSession | null;
  hasUnsentDraft: boolean;
  pauseReason?: FollowupQueuePauseReason | null;
  pendingImmediateItemId?: string | null;
  canSendNow?: boolean;
  canSteerActiveTurn?: boolean;
  onEnqueue: () => void;
  onSendNow?: (id: string) => void;
  onSendNowFromComposer?: () => void;
  onSteerFromComposer?: () => void;
  onResumeQueue?: () => void;
  onEdit: (id: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onReorder: (id: string, direction: "up" | "down") => void;
  onRemove: (id: string) => void;
}

export const EMPTY_FOLLOWUP_QUEUE: QueuedFollowupItem[] = [];

interface FollowupEditState {
  editingByThread: Record<string, QueuedFollowupEditSession>;
  editingOrder: string[];
  startEditing: (
    threadId: string,
    item: QueuedFollowupItem,
    invalidValidations?: readonly WorkspaceReferenceValidation[],
  ) => QueuedFollowupEditSession;
  updateEditingDraft: (
    threadId: string,
    text: string,
    richDraft: ComposerRichDraftPayload | null,
  ) => void;
  finishEditing: (threadId: string) => QueuedFollowupEditSession | null;
  clearThread: (threadId: string) => void;
  reset: () => void;
}

// Builds the initial rich draft payload preserved when loading a queued follow-up into the edit slot.
function buildEditRichDraft(
  item: QueuedFollowupItem,
): ComposerRichDraftPayload | null {
  if (item.richPromptJson) {
    return {
      editorStateJson: item.richPromptJson,
      references: [...item.references],
      ...(item.skills.length > 0 ? { skills: [...item.skills] } : {}),
    };
  }
  if (item.references.length > 0 || item.skills.length > 0) {
    return {
      editorStateJson: "",
      references: [...item.references],
      ...(item.skills.length > 0 ? { skills: [...item.skills] } : {}),
    };
  }
  return null;
}

/** UI-only Zustand store retaining per-thread isolated inline edit sessions for queued follow-ups. */
export const useFollowupQueueStore = create<FollowupEditState>((set, get) => ({
  editingByThread: {},
  editingOrder: [],
  startEditing(threadId, item, invalidValidations) {
    const { visiblePrompt, quotes } = parsePromptSelectionQuotes(item.prompt);
    const nextSession: QueuedFollowupEditSession = {
      editingItemId: item.id,
      draftText: visiblePrompt,
      draftRichDraft: buildEditRichDraft(item),
      originalClaimedIds: item.attachments.map((att) => att.id),
      originalQuotes: quotes,
      ...(invalidValidations && invalidValidations.length > 0
        ? { invalidValidations: [...invalidValidations] }
        : {}),
    };
    const evictedIds: string[] = [];
    set((state) => {
      const updated = upsertLruRecord(
        state.editingByThread,
        state.editingOrder,
        threadId,
        nextSession,
        null,
        MAX_EDITING_FOLLOWUP_THREADS,
      );
      for (const prevId of Object.keys(state.editingByThread)) {
        if (!(prevId in updated.record)) {
          evictedIds.push(prevId);
        }
      }
      return {
        editingByThread: updated.record,
        editingOrder: updated.order,
      };
    });
    const quoteStore = useSelectionQuoteStore.getState();
    for (const evictedId of evictedIds) {
      quoteStore.setQuoteEditMode(evictedId, false);
      quoteStore.clearQuotes(followupEditQuoteScope(evictedId));
    }
    quoteStore.setQuoteEditMode(threadId, true);
    return nextSession;
  },
  updateEditingDraft(threadId, text, richDraft) {
    const existing = get().editingByThread[threadId];
    if (!existing) return;
    set((state) => {
      const updated = upsertLruRecord(
        state.editingByThread,
        state.editingOrder,
        threadId,
        {
          ...existing,
          draftText: text,
          draftRichDraft: richDraft,
        },
        null,
        MAX_EDITING_FOLLOWUP_THREADS,
      );
      return {
        editingByThread: updated.record,
        editingOrder: updated.order,
      };
    });
  },
  finishEditing(threadId) {
    const session = get().editingByThread[threadId] ?? null;
    if (!session) return null;
    set((state) => {
      if (!(threadId in state.editingByThread)) return state;
      const next = { ...state.editingByThread };
      delete next[threadId];
      return {
        editingByThread: next,
        editingOrder: state.editingOrder.filter((id) => id !== threadId),
      };
    });
    useSelectionQuoteStore.getState().setQuoteEditMode(threadId, false);
    return session;
  },
  clearThread(threadId) {
    const hadSession = threadId in get().editingByThread;
    if (hadSession) {
      set((state) => {
        const next = { ...state.editingByThread };
        delete next[threadId];
        return {
          editingByThread: next,
          editingOrder: state.editingOrder.filter((id) => id !== threadId),
        };
      });
    }
    useSelectionQuoteStore.getState().setQuoteEditMode(threadId, false);
  },
  reset: () => set({ editingByThread: {}, editingOrder: [] }),
}));
