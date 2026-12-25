/**
 * Bounded terminal output box rendering Rust `vte`-parsed structured `AnsiSpan` segments directly
 * as styled `<span>` elements with bottom-following while streaming and upward-scroll freeze.
 */
import type { AnsiSpan } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle } from "lucide-react";
import { type CSSProperties, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  computeNextAnchorOnScroll,
  type ScrollMetrics,
} from "@/features/threads/timeline/scrollAnchor";

export interface AnsiScrollFollowState {
  following: boolean;
  lastScrollTop: number;
}

export type AnsiScrollMetrics = ScrollMetrics;

/** Bottom tolerance in CSS pixels for treating an ANSI output container as scrolled to bottom. */
export const ANSI_BOTTOM_THRESHOLD_PX = 16;

// Computes the next bottom-following state for an ANSI output box using the shared stick-to-bottom anchor rule.
export function computeAnsiScrollFollow(
  previous: AnsiScrollFollowState,
  metrics: AnsiScrollMetrics,
): AnsiScrollFollowState {
  const next = computeNextAnchorOnScroll(
    {
      pinnedToBottom: previous.following,
      scrollTop: previous.lastScrollTop,
    },
    metrics,
    null,
    ANSI_BOTTOM_THRESHOLD_PX,
  );
  return {
    following: next.pinnedToBottom,
    lastScrollTop: next.scrollTop,
  };
}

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
  className?: string;
}

// Renders Rust-parsed `AnsiSpan` segments inside a bounded 5lh scroll viewport with upward-scroll freeze.
export function AnsiOutputBox({
  text,
  spans,
  streaming,
  truncated,
  className,
}: AnsiOutputBoxProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLPreElement | null>(null);
  const followRef = useRef<AnsiScrollFollowState>({
    following: true,
    lastScrollTop: 0,
  });

  // Auto-scrolls to the live tail on incoming output chunks only while bottom-following is active.
  useLayoutEffect(() => {
    void text;
    void spans;
    const node = scrollRef.current;
    if (!node || !followRef.current.following) return;
    if (!streaming && followRef.current.lastScrollTop > 0) return;
    node.scrollTop = node.scrollHeight;
    followRef.current = {
      following: true,
      lastScrollTop: node.scrollTop,
    };
  }, [spans, streaming, text]);

  // Immediately freezes bottom-following on upward wheel gestures so streaming deltas never snap back.
  const handleWheel = (event: React.WheelEvent<HTMLPreElement>) => {
    if (event.deltaY < 0 && followRef.current.following) {
      const node = scrollRef.current;
      followRef.current = {
        following: false,
        lastScrollTop: node?.scrollTop ?? followRef.current.lastScrollTop,
      };
    }
  };

  // Updates follow state on manual scroll, freezing on upward scroll and resuming when returning to bottom.
  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    followRef.current = computeAnsiScrollFollow(followRef.current, {
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
    });
  };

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
        ref={scrollRef}
        onWheel={handleWheel}
        onScroll={handleScroll}
        data-testid="ansi-output-viewport"
        className="pamu-terminal-body m-0 max-h-[5lh] overflow-y-auto px-3 py-2 font-mono whitespace-pre-wrap break-words text-terminal-foreground"
      >
        {renderedSpans ?? text}
      </pre>
    </div>
  );
}
