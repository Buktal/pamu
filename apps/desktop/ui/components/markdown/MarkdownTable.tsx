/**
 * GFM table card with narrow-viewport horizontal scroll, dynamic left/right edge shadows,
 * and one-click Copy Markdown action.
 */
import type { ComponentProps } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";
import { MarkdownCopyIconButton } from "./MarkdownCopyIconButton";
import {
  buildMarkdownTableText,
  computeHorizontalEdgeShadow,
  type HorizontalEdgeShadowState,
} from "./markdownTableUtils";

type MarkdownNodeProp = { node?: unknown };

// Extracts normalized text rows from a rendered HTML table element for Markdown clipboard export.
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

// Renders a rounded GFM table container with horizontal scroll shadows and Copy Markdown control.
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
  const [copied, copyText] = useCopyFeedback();

  // Recalculates left/right overflow shadow visibility from current scroll container geometry.
  const updateEdgeShadow = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const next = computeHorizontalEdgeShadow({
      scrollLeft: node.scrollLeft,
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
    });
    setEdgeShadow((current) => (current === next ? current : next));
  }, []);

  // Observes container and table width changes so narrow-screen edge shadows stay accurate.
  useEffect(() => {
    updateEdgeShadow();
    const scrollNode = scrollRef.current;
    const tableNode = tableRef.current;
    if (!scrollNode || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updateEdgeShadow());
    observer.observe(scrollNode);
    if (tableNode) observer.observe(tableNode);
    return () => observer.disconnect();
  }, [updateEdgeShadow]);

  // Serializes table cells to GFM Markdown and copies them to the clipboard.
  const handleCopyMarkdown = useCallback(() => {
    const markdown = buildMarkdownTableText(
      extractRowsFromDomTable(tableRef.current),
    );
    if (markdown) void copyText(markdown);
  }, [copyText]);

  const copyLabel = copied
    ? t("markdown.copied")
    : t("markdown.copyTableMarkdown");
  const showLeftShadow = edgeShadow === "left" || edgeShadow === "both";
  const showRightShadow = edgeShadow === "right" || edgeShadow === "both";

  return (
    <div data-markdown-table="" className="my-3 flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center justify-end gap-1">
        <MarkdownCopyIconButton
          copied={copied}
          label={copyLabel}
          onClick={handleCopyMarkdown}
        />
      </div>

      <div className="relative w-full overflow-hidden rounded-xl border border-border bg-background">
        <div
          ref={scrollRef}
          onScroll={updateEdgeShadow}
          className="w-full overflow-x-auto overflow-y-visible"
        >
          <table
            ref={tableRef}
            className={cn(
              "w-max min-w-full border-separate border-spacing-0 text-ui-control",
              className,
            )}
            {...props}
          >
            {children}
          </table>
        </div>

        {showLeftShadow && (
          <div
            aria-hidden="true"
            data-table-edge-shadow="left"
            className="pamu-table-shadow-left pointer-events-none absolute inset-y-0 left-0 z-10 w-5 rounded-l-xl"
          />
        )}
        {showRightShadow && (
          <div
            aria-hidden="true"
            data-table-edge-shadow="right"
            className="pamu-table-shadow-right pointer-events-none absolute inset-y-0 right-0 z-10 w-5 rounded-r-xl"
          />
        )}
      </div>
    </div>
  );
}

// Renders a GFM table header section.
export function MarkdownTableHead({
  className,
  node: _node,
  ...props
}: ComponentProps<"thead"> & MarkdownNodeProp) {
  return <thead className={cn("bg-surface", className)} {...props} />;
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
        "transition-colors hover:bg-surface last:[&>td]:border-b-0",
        className,
      )}
      {...props}
    />
  );
}

// Renders a muted GFM table header cell.
export function MarkdownTableHeaderCell({
  className,
  node: _node,
  ...props
}: ComponentProps<"th"> & MarkdownNodeProp) {
  return (
    <th
      className={cn(
        "min-w-20 max-w-md border-b border-border px-3 py-2 text-left text-ui-sm font-medium whitespace-normal break-words text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a calm GFM table body cell aligned cleanly to the top baseline.
export function MarkdownTableDataCell({
  className,
  node: _node,
  ...props
}: ComponentProps<"td"> & MarkdownNodeProp) {
  return (
    <td
      className={cn(
        "min-w-20 max-w-md border-b border-border-subtle px-3 py-2 align-top text-ui-control whitespace-normal break-words text-foreground",
        className,
      )}
      {...props}
    />
  );
}
