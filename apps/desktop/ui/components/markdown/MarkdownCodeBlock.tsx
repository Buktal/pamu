/**
 * Markdown fenced code block with stable streaming monospace rendering,
 * seamless Shiki 4 dual-theme highlighting on completion without clearing active text selection,
 * line-wrap toggle, and single-trailing-newline-trimmed clipboard copy.
 */

import { cn } from "cn";
import { WrapText } from "lucide-react";
import { Fragment, type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppTooltipContent } from "@/components/Overlays";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { MarkdownCopyIconButton } from "./MarkdownCopyIconButton";
import { trimTrailingSingleNewline } from "./markdownSafety";
import {
  type CodeThemeMode,
  getCachedCodeTokens,
  type HighlightedCodeResult,
  highlightCodeToTokens,
  normalizeCodeLanguage,
} from "./shikiHighlighter";

interface MarkdownCodeBlockProps {
  code: string;
  language?: string;
  isIncomplete?: boolean;
  themeMode: CodeThemeMode;
}

const SHIKI_FONT_ITALIC = 1;
const SHIKI_FONT_BOLD = 2;
const SHIKI_FONT_UNDERLINE = 4;

// Reports whether the user currently holds a non-collapsed text selection inside container.
function isSelectionInsideNode(container: HTMLElement | null): boolean {
  if (!container || typeof window === "undefined") return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }
  const anchorInside =
    selection.anchorNode !== null && container.contains(selection.anchorNode);
  const focusInside =
    selection.focusNode !== null && container.contains(selection.focusNode);
  return anchorInside || focusInside;
}

interface BoundHighlightEntry {
  code: string;
  language: string;
  themeMode: CodeThemeMode;
  result: HighlightedCodeResult;
}

// Checks whether a cached highlight entry matches the current code, language, and theme.
function matchesHighlightTarget(
  entry: BoundHighlightEntry | null,
  code: string,
  language: string,
  themeMode: CodeThemeMode,
): entry is BoundHighlightEntry {
  return (
    entry !== null &&
    entry.code === code &&
    entry.language === language &&
    entry.themeMode === themeMode
  );
}

// Loads Shiki tokens on demand and defers committing them while the user is selecting inside preRef.
function useSelectionSafeHighlight(
  code: string,
  language: string,
  themeMode: CodeThemeMode,
  enabled: boolean,
  preRef: RefObject<HTMLPreElement | null>,
): HighlightedCodeResult | null {
  const [highlighted, setHighlighted] = useState<BoundHighlightEntry | null>(
    () => {
      if (!enabled) return null;
      const cached = getCachedCodeTokens(code, language, themeMode);
      return cached ? { code, language, themeMode, result: cached } : null;
    },
  );
  const pendingRef = useRef<BoundHighlightEntry | null>(null);
  const targetRef = useRef({ code, language, themeMode, enabled });
  targetRef.current = { code, language, themeMode, enabled };

  useEffect(() => {
    if (!enabled) {
      pendingRef.current = null;
      setHighlighted(null);
      return;
    }

    const commitTokens = (result: HighlightedCodeResult | null) => {
      if (!result) {
        pendingRef.current = null;
        setHighlighted(null);
        return;
      }
      const entry: BoundHighlightEntry = {
        code,
        language,
        themeMode,
        result,
      };
      if (isSelectionInsideNode(preRef.current)) {
        pendingRef.current = entry;
        return;
      }
      pendingRef.current = null;
      setHighlighted(entry);
    };

    const cached = getCachedCodeTokens(code, language, themeMode);
    if (cached) {
      commitTokens(cached);
      return;
    }

    let cancelled = false;
    void highlightCodeToTokens(code, language, themeMode).then((result) => {
      if (!cancelled) commitTokens(result);
    });
    return () => {
      cancelled = true;
    };
  }, [code, enabled, language, preRef, themeMode]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const flushWhenUnselected = () => {
      const pending = pendingRef.current;
      if (!pending || isSelectionInsideNode(preRef.current)) return;
      pendingRef.current = null;
      const current = targetRef.current;
      if (
        current.enabled &&
        matchesHighlightTarget(
          pending,
          current.code,
          current.language,
          current.themeMode,
        )
      ) {
        setHighlighted(pending);
      }
    };
    document.addEventListener("selectionchange", flushWhenUnselected);
    return () => {
      document.removeEventListener("selectionchange", flushWhenUnselected);
    };
  }, [preRef]);

  if (!enabled) return null;
  if (matchesHighlightTarget(highlighted, code, language, themeMode)) {
    return highlighted.result;
  }
  return getCachedCodeTokens(code, language, themeMode);
}

