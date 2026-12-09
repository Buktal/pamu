/**
 * Compact SwitchStrip docked above the composer tray while a same-thread
 * provider instance switch is staged. Displays source -> target routing, deterministic context
 * handoff strategy, carry-context toggle, active-subagent warning, and zero-cost Undo action.
 */

import { AlertTriangle, ArrowRight, RotateCcw, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { PendingProviderSwitchDraft } from "./providerSwitchStore";

export interface SwitchStripProps {
  sourceLabel: string;
  draft: PendingProviderSwitchDraft;
  onToggleCarryContext: (nextCarry: boolean) => void;
  onUndo: () => void;
}

// Renders the staged provider switch strip above the composer tray before the user sends.
export function SwitchStrip({
  sourceLabel,
  draft,
  onToggleCarryContext,
  onUndo,
}: SwitchStripProps) {
  const { t } = useTranslation();
  const preview = draft.preview;

  let strategyHint: string;
  if (draft.loadingPreview && !preview) {
    strategyHint = t("providerSwitch.stripLoadingPreview");
  } else if (preview?.sameContinuationIdentity) {
    strategyHint = t("providerSwitch.stripSameIdentityHint");
  } else if (!draft.carryContext || preview?.strategy === "fresh_start") {
    strategyHint = t("providerSwitch.stripFreshStartHint");
  } else if (preview?.strategy === "delta_since_last_seen") {
    strategyHint = t("providerSwitch.stripDeltaHint", {
      count: preview.estimatedCarriedTurns,
    });
  } else if (preview && preview.estimatedOmittedTurns > 0) {
    strategyHint = t("providerSwitch.stripFullSummaryOmittedHint", {
      count: preview.estimatedCarriedTurns,
      omitted: preview.estimatedOmittedTurns,
    });
  } else {
    strategyHint = t("providerSwitch.stripFullSummaryHint", {
      count: preview?.estimatedCarriedTurns ?? 0,
    });
  }

  const showCarryToggle = !preview?.sameContinuationIdentity;

  return (
    <div
      data-testid="provider-switch-strip"
      className="mx-auto mb-2 flex w-full max-w-3xl flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5 text-ui-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-ui-sm font-medium text-foreground">
          <Sparkles className="size-3.5 shrink-0 text-info" />
          <span className="truncate text-muted-foreground">{sourceLabel}</span>
          <ArrowRight className="size-3 shrink-0 text-subtle-foreground" />
          <span className="truncate text-foreground">
            {draft.targetDisplayName}
          </span>
          {draft.targetModelId && (
            <span className="truncate rounded-md bg-panel px-1.5 py-0.5 font-mono text-ui-xs font-normal text-muted-foreground">
              {draft.targetModelId}
            </span>
          )}
          {draft.loadingPreview && <Spinner className="size-3 shrink-0" />}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {showCarryToggle && (
            <Button
              type="button"
              size="xs"
              variant={draft.carryContext ? "secondary" : "outline"}
              data-testid="switch-strip-carry-toggle"
              aria-pressed={draft.carryContext}
              disabled={draft.committing}
              onClick={() => onToggleCarryContext(!draft.carryContext)}
              className={cn(
                "text-ui-xs",
                draft.carryContext
                  ? "text-foreground"
                  : "text-muted-foreground",
              )}
            >
              {draft.carryContext
                ? t("providerSwitch.stripCarryContextOn")
                : t("providerSwitch.stripCarryContextOff")}
            </Button>
          )}
          {!draft.isRepairMode && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="switch-strip-undo"
              disabled={draft.committing}
              onClick={onUndo}
              className="gap-1 text-ui-xs text-muted-foreground hover:text-foreground"
            >
              <RotateCcw className="size-3" />
              <span>{t("providerSwitch.stripUndo")}</span>
            </Button>
          )}
        </div>
      </div>

      <p
        data-testid="switch-strip-hint"
        className="text-ui-xs text-muted-foreground"
      >
        {strategyHint}
      </p>

      {preview && preview.activeSubagentCount > 0 && (
        <div
          data-testid="switch-strip-subagent-warning"
          className="flex items-center gap-1.5 rounded-lg bg-warning-surface px-2.5 py-1.5 text-ui-xs text-warning-surface-foreground"
        >
          <AlertTriangle className="size-3.5 shrink-0 text-warning" />
          <span>
            {t("providerSwitch.stripActiveSubagentsWarning", {
              count: preview.activeSubagentCount,
            })}
          </span>
        </div>
      )}

      {(draft.previewError || draft.commitError) && (
        <div
          data-testid="switch-strip-error"
          className="text-ui-xs text-destructive"
        >
          {draft.commitError ?? draft.previewError}
        </div>
      )}
    </div>
  );
}
