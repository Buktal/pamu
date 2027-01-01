/**
 * GFM table card with transparent header, text-base readability, hidden native horizontal scrollbar
 * paired with edge shadows and a hover-revealed virtual scrollbar, plus Copy Markdown, CSV download,
 * and fullscreen modal preview actions.
 */

import { cn } from "cn";
import { Download, Maximize2 } from "lucide-react";
import type { ComponentProps } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogHeader,
  AppDialogTitle,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { ScrollableRegion } from "@/components/scrollable-region";
import { Dialog } from "@/components/ui/dialog";
import { useCopyFeedback } from "@/lib/clipboard";
import { MarkdownCopyIconButton } from "./MarkdownCopyIconButton";

export type HorizontalEdgeShadowState = "none" | "left" | "right" | "both";

// Collapses interior whitespace and escapes Markdown table cell delimiters cleanly.
function formatMarkdownTableCell(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");
}

// Serializes extracted table rows (header row first) into a valid GFM Markdown table string.
export function buildMarkdownTableText(
  rows: readonly (readonly string[])[],
): string {
  if (rows.length === 0) return "";
  const columnCount = Math.max(...rows.map((row) => row.length), 1);
  const normalized = rows.map((row) =>
    Array.from({ length: columnCount }, (_, index) =>
      formatMarkdownTableCell(row[index] ?? ""),
    ),
  );
  const header = normalized[0] ?? [];
  const separator = Array.from({ length: columnCount }, () => "---");
  const body = normalized.slice(1);
  return [header, separator, ...body]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

// Determines which left/right edge scroll shadows should appear for a horizontally scrollable table container.
export function computeHorizontalEdgeShadow(metrics: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): HorizontalEdgeShadowState {
  const maxScrollLeft = metrics.scrollWidth - metrics.clientWidth;
  if (maxScrollLeft <= 1) return "none";
  const hasHiddenLeft = metrics.scrollLeft > 1;
  const hasHiddenRight = metrics.scrollLeft < maxScrollLeft - 1;
  if (hasHiddenLeft && hasHiddenRight) return "both";
  if (hasHiddenLeft) return "left";
  if (hasHiddenRight) return "right";
  return "none";
}

type MarkdownNodeProp = { node?: unknown };

// Extracts normalized text rows from a rendered HTML table element for Markdown and CSV export.
function extractRowsFromDomTable(table: HTMLTableElement | null): string[][] {
  if (!table) return [];
  return Array.from(table.querySelectorAll("tr"))
    .map((row) =>
      Array.from(row.querySelectorAll("th,td")).map((cell) =>
        (cell.textContent ?? "").replace(/\s+/g, " ").trim(),
      ),
    )
    .filter((row) => row.length > 0);
}

// Serializes table rows to RFC 4180 CSV with UTF-8 BOM and spreadsheet formula-injection neutralization.
function buildCsvTableText(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return "";
  const escapeCell = (raw: string): string => {
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    if (/[",\n\r]/.test(safe)) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
  };
  return `\uFEFF${rows.map((row) => row.map(escapeCell).join(",")).join("\r\n")}`;
}

interface ScrollThumbMetrics {
  overflowing: boolean;
  thumbWidthPct: number;
  thumbOffsetPct: number;
}

const IDLE_THUMB: ScrollThumbMetrics = {
  overflowing: false,
  thumbWidthPct: 100,
  thumbOffsetPct: 0,
};

// Renders an interactive horizontal virtual scrollbar synced with the table scroll container.
function MarkdownTableScrollbar({
  scrollRef,
  thumb,
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  thumb: ScrollThumbMetrics;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startScrollLeft: number;
  } | null>(null);
  const [draggingThumb, setDraggingThumb] = useState(false);

  // Scrolls the table horizontally when clicking along the scrollbar track.
  const handleTrackPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      const scrollNode = scrollRef.current;
      const trackNode = trackRef.current;
      if (!scrollNode || !trackNode) return;
      const rect = trackNode.getBoundingClientRect();
      if (rect.width <= 0) return;
      const maxScroll = Math.max(
        0,
        scrollNode.scrollWidth - scrollNode.clientWidth,
      );
      const ratio = Math.min(
        1,
        Math.max(0, (event.clientX - rect.left) / rect.width),
      );
      scrollNode.scrollLeft = ratio * maxScroll;
    },
    [scrollRef],
  );

  // Begins pointer-captured horizontal dragging on the virtual scrollbar thumb.
  const handleThumbPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const scrollNode = scrollRef.current;
      if (!scrollNode) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startScrollLeft: scrollNode.scrollLeft,
      };
      setDraggingThumb(true);
    },
    [scrollRef],
  );

  // Maps pointer movement onto horizontal table scroll offset during thumb dragging.
  const handleThumbPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      const scrollNode = scrollRef.current;
      const trackNode = trackRef.current;
      if (
        !drag ||
        drag.pointerId !== event.pointerId ||
        !scrollNode ||
        !trackNode
      ) {
        return;
      }
      const trackWidth = trackNode.getBoundingClientRect().width;
      const maxScroll = Math.max(
        0,
        scrollNode.scrollWidth - scrollNode.clientWidth,
      );
      const thumbPx = (thumb.thumbWidthPct / 100) * trackWidth;
      const usableTrack = Math.max(1, trackWidth - thumbPx);
      const deltaScroll =
        ((event.clientX - drag.startX) / usableTrack) * maxScroll;
      scrollNode.scrollLeft = Math.min(
        maxScroll,
        Math.max(0, drag.startScrollLeft + deltaScroll),
      );
    },
    [scrollRef, thumb.thumbWidthPct],
  );

  // Releases thumb drag state on pointer up or cancellation.
  const handleThumbPointerEnd = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (dragStateRef.current?.pointerId === event.pointerId) {
        dragStateRef.current = null;
        setDraggingThumb(false);
      }
    },
    [],
  );

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      data-table-scrollbar-track=""
      onPointerDown={handleTrackPointerDown}
      className={cn(
        "relative mt-1 h-2 w-full cursor-pointer touch-none select-none overflow-hidden rounded-full bg-transparent opacity-60 transition-opacity group-hover/table:opacity-100",
        draggingThumb && "opacity-100",
      )}
    >
      <div
        data-table-scrollbar-thumb=""
        onPointerDown={handleThumbPointerDown}
        onPointerMove={handleThumbPointerMove}
        onPointerUp={handleThumbPointerEnd}
        onPointerCancel={handleThumbPointerEnd}
        className={cn(
          "absolute top-0 h-2 cursor-grab rounded-full bg-scrollbar-thumb transition-colors hover:bg-scrollbar-thumb-hover",
          draggingThumb && "cursor-grabbing bg-scrollbar-thumb-hover",
        )}
        style={{
          width: `${thumb.thumbWidthPct}%`,
          left: `${thumb.thumbOffsetPct}%`,
        }}
      />
    </div>
  );
}

