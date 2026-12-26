/**
 * Portal-rendered floating text-selection toolbar exposing `Quote` and optional `Ask in side chat`
 * actions with viewport clamping, single-quote limit feedback, and zero selection theft on click.
 */
import { MAX_SELECTION_QUOTE_CHARS } from "@pamu/contracts";
import { MessageSquareMore, Quote } from "lucide-react";
import { useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import type { InspectedTextSelection } from "@/lib/selection-quotes";
import { useSelectionBarAnchorPosition } from "./useSelectionFloatingBar";

export interface SelectionActionFloatingBarProps {
  selection: InspectedTextSelection | null;
  onQuote: (selection: InspectedTextSelection) => void;
  onAskInSideChat?: (selection: InspectedTextSelection) => void;
}

// Renders the compact floating bar above or below the active text selection without blurring it.
export function SelectionActionFloatingBar({
  selection,
  onQuote,
  onAskInSideChat,
}: SelectionActionFloatingBarProps) {
  const { t } = useTranslation();
  const barRef = useRef<HTMLDivElement | null>(null);
  useSelectionBarAnchorPosition(barRef, selection);

  if (!selection || typeof document === "undefined") {
    return null;
  }

  const exceedsSingleLimit = selection.text.length > MAX_SELECTION_QUOTE_CHARS;

  return createPortal(
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t("selectionBar.toolbarLabel")}
      data-testid="selection-action-floating-bar"
      data-selection-ignore=""
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      style={{ left: 12, top: 12, width: "max-content" }}
      className="fixed z-50 flex max-w-[calc(100vw-1.5rem)] items-center gap-0.5 rounded-lg border border-border bg-menu p-1 text-sm text-popover-foreground shadow-lg"
    >
      {exceedsSingleLimit ? (
        <span
          data-testid="selection-action-limit-notice"
          className="rounded-md bg-warning-surface px-2.5 py-1 text-warning-surface-foreground"
        >
          {t("selectionBar.singleQuoteTooLong", {
            max: MAX_SELECTION_QUOTE_CHARS.toLocaleString(),
          })}
        </span>
      ) : (
        <>
          <Pressable
            type="button"
            data-testid="selection-action-quote"
            onClick={() => onQuote(selection)}
            className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 font-medium whitespace-nowrap transition-colors hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Quote className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("selectionBar.quoteToComposer")}</span>
          </Pressable>
          {onAskInSideChat && (
            <>
              <span
                aria-hidden="true"
                className="mx-0.5 h-3.5 w-px shrink-0 bg-border-subtle"
              />
              <Pressable
                type="button"
                data-testid="selection-action-side-chat"
                onClick={() => onAskInSideChat(selection)}
                className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 font-medium whitespace-nowrap transition-colors hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <MessageSquareMore className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{t("selectionBar.askInSideChat")}</span>
              </Pressable>
            </>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}
