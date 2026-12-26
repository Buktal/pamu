/**
 * Compact read-only quote chips rendered inside sent `UserMessageRow` bubbles when a prompt
 * carries a trailing validated `pamu-quote` block.
 */
import { useTranslation } from "react-i18next";
import {
  AppHoverCardContent,
  HoverCard,
  HoverCardTrigger,
} from "@/components/Overlays";
import {
  type SelectionQuotePayload,
  selectionQuoteDedupeKey,
} from "@/lib/selection-quotes";
import {
  formatQuoteOriginLabel,
  QuoteKindIcon,
  WebElementQuoteMetaBlock,
} from "./SelectionQuotesStrip";

interface SentSelectionQuotesListProps {
  quotes: readonly SelectionQuotePayload[];
}

// Renders read-only quote excerpt chips inside a persisted user prompt bubble.
export function SentSelectionQuotesList({
  quotes,
}: SentSelectionQuotesListProps) {
  const { t } = useTranslation();
  if (quotes.length === 0) return null;

  return (
    <div
      data-testid="sent-selection-quotes"
      className="mb-2 flex flex-wrap gap-1.5"
    >
      {quotes.map((quote) => {
        const origin = formatQuoteOriginLabel(
          t,
          quote.sourceKind,
          quote.path,
          quote.pptxElement,
          quote.webElement,
        );
        const preview =
          quote.sourceKind === "web" && quote.webElement
            ? `<${quote.webElement.tagName}> ${quote.webElement.selector}`
            : quote.sourceKind === "pptx" && quote.pptxElement?.comment
              ? quote.pptxElement.comment.replace(/\s+/g, " ").trim()
              : quote.text.replace(/\s+/g, " ").trim();
        const itemKey = selectionQuoteDedupeKey(quote);
        return (
          <HoverCard key={itemKey}>
            <HoverCardTrigger
              delay={0}
              render={
                <span
                  data-testid="sent-selection-quote-chip"
                  className="inline-flex max-w-60 cursor-default items-center gap-1 rounded-md border border-border-subtle bg-surface/80 px-2 py-0.5 text-xs text-muted-foreground"
                />
              }
            >
              <QuoteKindIcon
                sourceKind={quote.sourceKind}
                className="size-3 shrink-0"
              />
              <span className="truncate">{preview}</span>
            </HoverCardTrigger>
            <AppHoverCardContent
              side="top"
              align="start"
              className="w-80 rounded-xl border border-border bg-popover p-3 text-xs shadow-md"
            >
              <div className="mb-1 font-medium text-muted-foreground">
                {origin}
              </div>
              <p className="line-clamp-8 whitespace-pre-wrap break-words text-foreground">
                {quote.text}
              </p>
              {quote.webElement ? (
                <WebElementQuoteMetaBlock webElement={quote.webElement} />
              ) : null}
              {quote.pptxElement?.comment ? (
                <div className="mt-2 border-t border-border-subtle pt-2">
                  <div className="mb-0.5 font-medium text-muted-foreground">
                    {t("selectionBar.pptxNoteLabel")}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-foreground">
                    {quote.pptxElement.comment}
                  </p>
                </div>
              ) : null}
            </AppHoverCardContent>
          </HoverCard>
        );
      })}
    </div>
  );
}