// Renders a rounded GFM table container with horizontal scroll shadows, virtual scrollbar, and export actions.
export function MarkdownTable({
  className,
  children,
  node: _node,
  ...props
}: ComponentProps<"table"> & MarkdownNodeProp) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [edgeShadow, setEdgeShadow] =
    useState<HorizontalEdgeShadowState>("none");
  const [thumb, setThumb] = useState<ScrollThumbMetrics>(IDLE_THUMB);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [copied, copyText] = useCopyFeedback();

  // Recalculates left/right overflow shadows and virtual scrollbar thumb metrics from container geometry.
  const updateScrollMetrics = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const { scrollLeft, clientWidth, scrollWidth } = node;
    const nextShadow = computeHorizontalEdgeShadow({
      scrollLeft,
      clientWidth,
      scrollWidth,
    });
    setEdgeShadow((current) => (current === nextShadow ? current : nextShadow));

    if (scrollWidth <= clientWidth + 1 || clientWidth <= 0) {
      setThumb((current) => (current.overflowing ? IDLE_THUMB : current));
      return;
    }
    const thumbWidthPct = Math.max(12, (clientWidth / scrollWidth) * 100);
    const maxScroll = Math.max(1, scrollWidth - clientWidth);
    const thumbOffsetPct =
      (scrollLeft / maxScroll) * Math.max(0, 100 - thumbWidthPct);
    setThumb({
      overflowing: true,
      thumbWidthPct,
      thumbOffsetPct,
    });
  }, []);

  // Observes container and table width changes so narrow-screen edge shadows stay accurate.
  useEffect(() => {
    updateScrollMetrics();
    const scrollNode = scrollRef.current;
    const tableNode = tableRef.current;
    if (!scrollNode || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updateScrollMetrics());
    observer.observe(scrollNode);
    if (tableNode) observer.observe(tableNode);
    return () => observer.disconnect();
  }, [updateScrollMetrics]);

  // Serializes table cells to GFM Markdown and copies them to the clipboard.
  const handleCopyMarkdown = useCallback(() => {
    const markdown = buildMarkdownTableText(
      extractRowsFromDomTable(tableRef.current),
    );
    if (markdown) void copyText(markdown);
  }, [copyText]);

  // Downloads table rows as a safe UTF-8 CSV file.
  const handleDownloadCsv = useCallback(() => {
    const csv = buildCsvTableText(extractRowsFromDomTable(tableRef.current));
    if (!csv || typeof URL === "undefined") return;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "table.csv";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, []);

  const copyLabel = copied
    ? t("markdown.copied")
    : t("markdown.copyTableMarkdown");
  const csvLabel = t("markdown.downloadCsv");
  const showLeftShadow = edgeShadow === "left" || edgeShadow === "both";
  const showRightShadow = edgeShadow === "right" || edgeShadow === "both";

  return (
    <div
      data-markdown-table=""
      className="group/table my-4 flex min-w-0 flex-col gap-1.5"
    >
      <div className="flex items-center justify-end gap-1 opacity-60 transition-opacity group-hover/table:opacity-100 focus-within:opacity-100">
        <MarkdownCopyIconButton
          copied={copied}
          label={copyLabel}
          onClick={handleCopyMarkdown}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={csvLabel}
                onClick={handleDownloadCsv}
                className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            <Download className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">{csvLabel}</span>
          </AppTooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("markdown.expandTable")}
                onClick={() => setFullscreenOpen(true)}
                className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            <Maximize2 className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="top">
            <span className="text-sm">{t("markdown.expandTable")}</span>
          </AppTooltipContent>
        </Tooltip>
      </div>

      <div className="relative w-full overflow-hidden rounded-xl border border-border bg-background">
        <ScrollableRegion
          ref={scrollRef}
          label={t("markdown.scrollableTable")}
          onScroll={updateScrollMetrics}
          className="pamu-scrollbar-hidden w-full overflow-x-auto overflow-y-visible rounded-xl"
        >
          <table
            ref={tableRef}
            className={cn(
              "w-max min-w-full border-separate border-spacing-0 text-base",
              className,
            )}
            {...props}
          >
            {children}
          </table>
        </ScrollableRegion>

        {showLeftShadow && (
          <div
            aria-hidden="true"
            data-table-edge-shadow="left"
            className="pamu-table-shadow-left pointer-events-none absolute inset-y-0 left-0 z-10 w-6 rounded-l-xl"
          />
        )}
        {showRightShadow && (
          <div
            aria-hidden="true"
            data-table-edge-shadow="right"
            className="pamu-table-shadow-right pointer-events-none absolute inset-y-0 right-0 z-10 w-6 rounded-r-xl"
          />
        )}
      </div>

      {thumb.overflowing && (
        <MarkdownTableScrollbar scrollRef={scrollRef} thumb={thumb} />
      )}

      <Dialog open={fullscreenOpen} onOpenChange={setFullscreenOpen}>
        <AppDialogContent className="flex max-h-[85dvh] max-w-[min(92vw,72rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(92vw,72rem)]">
          <AppDialogHeader
            flush
            className="flex-row items-center justify-between gap-3 py-3.5 pr-12"
          >
            <AppDialogTitle className="text-base font-medium">
              {t("markdown.tableTitle")}
            </AppDialogTitle>
            <div className="flex shrink-0 items-center gap-1">
              <MarkdownCopyIconButton
                copied={copied}
                label={copyLabel}
                onClick={handleCopyMarkdown}
              />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={csvLabel}
                      onClick={handleDownloadCsv}
                      className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                    />
                  }
                >
                  <Download className="size-3.5" />
                </TooltipTrigger>
                <AppTooltipContent side="top">
                  <span className="text-sm">{csvLabel}</span>
                </AppTooltipContent>
              </Tooltip>
            </div>
          </AppDialogHeader>
          <AppDialogBody
            aria-label={t("markdown.scrollableTable")}
            className="max-h-[72dvh] overflow-auto px-0 py-0 [scrollbar-gutter:auto]"
          >
            <table className="w-max min-w-full border-separate border-spacing-0 text-base [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-10 [&_thead_th]:bg-popover [&_th:first-child]:pl-5 [&_td:first-child]:pl-5 [&_th:last-child]:pr-5 [&_td:last-child]:pr-5">
              {children}
            </table>
          </AppDialogBody>
        </AppDialogContent>
      </Dialog>
    </div>
  );
}

