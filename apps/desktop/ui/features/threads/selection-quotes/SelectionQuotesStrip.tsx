/**
 * Removable excerpt pills rendered inside the top of `ComposerTray` when quoted text, PPTX,
 * or picked web elements are queued for the next turn in a primary thread or Side Chat tab.
 */
import type { TFunction } from "i18next";
import {
  FileDiff,
  MousePointerClick,
  Presentation,
  Quote,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppHoverCardContent,
  HoverCard,
  HoverCardTrigger,
} from "@/components/Overlays";
import { formatDiffLineRangeLabel } from "@/lib/diff-comments";
import { extractPathBasename } from "@/lib/executionRoot";
import type {
  DiffCommentQuoteMeta,
  PptxElementQuoteMeta,
  SelectionQuoteItem,
  SelectionQuotePayload,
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

// Formats a concise, readable label for a picked DOM element without verbose `:nth-of-type(...)` chains.
function formatWebElementChipLabel(
  text: string,
  webElement: WebElementQuoteMeta,
): string {
  const tag = webElement.tagName.toLowerCase();
  if (webElement.elementId?.trim()) {
    return `${tag}#${webElement.elementId.trim()}`;
  }
  if (webElement.ariaLabel?.trim()) {
    return `<${tag}> ${webElement.ariaLabel.trim()}`;
  }
  const selectorPrefix = `${webElement.selector}: `;
  if (text.startsWith(selectorPrefix)) {
    const visible = text
      .slice(selectorPrefix.length)
      .replace(/\s+/g, " ")
      .trim();
    if (visible.length > 0) {
      return `<${tag}> ${visible}`;
    }
  }
  const firstClass = webElement.classes.find((cls) => cls.trim().length > 0);
  if (firstClass) {
    return `${tag}.${firstClass.trim()}`;
  }
  const idMatches = webElement.selector.match(/#[A-Za-z0-9_-]+/g);
  const nearestId = idMatches?.[idMatches.length - 1];
  if (nearestId) {
    return `<${tag}> ${nearestId}`;
  }
  return `<${tag}>`;
}

// Resolves a compact chip preview label for text, PPTX, and picked web-element quotes.
export function formatSelectionQuoteChipPreview(
  quote: Pick<
    SelectionQuotePayload,
    "sourceKind" | "text" | "pptxElement" | "webElement" | "diffComment"
  >,
): string {
  if (quote.diffComment) {
    return quote.diffComment.comment.replace(/\s+/g, " ").trim();
  }
  if (quote.sourceKind === "web" && quote.webElement) {
    return formatWebElementChipLabel(quote.text, quote.webElement);
  }
  if (quote.sourceKind === "pptx" && quote.pptxElement?.comment) {
    return quote.pptxElement.comment.replace(/\s+/g, " ").trim();
  }
  return quote.text.replace(/\s+/g, " ").trim();
}

// Formats a concise human-readable origin label for one quoted text, PPTX, diff, or web excerpt.
export function formatQuoteOriginLabel(
  t: TFunction,
  sourceKind: SelectionQuoteSourceKind,
  path?: string,
  pptxElement?: PptxElementQuoteMeta,
  webElement?: WebElementQuoteMeta,
  diffComment?: DiffCommentQuoteMeta,
): string {
  if (diffComment) {
    const basename = path
      ? extractPathBasename(path)
      : sourceKind === "file"
        ? t("selectionBar.quoteFromFileFallback")
        : "Diff";
    const rangeLabel = formatDiffLineRangeLabel(
      diffComment.side,
      diffComment.startLine,
      diffComment.endLine,
    );
    return `${basename} · ${rangeLabel}`;
  }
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
  if (sourceKind === "diff") return <FileDiff className={className} />;
  if (sourceKind === "pptx") return <Presentation className={className} />;
  if (sourceKind === "web") return <MousePointerClick className={className} />;
  return <Quote className={className} />;
}

// Renders selector, box size, style tokens, and snippet metadata for a picked DOM element HoverCard.
export function WebElementQuoteMetaBlock({
  webElement,
}: {
  webElement: WebElementQuoteMeta;
}) {
  const { width, height } = webElement.rect;
  const style = webElement.computedStyle;
  return (
    <div className="mt-2 space-y-1 border-t border-border-subtle pt-2 font-mono text-xs text-muted-foreground">
      {webElement.pageTitle ? (
        <div className="truncate font-sans text-xs text-subtle-foreground">
          {webElement.pageTitle}
        </div>
      ) : null}
      <div className="break-all text-foreground">{webElement.selector}</div>
      <div>
        {Math.round(width)}×{Math.round(height)} · {style.fontSize} ·{" "}
        {style.color}
      </div>
      {style.backgroundColor ? (
        <div className="truncate">bg: {style.backgroundColor}</div>
      ) : null}
      {webElement.outerHtmlPreview ? (
        <pre className="m-0 mt-1 max-h-24 overflow-auto rounded-md bg-surface p-1.5 font-mono text-xs whitespace-pre-wrap break-all text-muted-foreground">
          {webElement.outerHtmlPreview}
        </pre>
      ) : null}
    </div>
  );
}

// Renders the shared HoverCard body for pending and sent selection quote chips.
export function SelectionQuoteHoverCardBody({
  quote,
  originLabel,
}: {
  quote: SelectionQuotePayload;
  originLabel: string;
}) {
  const { t } = useTranslation();
  const showText = !(
    quote.sourceKind === "web" &&
    quote.webElement &&
    quote.text === quote.webElement.selector
  );

  return (
    <>
      <div className="mb-1 font-medium text-muted-foreground">
        {originLabel}
      </div>
      {showText ? (
        <p className="line-clamp-8 whitespace-pre-wrap wrap-break-word text-foreground">
          {quote.text}
        </p>
      ) : null}
      {quote.webElement ? (
        <WebElementQuoteMetaBlock webElement={quote.webElement} />
      ) : null}
      {quote.pptxElement?.comment ? (
        <div className="mt-2 border-t border-border-subtle pt-2">
          <div className="mb-0.5 font-medium text-muted-foreground">
            {t("selectionBar.pptxNoteLabel")}
          </div>
          <p className="whitespace-pre-wrap wrap-break-word text-foreground">
            {quote.pptxElement.comment}
          </p>
        </div>
      ) : null}
    </>
  );
}

// Renders borderless removable context pills flush with the composer's top inner rail.
export function SelectionQuotesStrip({
  quotes,
  onRemove,
}: SelectionQuotesStripProps) {
  const { t } = useTranslation();
  if (quotes.length === 0) return null;

  return (
    <div
      data-testid="selection-quotes-strip"
      className="flex flex-wrap items-center gap-1.5"
    >
      {quotes.map((quote) => {
        const originLabel = formatQuoteOriginLabel(
          t,
          quote.sourceKind,
          quote.path,
          quote.pptxElement,
          quote.webElement,
          quote.diffComment,
        );
        const preview = formatSelectionQuoteChipPreview(quote);
        return (
          <HoverCard key={quote.id}>
            <div
              data-testid="selection-quote-chip"
              className="group/quote-chip inline-flex h-7 max-w-64 items-center gap-1 rounded-full bg-surface pr-1 pl-3 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
            >
              <HoverCardTrigger
                delay={0}
                render={
                  <span className="inline-flex min-w-0 cursor-default items-center gap-1.5" />
                }
              >
                <QuoteKindIcon
                  sourceKind={quote.sourceKind}
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 truncate">{preview}</span>
              </HoverCardTrigger>
              <Pressable
                type="button"
                aria-label={t("selectionBar.removeQuoteAria")}
                onClick={() => onRemove(quote.id)}
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground opacity-65 transition-[opacity,color,background-color] group-focus-within/quote-chip:opacity-100 group-hover/quote-chip:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3" />
              </Pressable>
            </div>
            <AppHoverCardContent
              side="top"
              align="start"
              className="w-80 rounded-xl border border-border bg-popover p-3 text-sm shadow-md"
            >
              <SelectionQuoteHoverCardBody
                quote={quote}
                originLabel={originLabel}
              />
            </AppHoverCardContent>
          </HoverCard>
        );
      })}
    </div>
  );
}
