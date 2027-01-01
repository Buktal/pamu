/** Inline clone progress, live output tail, and structured error/retry panel. */
import { AlertCircle, Loader2, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { cloneFailureTranslationKey } from "./cloneUrlUtils";
import type { ActiveCloneState } from "./useAddRepositoryDialog";

interface CloneProgressPanelProps {
  cloneState: ActiveCloneState;
  onRetry: () => void;
}

/** Displays streaming Git clone progress or a concise failure/cancelled banner with retry. */
export function CloneProgressPanel({
  cloneState,
  onRetry,
}: CloneProgressPanelProps) {
  const { t } = useTranslation();

  if (cloneState.status === "idle") {
    return null;
  }

  if (cloneState.status === "running" || cloneState.status === "cancelling") {
    const percent = cloneState.progressPercent;
    return (
      <div
        data-testid="add-repo-clone-progress"
        className="space-y-2 rounded-lg border border-border bg-surface/70 p-3"
      >
        <div className="flex items-center justify-between gap-2 text-xs font-medium text-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Loader2 className="size-3.5 animate-spin text-primary" />
            {cloneState.status === "cancelling"
              ? t("addRepository.cancellingClone")
              : t("addRepository.cloneProgressTitle")}
          </span>
          {percent !== null && (
            <span className="tabular-nums text-muted-foreground">
              {percent}%
            </span>
          )}
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary transition-all duration-200"
            style={{
              width: percent !== null ? `${Math.min(100, percent)}%` : "40%",
            }}
          />
        </div>
        {cloneState.lines.length > 0 && (
          <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap break-all rounded-md bg-background/80 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
            {cloneState.lines.join("\n")}
          </pre>
        )}
      </div>
    );
  }

  if (cloneState.status === "cancelled") {
    return (
      <div
        data-testid="add-repo-clone-cancelled"
        className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface/60 px-3 py-2 text-xs text-muted-foreground"
      >
        <span>{t("addRepository.cloneCancelled")}</span>
        <Button size="xs" variant="ghost" onClick={onRetry}>
          <RotateCcw className="size-3" />
          {t("addRepository.retryAction")}
        </Button>
      </div>
    );
  }

  const summary = t(cloneFailureTranslationKey(cloneState.failureKind));
  const detail = cloneState.errorMessage?.trim();

  return (
    <div
      data-testid="add-repo-clone-error"
      role="alert"
      className="space-y-1.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 text-destructive">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span className="font-medium leading-snug">{summary}</span>
        </div>
        <Button size="xs" variant="outline" onClick={onRetry}>
          <RotateCcw className="size-3" />
          {t("addRepository.retryAction")}
        </Button>
      </div>
      {detail && (
        <p className="line-clamp-3 pl-5 font-mono text-[11px] text-muted-foreground">
          {detail}
        </p>
      )}
    </div>
  );
}
