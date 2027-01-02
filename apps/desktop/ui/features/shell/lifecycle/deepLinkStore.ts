/**
 * Ephemeral in-memory confirmation queue state and defense-in-depth display sanitization helpers
 * for OS-level `pamu://` deep links (`workspace/open` and `new-thread`).
 * Strips Unicode bidirectional control characters and caps prompt previews to <= 240 chars / <= 4 lines.
 */

import {
  DEEP_LINK_PREVIEW_MAX_CHARS,
  DEEP_LINK_PREVIEW_MAX_LINES,
} from "@pamu/contracts";
import { type RefObject, useEffect } from "react";
import { create } from "zustand";

// Unicode bidi control characters (`U+061C`, `U+200E`, `U+200F`, `U+202A..U+202E`, `U+2066..U+2069`).
const UNICODE_BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// Disallowed ASCII/C1 control characters (retaining LF and TAB for multi-line previews).
const DISALLOWED_CONTROL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: explicit security sanitization of untrusted deep-link input
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

// Removes all Unicode bidirectional spoofing/formatting characters from `text`.
export function stripUnicodeBidiChars(text: string): string {
  return text.replace(UNICODE_BIDI_RE, "");
}

// Strips Unicode bidi and disallowed control characters from deep-link display text.
export function sanitizeDeepLinkDisplayText(text: string): string {
  return stripUnicodeBidiChars(text).replace(DISALLOWED_CONTROL_RE, "");
}

// Builds a safe, bidi-stripped confirmation preview bounded to <= 240 chars and <= 4 lines.
export function formatDeepLinkPromptPreview(prompt: string): {
  text: string;
  truncated: boolean;
} {
  const normalized = sanitizeDeepLinkDisplayText(
    prompt.replace(/\r\n?/g, "\n"),
  );
  const allLines = normalized.split("\n");
  let truncated = allLines.length > DEEP_LINK_PREVIEW_MAX_LINES;
  const boundedLines = allLines
    .slice(0, DEEP_LINK_PREVIEW_MAX_LINES)
    .join("\n");
  const codePoints = [...boundedLines];
  if (codePoints.length > DEEP_LINK_PREVIEW_MAX_CHARS) {
    truncated = true;
    return {
      text: codePoints.slice(0, DEEP_LINK_PREVIEW_MAX_CHARS).join(""),
      truncated: true,
    };
  }
  return { text: boundedLines, truncated };
}

export type DeepLinkConfirmationItem =
  | {
      seq: number;
      kind: "workspace_open";
      path: string;
      existingWorkspaceName: string | null;
    }
  | {
      seq: number;
      kind: "new_thread";
      workspaceId: string | null;
      workspaceName: string | null;
      workspacePath: string;
      prompt: string;
      promptPreview: string;
      promptTruncated: boolean;
    };

export type DeepLinkConfirmationOutcome = "confirm" | "cancel" | "aborted";

interface DeepLinkStoreState {
  pending: DeepLinkConfirmationItem | null;
  busy: boolean;
  resolveAction: ((outcome: DeepLinkConfirmationOutcome) => void) | null;
  presentConfirmation: (
    item: DeepLinkConfirmationItem,
  ) => Promise<DeepLinkConfirmationOutcome>;
  setBusy: (busy: boolean) => void;
  respond: (confirmed: boolean) => void;
  clearPending: () => void;
  reset: () => void;
}

// Holds at most one active deep-link confirmation modal at a time, resetting focus per `seq`.
export const useDeepLinkStore = create<DeepLinkStoreState>((set, get) => ({
  pending: null,
  busy: false,
  resolveAction: null,

  // Presents a confirmation modal for one deep-link item and awaits user Confirm/Cancel or teardown.
  presentConfirmation: (item) => {
    const existing = get().resolveAction;
    if (existing) {
      existing("aborted");
    }
    return new Promise<DeepLinkConfirmationOutcome>((resolve) => {
      set({ pending: item, busy: false, resolveAction: resolve });
    });
  },

  // Toggles busy locking while a confirmed workspace registration is in flight.
  setBusy: (busy) => set({ busy }),

  // Resolves the currently displayed confirmation prompt with explicit user confirmation or dismissal.
  respond: (confirmed) => {
    const { resolveAction, busy } = get();
    if (!resolveAction || busy) return;
    set({ resolveAction: null });
    resolveAction(confirmed ? "confirm" : "cancel");
  },

  // Closes the confirmation dialog cleanly after queue drain or unmount without acknowledging host state.
  clearPending: () => {
    const existing = get().resolveAction;
    set({ pending: null, busy: false, resolveAction: null });
    if (existing) {
      existing("aborted");
    }
  },

  // Resets all ephemeral deep-link confirmation state between tests.
  reset: () => {
    const existing = get().resolveAction;
    set({ pending: null, busy: false, resolveAction: null });
    if (existing) {
      existing("aborted");
    }
  },
}));

// Resets keyboard focus strictly back to the Cancel button whenever the active deep-link `seq` advances.
export function useResetDeepLinkCancelFocus(
  pendingSeq: number | null,
  cancelButtonRef: RefObject<{ focus: () => void } | null>,
): void {
  useEffect(() => {
    if (pendingSeq === null) return;
    cancelButtonRef.current?.focus();
  }, [cancelButtonRef, pendingSeq]);
}
