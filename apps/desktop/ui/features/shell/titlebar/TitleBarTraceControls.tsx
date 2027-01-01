/**
 * Mode-aware Call Trace controls rendered inside `TitleBar` when `stageMode === "trace"`.
 * Hosts the CJK-IME-safe step search input, Anomalies filter toggle, and manual trace refresh trigger.
 */

import { cn } from "cn";
import { AlertTriangle, RefreshCw, Search, X } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  createImeCompositionGuard,
  handleImeSafeSearchEscape,
  type ImeCompositionGuard,
} from "@/lib/ime";

export interface TitleBarTraceControlsConfig {
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchCompositionChange?: (composing: boolean, value: string) => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onlyAnomalies: boolean;
  anomalyCount: number;
  onToggleAnomalies: () => void;
  loading?: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}

// Renders compact inline trace search, Anomalies filter, and Refresh controls for the 48px TitleBar.
export function TitleBarTraceControls({
  searchQuery,
  onSearchQueryChange,
  onSearchCompositionChange,
  searchInputRef,
  onlyAnomalies,
  anomalyCount,
  onToggleAnomalies,
  loading = false,
  refreshing,
  onRefresh,
}: TitleBarTraceControlsConfig) {
  const { t } = useTranslation();
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const effectiveInputRef = searchInputRef ?? localInputRef;

  return (
    <div
      data-testid="titlebar-trace-controls"
      className="flex min-w-0 shrink items-center gap-1.5"
    >
      <AppInputGroup className="h-7 w-36 rounded-md @[760px]/titlebar:w-44 @[960px]/titlebar:w-52">
        <InputGroupAddon align="inline-start">
          <Search className="size-3.5 text-subtle-foreground" />
        </InputGroupAddon>
        <AppInputGroupInput
          ref={effectiveInputRef}
          type="text"
          role="searchbox"
          data-testid="trace-search-input"
          value={searchQuery}
          spellCheck={false}
          autoComplete="off"
          aria-label={t("trace.searchLabel")}
          placeholder={t("trace.searchPlaceholder")}
          onChange={(event) => onSearchQueryChange(event.target.value)}
          onCompositionStart={(event) => {
            imeGuardRef.current.onCompositionStart();
            onSearchCompositionChange?.(true, event.currentTarget.value);
          }}
          onCompositionEnd={(event) => {
            imeGuardRef.current.onCompositionEnd();
            onSearchCompositionChange?.(false, event.currentTarget.value);
          }}
          onKeyDown={(event) =>
            handleImeSafeSearchEscape(
              event,
              searchQuery,
              () => onSearchQueryChange(""),
              imeGuardRef.current,
            )
          }
          className="text-sm"
        />
        {searchQuery.length > 0 && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label={t("trace.clearSearch")}
              onClick={() => {
                onSearchCompositionChange?.(false, "");
                onSearchQueryChange("");
                effectiveInputRef.current?.focus();
              }}
              className="text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <X className="size-3" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </AppInputGroup>

      <Button
        type="button"
        variant={onlyAnomalies ? "secondary" : "outline"}
        size="default"
        data-testid="trace-anomalies-toggle"
        aria-pressed={onlyAnomalies}
        onClick={onToggleAnomalies}
        className={cn(
          "h-7 shrink-0 gap-1.5 px-2",
          anomalyCount > 0 &&
            !onlyAnomalies &&
            "border-destructive/30 bg-destructive-surface text-destructive-surface-foreground hover:bg-destructive-surface",
        )}
      >
        <AlertTriangle
          className={cn(
            "size-3.5 shrink-0",
            anomalyCount > 0 || onlyAnomalies
              ? "text-destructive-surface-foreground"
              : "text-muted-foreground",
          )}
        />
        <span className="@max-[560px]/titlebar:hidden">
          {t("trace.anomaliesOnly")}
        </span>
        {anomalyCount > 0 && (
          <span className="font-mono text-xs tabular-nums text-destructive-surface-foreground">
            {anomalyCount}
          </span>
        )}
      </Button>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-md"
              data-testid="trace-refresh"
              aria-label={t("trace.refresh")}
              disabled={loading || refreshing}
              onClick={onRefresh}
              className="shrink-0 text-muted-foreground hover:bg-hover hover:text-foreground"
            />
          }
        >
          <RefreshCw
            className={cn(
              "size-3.5",
              refreshing && "animate-spin motion-reduce:animate-none",
            )}
          />
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{t("trace.refresh")}</span>
        </AppTooltipContent>
      </Tooltip>
    </div>
  );
}
