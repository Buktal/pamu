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
  formatSelectionQuoteChipPreview,
  QuoteKindIcon,
  SelectionQuoteHoverCardBody,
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
          quote.diffComment,
        );
        const preview = formatSelectionQuoteChipPreview(quote);
        const itemKey = selectionQuoteDedupeKey(quote);
        return (
          <HoverCard key={itemKey}>
            <HoverCardTrigger
              delay={0}
              render={
                <span
                  data-testid="sent-selection-quote-chip"
                  className="inline-flex h-6 max-w-64 cursor-default items-center gap-1.5 rounded-full border border-border-subtle bg-background/75 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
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
              className="w-80 rounded-xl border border-border bg-popover p-3 text-sm shadow-md"
            >
              <SelectionQuoteHoverCardBody quote={quote} originLabel={origin} />
            </AppHoverCardContent>
          </HoverCard>
        );
      })}
    </div>
  );
}
