/**
 * Compact floating in-terminal search bar triggered via `Ctrl/Cmd+F` or pane toolbar.
 * Enforces CJK IME composition safety, case-sensitivity & regular-expression toggles,
 * clear control, live match counting, and wrap-around `Enter` / `Shift+Enter` navigation.
 */

import { cn } from "cn";
import {
  CaseSensitive,
  ChevronDown,
  ChevronUp,
  CircleX,
  Regex,
  Search,
  X,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { createImeCompositionGuard, isSubmitEnterBlocked } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";

export interface TerminalSearchBarProps {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
  resultIndex: number;
  resultCount: number;
  focusNonce: number;
  onQueryChange: (nextQuery: string) => void;
  onCompositionChange?: (composing: boolean) => void;
  onToggleCaseSensitive: () => void;
  onToggleRegex: () => void;
  onClear: () => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

// Validates whether `query` compiles cleanly as a RegExp when regex mode is enabled.
export function isValidTerminalSearchRegex(
  query: string,
  regex: boolean,
): boolean {
  if (!regex || query.length === 0) return true;
  try {
    new RegExp(query);
    return true;
  } catch {
    return false;
  }
}

// Floating top-right terminal search bar driving `@xterm/addon-search` navigation and options.
export function TerminalSearchBar({
  query,
  caseSensitive,
  regex,
  resultIndex,
  resultCount,
  focusNonce,
  onQueryChange,
  onCompositionChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onClear,
  onNext,
  onPrev,
  onClose,
}: TerminalSearchBarProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imeGuardRef = useRef(createImeCompositionGuard());
  const hasQuery = query.length > 0;
  const regexValid = isValidTerminalSearchRegex(query, regex);
  const hasMatches = regexValid && resultCount > 0;

  // Focuses and selects the input whenever the search bar opens or Mod+F is pressed again.
  useEffect(() => {
    if (focusNonce <= 0) return;
    const node = inputRef.current;
    if (!node) return;
    node.focus();
    node.select();
  }, [focusNonce]);

  // Handles Enter/Shift+Enter stepping and Escape dismissal while yielding cleanly to CJK IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Escape") {
      if (imeGuardRef.current.isComposingOrRecentlyEnded()) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      if (isSubmitEnterBlocked(event.nativeEvent, imeGuardRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!hasQuery || !regexValid) return;
      if (event.shiftKey) {
        onPrev();
      } else {
        onNext();
      }
    }
  };

  let statusLabel = "";
  if (hasQuery) {
    if (!regexValid) {
      statusLabel = t("terminal.searchInvalidRegex");
    } else if (hasMatches) {
      statusLabel =
        resultIndex >= 0
          ? `${resultIndex + 1} / ${resultCount}`
          : `${resultCount}`;
    } else {
      statusLabel = t("terminal.searchNoMatches");
    }
  }

  return (
    <search
      data-testid="terminal-search-bar"
      aria-label={t("terminal.searchLabel")}
      className="flex max-w-full items-center gap-0.5 overflow-hidden rounded-xl border border-border bg-popover px-2 py-1 text-popover-foreground shadow-md focus-within:border-border-hover focus-within:ring-2 focus-within:ring-ring/50"
    >
      <Search className="size-3.5 shrink-0 text-subtle-foreground" />
      <Input
        ref={inputRef}
        type="text"
        data-testid="terminal-search-input"
        value={query}
        onCompositionStart={() => {
          imeGuardRef.current.onCompositionStart();
          onCompositionChange?.(true);
        }}
        onCompositionEnd={(event) => {
          imeGuardRef.current.onCompositionEnd();
          onQueryChange(event.currentTarget.value);
          onCompositionChange?.(false);
        }}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t("terminal.searchPlaceholder")}
        aria-label={t("terminal.searchLabel")}
        aria-invalid={hasQuery && !regexValid}
        className="h-7 w-28 min-w-16 flex-1 border-0 bg-transparent px-0.5 text-sm text-foreground shadow-none placeholder:text-subtle-foreground focus-visible:ring-0 sm:w-44 dark:bg-transparent"
      />

      {hasQuery && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="terminal-search-clear"
          aria-label={t("terminal.searchClear")}
          onClick={() => {
            onClear();
            inputRef.current?.focus();
          }}
          className="shrink-0 text-muted-foreground hover:text-foreground"
        >
          <CircleX />
        </Button>
      )}

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="terminal-search-case"
              aria-pressed={caseSensitive}
              aria-label={t("terminal.searchCaseSensitive")}
              onClick={onToggleCaseSensitive}
              className={cn(
                "shrink-0",
                caseSensitive
                  ? "bg-selected text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            />
          }
        >
          <CaseSensitive />
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{t("terminal.searchCaseSensitive")}</span>
        </AppTooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="terminal-search-regex"
              aria-pressed={regex}
              aria-label={t("terminal.searchRegex")}
              onClick={onToggleRegex}
              className={cn(
                "shrink-0",
                regex
                  ? "bg-selected text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            />
          }
        >
          <Regex />
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{t("terminal.searchRegex")}</span>
        </AppTooltipContent>
      </Tooltip>

      {hasQuery && (
        <span
          data-testid="terminal-search-count"
          aria-live="polite"
          className={cn(
            "min-w-10 shrink-0 px-0.5 text-right font-mono text-xs tabular-nums",
            !regexValid
              ? "text-destructive-surface-foreground"
              : !hasMatches
                ? "text-warning-surface-foreground"
                : "text-muted-foreground",
          )}
        >
          {statusLabel}
        </span>
      )}

      <Separator orientation="vertical" className="h-4 bg-border-subtle" />

      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="terminal-search-prev"
        disabled={!hasQuery || !regexValid}
        aria-label={t("terminal.searchPrev")}
        onClick={onPrev}
        className="text-muted-foreground hover:text-foreground"
      >
        <ChevronUp />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="terminal-search-next"
        disabled={!hasQuery || !regexValid}
        aria-label={t("terminal.searchNext")}
        onClick={onNext}
        className="text-muted-foreground hover:text-foreground"
      >
        <ChevronDown />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="terminal-search-close"
        aria-label={t("terminal.searchClose")}
        onClick={onClose}
        className="text-muted-foreground hover:text-foreground"
      >
        <X />
      </Button>
    </search>
  );
}
