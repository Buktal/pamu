/**
 * Compact floating in-terminal search bar triggered via `Ctrl/Cmd+F` or pane toolbar.
 * Enforces CJK IME composition safety, case-sensitivity & regular-expression toggles,
 * clear control, live match counting, and wrap-around `Enter` / `Shift+Enter` navigation.
 */

import { cn } from "cn";
import { CaseSensitive, CircleX, Regex } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { FloatingSearchBar } from "@/components/floating-search-bar";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";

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
  const hasQuery = query.length > 0;
  const regexValid = isValidTerminalSearchRegex(query, regex);
  const hasMatches = regexValid && resultCount > 0;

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
    <FloatingSearchBar
      query={query}
      focusNonce={focusNonce}
      canStep={hasQuery && regexValid}
      stopEnterPropagation={true}
      ariaLabel={t("terminal.searchLabel")}
      placeholder={t("terminal.searchPlaceholder")}
      prevLabel={t("terminal.searchPrev")}
      nextLabel={t("terminal.searchNext")}
      closeLabel={t("terminal.searchClose")}
      inputRef={inputRef}
      inputInvalid={hasQuery && !regexValid}
      testIdPrefix="terminal-search"
      className="max-w-full overflow-hidden"
      rowClassName="min-w-0 gap-0.5 px-2 py-1"
      inputClassName="w-28 min-w-16 flex-1 px-0.5 sm:w-44"
      onQueryChange={onQueryChange}
      onCompositionChange={onCompositionChange}
      onNext={onNext}
      onPrev={onPrev}
      onClose={onClose}
    >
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
    </FloatingSearchBar>
  );
}