// Renders a transparent GFM table header section.
export function MarkdownTableHead({
  className,
  node: _node,
  ...props
}: ComponentProps<"thead"> & MarkdownNodeProp) {
  return <thead className={cn("bg-transparent", className)} {...props} />;
}

// Renders a GFM table body section without Streamdown's conflicting default divide borders.
export function MarkdownTableBody({
  className,
  node: _node,
  ...props
}: ComponentProps<"tbody"> & MarkdownNodeProp) {
  return (
    <tbody className={cn("divide-y-0 bg-transparent", className)} {...props} />
  );
}

// Renders a GFM table row with subtle hover tint and clean bottom border termination.
export function MarkdownTableRow({
  className,
  node: _node,
  ...props
}: ComponentProps<"tr"> & MarkdownNodeProp) {
  return (
    <tr
      className={cn(
        "transition-colors hover:bg-hover/20 last:[&>td]:border-b-0",
        className,
      )}
      {...props}
    />
  );
}

// Renders a calm GFM table header cell.
export function MarkdownTableHeaderCell({
  className,
  node: _node,
  ...props
}: ComponentProps<"th"> & MarkdownNodeProp) {
  return (
    <th
      className={cn(
        "min-w-16 max-w-md border-b border-border bg-surface/40 px-3 py-2 text-left text-base font-medium whitespace-normal break-words text-muted-foreground [&>code:first-child]:ml-0 [&>[data-markdown-inline-file-link]:first-child]:ml-0",
        className,
      )}
      {...props}
    />
  );
}

// Renders a crisp GFM table body cell aligned cleanly to the top baseline.
export function MarkdownTableDataCell({
  className,
  node: _node,
  ...props
}: ComponentProps<"td"> & MarkdownNodeProp) {
  return (
    <td
      className={cn(
        "min-w-16 max-w-md border-b border-border px-3 py-2 align-top text-base whitespace-normal break-words text-foreground [&>code:first-child]:ml-0 [&>[data-markdown-inline-file-link]:first-child]:ml-0",
        className,
      )}
      {...props}
    />
  );
}
