/**
 * Pure bounded-draft sizing, Unicode-scalar-safe UTF-8 truncation, and LRU map helpers
 * enforcing the 64-thread cap (`MAX_THREAD_DRAFTS`) and 256 KiB UTF-8 byte limit (`MAX_THREAD_DRAFT_BYTES`).
 */

import {
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  type SkillReference,
  type WorkspaceReference,
} from "@pamu/contracts";
import { upsertLruRecord, utf8ByteLength } from "@/lib/utils";

export { MAX_THREAD_DRAFT_BYTES, MAX_THREAD_DRAFTS, utf8ByteLength };

export interface ComposerRichDraft {
  editorStateJson: string;
  references: WorkspaceReference[];
  skills?: SkillReference[];
}

export type ComposerRichDraftPayload = ComposerRichDraft;

// Returns whether a rich composer draft contains structured `@` workspace references or `$` skills.
export function hasRichDraftTokens(
  richDraft:
    | {
        references?: readonly WorkspaceReference[];
        skills?: readonly SkillReference[];
      }
    | null
    | undefined,
): boolean {
  return (
    (richDraft?.references?.length ?? 0) > 0 ||
    (richDraft?.skills?.length ?? 0) > 0
  );
}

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
  if (rawDraft.length === 0 && !hasRichDraftTokens(richDraft)) {
    return removeBoundedDraft(state, threadId);
  }

  const { text, truncated } = truncateDraftToUtf8ByteLimit(rawDraft, maxBytes);
  const boundedDrafts = upsertLruRecord(
    state.drafts,
    state.order,
    threadId,
    text,
    null,
    maxThreads,
  );
  const retained = new Set(boundedDrafts.order);

  const nextRichDrafts: Record<string, ComposerRichDraft> = {};
  for (const [id, entry] of Object.entries(state.richDrafts ?? {})) {
    if (retained.has(id)) nextRichDrafts[id] = entry;
  }
  // Retain serialized Lexical JSON (or structured references for remount reconstruction) within the 256 KiB UTF-8 budget.
  if (
    !truncated &&
    richDraft &&
    (richDraft.editorStateJson.length > 0 ||
      richDraft.references.length > 0 ||
      (richDraft.skills?.length ?? 0) > 0) &&
    utf8ByteLength(richDraft.editorStateJson) <= maxBytes
  ) {
    nextRichDrafts[threadId] = {
      editorStateJson: richDraft.editorStateJson,
      references: richDraft.references.map((ref) => ({ ...ref })),
      ...(richDraft.skills && richDraft.skills.length > 0
        ? { skills: richDraft.skills.map((skill) => ({ ...skill })) }
        : {}),
    };
  } else {
    delete nextRichDrafts[threadId];
  }

  const nextTruncated: Record<string, true> = {};
  for (const id of Object.keys(state.truncated)) {
    if (retained.has(id)) nextTruncated[id] = true;
  }
  if (truncated) {
    nextTruncated[threadId] = true;
  } else {
    delete nextTruncated[threadId];
  }

  return {
    drafts: boundedDrafts.record,
    richDrafts: nextRichDrafts,
    order: boundedDrafts.order,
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
