/**
 * Compact single-line SwitchStrip docked above the composer tray while a same-thread
 * provider instance switch is staged. Displays target avatar, source -> target route,
 * concise plain-language context handoff hint, carry-context toggle, and Undo action.
 */

import { AlertCircle, ArrowRight, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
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
  } else if (preview?.strategy === "delta_resume") {
    if (preview.estimatedOmittedTurns > 0) {
      strategyHint = t("providerSwitch.stripDeltaResumeOmittedHint", {
        count: preview.estimatedCarriedTurns,
        omitted: preview.estimatedOmittedTurns,
      });
    } else if (preview.estimatedCarriedTurns === 0) {
      strategyHint = t("providerSwitch.stripDeltaResumeDirectHint");
    } else {
      strategyHint = t("providerSwitch.stripDeltaResumeHint", {
        count: preview.estimatedCarriedTurns,
      });
    }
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
      className="mx-auto mb-2 flex w-full max-w-4xl flex-col gap-1 rounded-xl border border-border-subtle bg-surface px-3 py-1.5"
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          <AgentAvatar
            color={draft.targetAccentColor ?? undefined}
            providerKind={draft.targetProviderKind}
            motionPaused
            className="size-4 shrink-0"
          />
          <span className="max-w-36 shrink truncate text-muted-foreground">
            {sourceLabel}
          </span>
          <ArrowRight className="size-3 shrink-0 text-subtle-foreground" />
          <span className="max-w-36 shrink truncate font-medium text-foreground">
            {draft.targetDisplayName}
          </span>
          {draft.targetModelId && (
            <span className="max-w-40 shrink truncate font-mono text-xs text-subtle-foreground">
              {draft.targetModelId}
            </span>
          )}
          {draft.loadingPreview && <AppSpinner className="size-3 shrink-0" />}
          <span className="shrink-0 text-subtle-foreground" aria-hidden="true">
            ·
          </span>
          <span
            data-testid="switch-strip-hint"
            className="shrink-0 text-sm text-subtle-foreground"
          >
            {strategyHint}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {showCarryToggle && (
            <Button
              type="button"
              size="xs"
              variant={draft.carryContext ? "secondary" : "outline"}
              data-testid="switch-strip-carry-toggle"
              aria-pressed={draft.carryContext}
              disabled={draft.committing}
              onClick={() => onToggleCarryContext(!draft.carryContext)}
              className="text-xs"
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
              className="gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <RotateCcw className="size-3" />
              <span>{t("providerSwitch.stripUndo")}</span>
            </Button>
          )}
        </div>
      </div>

      {(draft.previewError || draft.commitError) && (
        <div
          data-testid="switch-strip-error"
          className="flex items-center gap-1.5 text-xs text-destructive-surface-foreground"
        >
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="min-w-0">
            {draft.commitError ?? draft.previewError}
          </span>
        </div>
      )}
    </div>
  );
}
