/**
 * Pure bounded-draft sizing, Unicode-scalar-safe UTF-8 truncation, and LRU map helpers
 * enforcing the 64-thread cap (`MAX_THREAD_DRAFTS`) and 256 KiB UTF-8 byte limit (`MAX_THREAD_DRAFT_BYTES`).
 */

import {
  COMPOSER_DRAFT_MAX_BYTES,
  MAX_COMPOSER_DRAFTS,
  type WorkspaceReference,
} from "@pamu/contracts";
import { utf8ByteLength } from "@/lib/utils";

export { utf8ByteLength };

/** Maximum number of threads whose unsent composer drafts are retained simultaneously in memory. */
export const MAX_THREAD_DRAFTS = MAX_COMPOSER_DRAFTS;

/** Maximum UTF-8 byte length allowed for one thread's composer draft (256 KiB). */
export const MAX_THREAD_DRAFT_BYTES = COMPOSER_DRAFT_MAX_BYTES;

export interface ComposerRichDraft {
  editorStateJson: string;
  references: WorkspaceReference[];
}

export type ComposerRichDraftPayload = ComposerRichDraft;

export interface DraftTruncationResult {
  text: string;
  truncated: boolean;
  byteLength: number;
}

export interface BoundedDraftState {
  drafts: Record<string, string>;
  richDrafts?: Record<string, ComposerRichDraft>;
  order: string[];
  truncated: Record<string, true>;
}

// Truncates text on a Unicode scalar boundary so its UTF-8 encoding never exceeds maxBytes.
export function truncateDraftToUtf8ByteLimit(
  text: string,
  maxBytes: number = MAX_THREAD_DRAFT_BYTES,
): DraftTruncationResult {
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs take 2 code units -> 4 UTF-8 bytes).
  if (text.length * 3 <= maxBytes) {
    return { text, truncated: false, byteLength: utf8ByteLength(text) };
  }

  const fullBytes = utf8ByteLength(text);
  if (fullBytes <= maxBytes) {
    return { text, truncated: false, byteLength: fullBytes };
  }

  let usedBytes = 0;
  let offset = 0;
  while (offset < text.length) {
    const codePoint = text.codePointAt(offset);
    if (codePoint === undefined) break;
    const stepUnits = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    usedBytes += charBytes;
    offset += stepUnits;
  }

  return {
    text: text.slice(0, offset),
    truncated: true,
    byteLength: usedBytes,
  };
}

// Upserts one thread's draft (and optional serialized Lexical state) with 256 KiB UTF-8 truncation and 64-thread LRU eviction.
export function upsertBoundedDraft(
  state: BoundedDraftState,
  threadId: string,
  rawDraft: string,
  maxThreads: number = MAX_THREAD_DRAFTS,
  maxBytes: number = MAX_THREAD_DRAFT_BYTES,
  richDraft?: ComposerRichDraft | null,
): BoundedDraftState {
  const hasReferences = Boolean(richDraft && richDraft.references.length > 0);
  if (rawDraft.length === 0 && !hasReferences) {
    return removeBoundedDraft(state, threadId);
  }

  const { text, truncated } = truncateDraftToUtf8ByteLimit(rawDraft, maxBytes);
  const nextDrafts: Record<string, string> = {
    ...state.drafts,
    [threadId]: text,
  };
  const nextRichDrafts: Record<string, ComposerRichDraft> = {
    ...(state.richDrafts ?? {}),
  };
  // Retain serialized Lexical JSON (or structured references for remount reconstruction) within the 256 KiB UTF-8 budget.
  if (
    !truncated &&
    richDraft &&
    (richDraft.editorStateJson.length > 0 || richDraft.references.length > 0) &&
    utf8ByteLength(richDraft.editorStateJson) <= maxBytes
  ) {
    nextRichDrafts[threadId] = {
      editorStateJson: richDraft.editorStateJson,
      references: richDraft.references.map((ref) => ({ ...ref })),
    };
  } else {
    delete nextRichDrafts[threadId];
  }

  const nextOrder = state.order.filter((id) => id !== threadId);
  nextOrder.push(threadId);

  const nextTruncated: Record<string, true> = { ...state.truncated };
  if (truncated) {
    nextTruncated[threadId] = true;
  } else {
    delete nextTruncated[threadId];
  }

  while (nextOrder.length > maxThreads) {
    const victim = nextOrder.shift();
    if (victim !== undefined) {
      delete nextDrafts[victim];
      delete nextRichDrafts[victim];
      delete nextTruncated[victim];
    }
  }

  return {
    drafts: nextDrafts,
    richDrafts: nextRichDrafts,
    order: nextOrder,
    truncated: nextTruncated,
  };
}

// Removes a thread's draft, serialized rich state, LRU entry, and truncation notice immediately.
export function removeBoundedDraft(
  state: BoundedDraftState,
  threadId: string,
): BoundedDraftState {
  const hasDraft = threadId in state.drafts;
  const hasRich = Boolean(state.richDrafts && threadId in state.richDrafts);
  const hasTruncated = threadId in state.truncated;
  if (!hasDraft && !hasRich && !hasTruncated) {
    return state;
  }
  const nextDrafts = hasDraft ? { ...state.drafts } : state.drafts;
  if (hasDraft) delete nextDrafts[threadId];
  const nextRichDrafts = hasRich
    ? { ...(state.richDrafts ?? {}) }
    : state.richDrafts;
  if (hasRich && nextRichDrafts) delete nextRichDrafts[threadId];
  const nextTruncated = hasTruncated ? { ...state.truncated } : state.truncated;
  if (hasTruncated) delete nextTruncated[threadId];
  return {
    drafts: nextDrafts,
    richDrafts: nextRichDrafts,
    order:
      hasDraft || hasRich
        ? state.order.filter((id) => id !== threadId)
        : state.order,
    truncated: nextTruncated,
  };
}

// Dismisses the truncation warning banner for a thread without clearing its draft text.
export function clearDraftTruncatedNotice(
  state: BoundedDraftState,
  threadId: string,
): BoundedDraftState {
  if (!(threadId in state.truncated)) {
    return state;
  }
  const nextTruncated = { ...state.truncated };
  delete nextTruncated[threadId];
  return {
    drafts: state.drafts,
    richDrafts: state.richDrafts,
    order: state.order,
    truncated: nextTruncated,
  };
}
