/**
 * React hook encapsulating terminal-to-composer quoting (selection with recent-output fallback)
 * and active buffer-tail registration for `@terminal` composer mentions.
 */

import type { Terminal } from "@xterm/xterm";
import { type RefObject, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { appToast, registerTerminalTailReader } from "@/state";
import {
  quoteTerminalBufferTailToComposer,
  quoteTerminalSelectionToComposer,
  readTerminalBufferTail,
} from "./terminalSelectionQuote";

export interface UseTerminalQuoteParams {
  termRef: RefObject<Terminal | null>;
  sessionLabelRef: RefObject<string>;
  rootKey: string | null | undefined;
  terminalId: string;
  label: string;
  autoFocus: boolean;
}

// Registers the viewport's buffer-tail reader and returns a callback quoting selection or recent output.
export function useTerminalQuote({
  termRef,
  sessionLabelRef,
  rootKey,
  terminalId,
  label,
  autoFocus,
}: UseTerminalQuoteParams): () => void {
  const { t } = useTranslation();

  useEffect(() => {
    if (!rootKey) return;
    return registerTerminalTailReader({
      rootKey,
      terminalId,
      label,
      isFocused: autoFocus,
      readTail: () => readTerminalBufferTail(termRef.current?.buffer.active),
    });
  }, [autoFocus, label, rootKey, termRef, terminalId]);

  return useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    const hasSelection = term.hasSelection();
    const outcome = hasSelection
      ? quoteTerminalSelectionToComposer(
          term.getSelection(),
          sessionLabelRef.current,
        )
      : quoteTerminalBufferTailToComposer(
          term.buffer.active,
          sessionLabelRef.current,
        );
    if (outcome.status === "empty") {
      appToast.info(t("terminal.quoteEmptyBufferNotice"));
    } else if (outcome.status === "no_composer") {
      appToast.info(t("terminal.quoteNoActiveComposer"));
    } else if (outcome.status === "inserted") {
      appToast.success(
        outcome.truncated
          ? t("terminal.quoteTruncatedNotice")
          : t(
              hasSelection
                ? "terminal.quotedToComposerNotice"
                : "terminal.quotedRecentOutputNotice",
            ),
      );
    }
    term.focus();
  }, [sessionLabelRef, t, termRef]);
}
