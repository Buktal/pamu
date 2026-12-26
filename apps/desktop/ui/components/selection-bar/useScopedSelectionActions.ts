/**
 * Shared headless hook binding a selectable root element to `useSelectionFloatingBar` and
 * dispatching bounded Quote / Ask in side chat actions with unified limit toast feedback.
 */
import {
  MAX_SELECTION_QUOTE_CHARS,
  MAX_SELECTION_QUOTES_PER_TURN,
  MAX_SELECTION_QUOTES_TOTAL_CHARS,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import { type RefObject, useCallback } from "react";
import { useTranslation } from "react-i18next";
import type {
  InspectedTextSelection,
  SelectionQuoteSourceKind,
} from "@/lib/selection-quotes";
import {
  appToast,
  createSelectionQuoteId,
  useSelectionQuoteStore,
} from "@/state";
import { useSelectionFloatingBar } from "./useSelectionFloatingBar";

// Surfaces consistent feedback when adding a selection, PPTX, or web quote hits a bound.
export function notifySelectionQuoteLimit(
  reason: "single_limit" | "total_limit" | "count_limit",
  t: TFunction,
): void {
  if (reason === "count_limit") {
    appToast.info(
      t("selectionBar.tooManyQuotes", {
        max: MAX_SELECTION_QUOTES_PER_TURN,
      }),
    );
    return;
  }
  if (reason === "total_limit") {
    appToast.info(
      t("selectionBar.totalQuotesTooLong", {
        max: MAX_SELECTION_QUOTES_TOTAL_CHARS.toLocaleString(),
      }),
    );
    return;
  }
  appToast.info(
    t("selectionBar.singleQuoteTooLong", {
      max: MAX_SELECTION_QUOTE_CHARS.toLocaleString(),
    }),
  );
}

export interface UseScopedSelectionActionsOptions {
  targetThreadId: string | null;
  rootRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  allowSideChat: boolean;
  overrideSourceKind?: SelectionQuoteSourceKind;
  overridePath?: string;
}

// Tracks valid text selections inside `rootRef` and dispatches Quote / Ask in side chat actions.
export function useScopedSelectionActions({
  targetThreadId,
  rootRef,
  enabled,
  allowSideChat,
  overrideSourceKind,
  overridePath,
}: UseScopedSelectionActionsOptions) {
  const { t } = useTranslation();
  const { selection, dismiss } = useSelectionFloatingBar({
    rootRef,
    enabled: enabled && Boolean(targetThreadId),
  });

  const buildQuote = useCallback(
    (sel: InspectedTextSelection) => {
      const path = overridePath ?? sel.path;
      return {
        id: createSelectionQuoteId(),
        text: sel.text,
        sourceKind: overrideSourceKind ?? sel.sourceKind,
        ...(path ? { path } : {}),
      };
    },
    [overridePath, overrideSourceKind],
  );

  const handleQuote = useCallback(
    (sel: InspectedTextSelection) => {
      if (!targetThreadId) return;
      const quoteStore = useSelectionQuoteStore.getState();
      const targetScope = quoteStore.resolveTargetQuoteScope(targetThreadId);
      const result = quoteStore.appendQuote(targetScope, buildQuote(sel));
      if (!result.ok) {
        notifySelectionQuoteLimit(result.reason, t);
      }
      dismiss();
    },
    [buildQuote, dismiss, t, targetThreadId],
  );

  const handleAskInSideChat = useCallback(
    (sel: InspectedTextSelection) => {
      if (!targetThreadId) return;
      useSelectionQuoteStore
        .getState()
        .requestOpenSideChatWithQuote(targetThreadId, buildQuote(sel));
      dismiss();
    },
    [buildQuote, dismiss, targetThreadId],
  );

  return {
    selection,
    handleQuote,
    handleAskInSideChat: allowSideChat ? handleAskInSideChat : undefined,
  };
}