// Renders tokenized Shiki lines as inline spans separated by exact '\n' characters so manual copy matches plain text.
function MarkdownHighlightedCode({
  result,
}: {
  result: HighlightedCodeResult;
}) {
  return (
    <>
      {result.lines.map((line) => {
        const isLastLine = line.lineNumber === result.lines.length;
        return (
          <Fragment key={`line-${line.lineNumber}`}>
            {line.tokens.map((token) => {
              const styleFlag = token.fontStyle ?? 0;
              return (
                <span
                  key={`tok-${line.lineNumber}-${token.offset}`}
                  style={token.color ? { color: token.color } : undefined}
                  className={cn(
                    (styleFlag & SHIKI_FONT_ITALIC) !== 0 && "italic",
                    (styleFlag & SHIKI_FONT_BOLD) !== 0 && "font-semibold",
                    (styleFlag & SHIKI_FONT_UNDERLINE) !== 0 && "underline",
                  )}
                >
                  {token.content}
                </span>
              );
            })}
            {isLastLine ? null : "\n"}
          </Fragment>
        );
      })}
    </>
  );
}

// Renders a fenced Markdown code block with header controls and deferred selection-safe Shiki highlighting.
export function MarkdownCodeBlock({
  code,
  language,
  isIncomplete = false,
  themeMode,
}: MarkdownCodeBlockProps) {
  const { t } = useTranslation();
  const normalizedCode = trimTrailingSingleNewline(code);
  const normalizedLanguage = normalizeCodeLanguage(language);
  const highlightEnabled = !isIncomplete && normalizedLanguage !== "text";

  const [wrapped, setWrapped] = useState(false);
  const [copied, copyText] = useCopyFeedback();
  const preRef = useRef<HTMLPreElement | null>(null);
  const highlighted = useSelectionSafeHighlight(
    normalizedCode,
    normalizedLanguage,
    themeMode,
    highlightEnabled,
    preRef,
  );

  const wrapLabel = wrapped
    ? t("markdown.codeDisableWrap")
    : t("markdown.codeEnableWrap");
  const copyLabel = copied ? t("markdown.copied") : t("markdown.copyCode");

  return (
    <div
      data-markdown-code-block=""
      data-language={normalizedLanguage}
      data-incomplete={isIncomplete ? "true" : "false"}
      data-highlighted={highlighted ? "true" : "false"}
      className="my-4 overflow-hidden rounded-xl border border-border bg-card text-foreground"
    >
      <div
        data-markdown-code-chrome=""
        className="flex items-center justify-between gap-2 px-3 py-2 text-base text-muted-foreground"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 select-none">
          <WorkspaceFileIcon
            name={`snippet.${normalizedLanguage}`}
            kind="file"
            className="size-4 shrink-0"
          />
          <span className="truncate font-mono text-sm lowercase">
            {normalizedLanguage}
          </span>
        </span>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={wrapLabel}
                  aria-pressed={wrapped}
                  onClick={() => setWrapped((current) => !current)}
                  className={cn(
                    "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    wrapped && "bg-selected text-foreground",
                  )}
                />
              }
            >
              <WrapText className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">{wrapLabel}</span>
            </AppTooltipContent>
          </Tooltip>

          <MarkdownCopyIconButton
            copied={copied}
            label={copyLabel}
            onClick={() => void copyText(normalizedCode)}
          />
        </div>
      </div>

      <pre
        ref={preRef}
        className={cn(
          "pamu-code-body m-0 px-3.5 py-3 font-mono text-foreground",
          wrapped
            ? "overflow-x-hidden whitespace-pre-wrap break-words"
            : "overflow-x-auto whitespace-pre",
        )}
      >
        <code className="block min-w-0 font-mono">
          {highlighted ? (
            <MarkdownHighlightedCode result={highlighted} />
          ) : (
            normalizedCode
          )}
        </code>
      </pre>
    </div>
  );
}
