/**
 * Removable excerpt pills rendered above the composer when quoted text, PPTX, or web elements
 * are queued for the next turn in either a primary thread or a right-pane Side Chat tab.
 */
import type { TFunction } from "i18next";
import { MousePointerClick, Presentation, Quote, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppHoverCardContent,
  HoverCard,
  HoverCardTrigger,
} from "@/components/Overlays";
import { extractPathBasename } from "@/lib/executionRoot";
import type {
  PptxElementQuoteMeta,
  SelectionQuoteItem,
  SelectionQuoteSourceKind,
  WebElementQuoteMeta,
} from "@/lib/selection-quotes";

interface SelectionQuotesStripProps {
  quotes: readonly SelectionQuoteItem[];
  onRemove: (quoteId: string) => void;
}

// Formats a concise human-readable host label for a web-element quote chip.
function formatWebHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

// Formats a concise human-readable origin label for one quoted text, PPTX, or web excerpt.
export function formatQuoteOriginLabel(
  t: TFunction,
  sourceKind: SelectionQuoteSourceKind,
  path?: string,
  pptxElement?: PptxElementQuoteMeta,
  webElement?: WebElementQuoteMeta,
): string {
  if (sourceKind === "web" && webElement) {
    return t("selectionBar.quoteFromWebElement", {
      tag: webElement.tagName,
      host: formatWebHost(webElement.pageUrl),
    });
  }
  if (sourceKind === "pptx" && pptxElement) {
    const basename = path ? extractPathBasename(path) : "PPTX";
    if (pptxElement.nodeType === "slide") {
      return t("selectionBar.quoteFromPptxSlide", {
        name: basename,
        slide: pptxElement.slideNumber,
      });
    }
    const baseElement = pptxElement.nodeName.trim() || pptxElement.nodeType;
    const element =
      pptxElement.rowIndex !== undefined && pptxElement.cellIndex !== undefined
        ? `${baseElement} [${pptxElement.rowIndex + 1}, ${pptxElement.cellIndex + 1}]`
        : baseElement;
    return t("selectionBar.quoteFromPptxElement", {
      name: basename,
      slide: pptxElement.slideNumber,
      element,
    });
  }
  if (path) {
    return t("selectionBar.quoteFromFile", { name: extractPathBasename(path) });
  }
  switch (sourceKind) {
    case "user":
      return t("selectionBar.quoteFromUser");
    case "reasoning":
      return t("selectionBar.quoteFromReasoning");
    case "tool":
      return t("selectionBar.quoteFromTool");
    case "file":
      return t("selectionBar.quoteFromFileFallback");
    default:
      return t("selectionBar.quoteFromAssistant");
  }
}

// Renders the leading semantic icon matching a quote's origin kind.
export function QuoteKindIcon({
  sourceKind,
  className,
}: {
  sourceKind: SelectionQuoteSourceKind;
  className?: string;
}) {
  if (sourceKind === "pptx") return <Presentation className={className} />;
  if (sourceKind === "web") return <MousePointerClick className={className} />;
  return <Quote className={className} />;
}

// Renders compact computed-style metadata for a picked DOM element inside HoverCard popovers.
export function WebElementQuoteMetaBlock({
  webElement,
}: {
  webElement: WebElementQuoteMeta;
}) {
  const { width, height } = webElement.rect;
  const style = webElement.computedStyle;
  return (
    <div className="mt-2 space-y-1 border-t border-border-subtle pt-2 font-mono text-xs text-muted-foreground">
      <div className="truncate text-foreground">{webElement.selector}</div>
      <div>
        {Math.round(width)}×{Math.round(height)} · {style.fontSize} ·{" "}
        {style.color}
      </div>
      {style.backgroundColor ? (
        <div className="truncate">bg: {style.backgroundColor}</div>
      ) : null}
    </div>
  );
}

// Renders compact removable quote chips above the composer editor with hover excerpt previews.
export function SelectionQuotesStrip({
  quotes,
  onRemove,
}: SelectionQuotesStripProps) {
  const { t } = useTranslation();
  if (quotes.length === 0) return null;

  return (
    <div
      data-testid="selection-quotes-strip"
      className="flex flex-wrap items-center gap-1.5 border-b border-border-subtle px-3 py-2"
    >
      {quotes.map((quote) => {
        const originLabel = formatQuoteOriginLabel(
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
        return (
          <HoverCard key={quote.id}>
            <div
              data-testid="selection-quote-chip"
              className="inline-flex max-w-64 items-center gap-1 rounded-lg border border-border bg-surface pl-2 pr-1 py-0.5 text-xs text-foreground"
            >
              <HoverCardTrigger
                delay={0}
                render={
                  <span className="inline-flex min-w-0 cursor-default items-center gap-1.5" />
                }
              >
                <QuoteKindIcon
                  sourceKind={quote.sourceKind}
                  className="size-3 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 truncate">{preview}</span>
              </HoverCardTrigger>
              <Pressable
                type="button"
                aria-label={t("selectionBar.removeQuoteAria")}
                onClick={() => onRemove(quote.id)}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3" />
              </Pressable>
            </div>
            <AppHoverCardContent
              side="top"
              align="start"
              className="w-80 rounded-xl border border-border bg-popover p-3 text-xs shadow-md"
            >
              <div className="mb-1 font-medium text-muted-foreground">
                {originLabel}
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
