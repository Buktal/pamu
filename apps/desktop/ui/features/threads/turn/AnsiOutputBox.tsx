/**
 * Bounded terminal output box rendering Rust `vte`-parsed structured `AnsiSpan` segments directly
 * as styled `<span>` elements with bottom-following while streaming and upward-scroll freeze.
 */
import type { AnsiSpan } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle } from "lucide-react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { ScrollFadeViewport } from "@/components/motion";
import { useStreamingAutoScroll } from "./useTurnWorkScroll";

// Builds inline CSS color overrides for one Rust-parsed `AnsiSpan`, or undefined when unstyled.
function spanInlineStyle(span: AnsiSpan): CSSProperties | undefined {
  if (!span.fg && !span.bg) return undefined;
  return {
    ...(span.fg ? { color: span.fg } : {}),
    ...(span.bg ? { backgroundColor: span.bg } : {}),
  };
}

// Builds semantic typography classes for one Rust-parsed `AnsiSpan`.
function spanDecorationClass(span: AnsiSpan): string | undefined {
  if (
    !span.bold &&
    !span.dim &&
    !span.italic &&
    !span.underline &&
    !span.strikethrough
  ) {
    return undefined;
  }
  return cn(
    span.bold && "font-semibold",
    span.dim && "opacity-70",
    span.italic && "italic",
    span.underline && "underline",
    span.strikethrough && "line-through",
  );
}

interface AnsiOutputBoxProps {
  text: string;
  spans?: readonly AnsiSpan[];
  streaming: boolean;
  truncated: boolean;
  variant?: "card" | "inline";
  maxHeightClassName?: string;
  className?: string;
}

// Renders Rust-parsed `AnsiSpan` segments inside a bounded scroll viewport with upward-scroll freeze.
export function AnsiOutputBox({
  text,
  spans,
  streaming,
  truncated,
  variant = "card",
  maxHeightClassName = "max-h-[5lh]",
  className,
}: AnsiOutputBoxProps) {
  const { t } = useTranslation();
  const { scrollRef, handleScroll, handleWheel } =
    useStreamingAutoScroll<HTMLElement>(
      streaming,
      spans && spans.length > 0 ? spans : text,
      true,
    );

  const renderedSpans = (() => {
    if (!spans || spans.length === 0) return null;
    let offset = 0;
    return spans.map((span) => {
      const start = offset;
      offset += span.text.length;
      return (
        <span
          key={start}
          style={spanInlineStyle(span)}
          className={spanDecorationClass(span)}
        >
          {span.text}
        </span>
      );
    });
  })();

  if (variant === "inline") {
    return (
      <div data-testid="ansi-output-box" className={cn("min-w-0", className)}>
        {truncated && (
          <div
            data-testid="ansi-output-truncated"
            className="mb-1.5 flex items-center gap-1.5 text-xs text-subtle-foreground"
          >
            <AlertTriangle className="size-3 shrink-0 text-warning-surface-foreground" />
            <span>{t("thread.toolOutputTruncatedNotice")}</span>
          </div>
        )}
        <ScrollFadeViewport
          ref={(node) => {
            scrollRef.current = node;
          }}
          onWheel={handleWheel}
          onScroll={handleScroll}
          data-testid="ansi-output-viewport"
          className={cn(maxHeightClassName, "min-w-0 max-w-full")}
        >
          <pre className="pamu-terminal-body m-0 font-mono whitespace-pre-wrap wrap-break-word text-muted-foreground">
            {renderedSpans ?? text}
          </pre>
        </ScrollFadeViewport>
      </div>
    );
  }

  return (
    <div
      data-testid="ansi-output-box"
      className={cn(
        "overflow-hidden rounded-lg border border-border-subtle bg-terminal-background",
        className,
      )}
    >
      {truncated && (
        <div
          data-testid="ansi-output-truncated"
          className="flex items-center gap-1.5 border-b border-border-subtle bg-warning-surface px-2.5 py-1 text-xs text-warning-surface-foreground"
        >
          <AlertTriangle className="size-3 shrink-0 text-warning-surface-foreground" />
          <span>{t("thread.toolOutputTruncatedNotice")}</span>
        </div>
      )}
      <pre
        ref={(node) => {
          scrollRef.current = node;
        }}
        onWheel={handleWheel}
        onScroll={handleScroll}
        data-testid="ansi-output-viewport"
        className={cn(
          "pamu-terminal-body m-0 overflow-y-auto px-3 py-2 font-mono whitespace-pre-wrap wrap-break-word text-terminal-foreground",
          maxHeightClassName,
        )}
      >
        {renderedSpans ?? text}
      </pre>
    </div>
  );
}
