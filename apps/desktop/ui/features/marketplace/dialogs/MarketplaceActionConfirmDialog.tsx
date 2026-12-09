/**
 * Transparent pre-execution confirmation dialog for Agent Marketplace actions:
 * - Executable install / upgrade preview with exact command, global environment note, and prerequisite checks
 * - Destructive secondary confirmation for "Uninstall local CLI" explicitly guaranteeing preserved user config
 * - Pure `binary` official website guidance + "Refresh detection" CTA
 * - Read-only copyable manual upgrade / uninstall command dialog for external package managers
 * - Live streaming 64 KiB bounded log viewer, one-click Cancel, and post-upgrade conflict alert
 */
import type {
  InstallAction,
  InstallationConflictSummary,
  InstallExecutionPreview,
  InstallTaskSummary,
  MarketplaceAgentEntry,
} from "@pamu/contracts";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  RefreshCw,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { isTerminalInstallStage } from "@/agent/installer";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { AppDialogContent, AppDialogTitle } from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/i18n";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";
import { useModalScope } from "@/state";
import { canConfirmMarketplacePreview } from "./useMarketplaceAction";

export interface MarketplaceActionConfirmBodyProps {
  entry: MarketplaceAgentEntry;
  action: InstallAction;
  loadingPreview: boolean;
  preview: InstallExecutionPreview | null;
  previewError: string | null;
  submitting: boolean;
  submitError: string | null;
  task: InstallTaskSummary | null;
  logLines: readonly string[];
  logTruncated: boolean;
  postUpgradeConflict: InstallationConflictSummary | null;
  onConfirm: () => void;
  onCancelTask: () => void;
  onRefreshAfterWebsite: () => void;
  onClose: () => void;
  onOpenExternalUrl?: (url: string) => Promise<void>;
}

// Resolves the dialog title key based on action and whether execution is automatic, website-only, or manual.
function resolveDialogTitleKey(
  action: InstallAction,
  preview: InstallExecutionPreview | null,
): TranslationKey {
  if (preview && !preview.canExecute) {
    if (preview.websiteUrl && action === "install") {
      return "marketplace.detailActionDialogWebsiteTitle";
    }
    if (action === "uninstall") {
      return "marketplace.detailActionDialogManualUninstallTitle";
    }
    if (action === "upgrade") {
      return "marketplace.detailActionDialogManualUpgradeTitle";
    }
  }
  if (action === "upgrade") return "marketplace.detailActionDialogUpgradeTitle";
  if (action === "uninstall") {
    return "marketplace.detailActionDialogUninstallTitle";
  }
  return "marketplace.detailActionDialogInstallTitle";
}

// Maps an InstallStage to its localized progress badge label and semantic surface classes.
function taskStageMeta(stage: InstallTaskSummary["stage"]): {
  labelKey: TranslationKey;
  toneClass: string;
} {
  switch (stage) {
    case "queued":
      return {
        labelKey: "marketplace.detailActionDialogStageQueued",
        toneClass: "bg-surface text-muted-foreground",
      };
    case "running":
    case "output":
      return {
        labelKey: "marketplace.detailActionDialogStageRunning",
        toneClass: "bg-info-surface text-info-surface-foreground",
      };
    case "succeeded":
      return {
        labelKey: "marketplace.detailActionDialogStageSucceeded",
        toneClass: "bg-success-surface text-success-surface-foreground",
      };
    case "failed":
      return {
        labelKey: "marketplace.detailActionDialogStageFailed",
        toneClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
    case "cancelled":
      return {
        labelKey: "marketplace.detailActionDialogStageCancelled",
        toneClass: "bg-warning-surface text-warning-surface-foreground",
      };
  }
}

// Renders a monospace command block with one-click copy feedback.
function CopyableCommandBox({
  label,
  command,
  testId,
}: {
  label: string;
  command: string;
  testId: string;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-xs font-medium text-subtle-foreground">
          {label}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={`${testId}-copy`}
          onClick={() => void copy(command)}
        >
          {copied ? (
            <Check data-icon="inline-start" />
          ) : (
            <Copy data-icon="inline-start" />
          )}
          <span>
            {copied
              ? t("marketplace.detailActionDialogCopied")
              : t("marketplace.detailActionDialogCopyCommand")}
          </span>
        </Button>
      </div>
      <pre
        data-testid={testId}
        className="overflow-x-auto rounded-lg border border-border-subtle bg-surface px-3 py-2 font-mono text-ui-xs text-foreground"
      >
        {command}
      </pre>
    </div>
  );
}

// Renders prerequisite runtime checks (`node`, `npm`, `uv`) and flags any missing requirement.
function PrerequisiteChecklist({
  preview,
}: {
  preview: InstallExecutionPreview;
}) {
  const { t } = useTranslation();
  if (preview.prerequisites.length === 0) return null;
  const hasMissing = preview.prerequisites.some((item) => !item.available);

  return (
    <div
      data-testid="marketplace-prereq-list"
      className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel p-3.5"
    >
      <span className="text-ui-xs font-medium text-subtle-foreground">
        {t("marketplace.detailActionDialogPrereqsLabel")}
      </span>
      <ul className="flex flex-col gap-1.5">
        {preview.prerequisites.map((check) => (
          <li
            key={check.tool}
            data-testid={`marketplace-prereq-${check.tool}`}
            data-available={check.available ? "true" : "false"}
            className="flex flex-wrap items-center justify-between gap-2 text-ui-xs"
          >
            <span className="inline-flex items-center gap-1.5 font-mono text-foreground">
              {check.available ? (
                <CheckCircle2 className="size-3.5 shrink-0 text-success" />
              ) : (
                <XCircle className="size-3.5 shrink-0 text-destructive" />
              )}
              <span>{check.tool}</span>
              {check.version && (
                <span className="text-subtle-foreground">{check.version}</span>
              )}
              {!check.available && check.minVersion && (
                <span className="text-subtle-foreground">
                  ({check.minVersion})
                </span>
              )}
            </span>
            <span
              className={cn(
                "rounded-md px-1.5 py-0.5 text-ui-xs font-medium",
                check.available
                  ? "bg-success-surface text-success-surface-foreground"
                  : "bg-destructive-surface text-destructive-surface-foreground",
              )}
            >
              {check.available
                ? t("marketplace.detailActionDialogPrereqReady")
                : t("marketplace.detailActionDialogPrereqMissing")}
            </span>
            {check.detail && (
              <span className="w-full text-ui-xs text-muted-foreground">
                {check.detail}
              </span>
            )}
          </li>
        ))}
      </ul>
      {hasMissing && (
        <p
          data-testid="marketplace-prereq-missing-hint"
          className="text-ui-xs text-destructive"
        >
          {t("marketplace.detailActionDialogPrereqMissingHint")}
        </p>
      )}
    </div>
  );
}

// Renders live installer stage, bounded 64 KiB log tail, error/fallback details, and post-upgrade conflict warning.
function LiveExecutionPanel({
  task,
  logLines,
  logTruncated,
  postUpgradeConflict,
}: {
  task: InstallTaskSummary;
  logLines: readonly string[];
  logTruncated: boolean;
  postUpgradeConflict: InstallationConflictSummary | null;
}) {
  const { t } = useTranslation();
  const meta = taskStageMeta(task.stage);
  const isRunning = !isTerminalInstallStage(task.stage);

  return (
    <div
      data-testid="marketplace-execution-panel"
      data-stage={task.stage}
      className="flex flex-col gap-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-ui-xs font-medium",
            meta.toneClass,
          )}
        >
          {isRunning && <Spinner className="size-3" />}
          <span>{t(meta.labelKey)}</span>
        </span>
        <span className="font-mono text-ui-xs text-subtle-foreground">
          {task.taskId}
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-ui-xs font-medium text-subtle-foreground">
            <Terminal className="size-3.5" />
            <span>{t("marketplace.detailActionDialogLogsTitle")}</span>
          </span>
          {logTruncated && (
            <span className="text-ui-xs text-warning">
              {t("marketplace.detailActionDialogLogsTruncated")}
            </span>
          )}
        </div>
        <pre
          data-testid="marketplace-execution-logs"
          className="max-h-56 min-h-24 overflow-y-auto rounded-lg border border-border-subtle bg-surface p-3 font-mono text-ui-xs text-muted-foreground"
        >
          {logLines.length > 0
            ? logLines.join("\n")
            : t("marketplace.detailActionDialogLogsEmpty")}
        </pre>
      </div>

      {task.error && (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={task.error}
        />
      )}

      {task.manualFallback && (
        <CopyableCommandBox
          label={`${task.manualFallback.manager} · ${task.manualFallback.reason}`}
          command={task.manualFallback.command}
          testId="marketplace-manual-fallback-command"
        />
      )}

      {postUpgradeConflict?.shadowedAfterUpgrade && (
        <StatusAlert
          tone="warning"
          density="compact"
          title={t("marketplace.detailConflictsTitle", {
            count: postUpgradeConflict.locations.length,
          })}
          description={t("marketplace.detailConflictsShadowed")}
        />
      )}
    </div>
  );
}

// Pure confirmation & execution body exported separately for deterministic SSR and unit testing.
export function MarketplaceActionConfirmBody({
  entry,
  action,
  loadingPreview,
  preview,
  previewError,
  submitting,
  submitError,
  task,
  logLines,
  logTruncated,
  postUpgradeConflict,
  onConfirm,
  onCancelTask,
  onRefreshAfterWebsite,
  onClose,
  onOpenExternalUrl = openExternalUrl,
}: MarketplaceActionConfirmBodyProps) {
  const { t } = useTranslation();
  const titleKey = resolveDialogTitleKey(action, preview);
  const canConfirm = canConfirmMarketplacePreview(preview);
  const isTaskActive = Boolean(task && !isTerminalInstallStage(task.stage));
  const safeWebsiteUrl =
    preview?.websiteUrl &&
    classifyExternalUrl(preview.websiteUrl).kind === "allowed"
      ? preview.websiteUrl
      : null;

  return (
    <div
      data-testid="marketplace-action-dialog-body"
      data-action={action}
      className="flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1">
        <h2 className="flex items-center gap-2 text-ui-xl font-semibold text-foreground">
          {action === "uninstall" && (
            <AlertTriangle className="size-5 shrink-0 text-destructive" />
          )}
          <span>{t(titleKey, { name: entry.name })}</span>
        </h2>
        {preview && (
          <p className="text-ui-sm text-muted-foreground">
            {t("marketplace.detailActionDialogChannelLabel")}:{" "}
            {preview.channelLabel}
          </p>
        )}
      </div>

      {loadingPreview ? (
        <div className="flex items-center justify-center gap-2.5 py-8 text-muted-foreground">
          <Spinner className="size-4" />
          <span className="text-ui-control">
            {t("marketplace.actionWorking")}
          </span>
        </div>
      ) : previewError ? (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={previewError}
        />
      ) : task ? (
        <LiveExecutionPanel
          task={task}
          logLines={logLines}
          logTruncated={logTruncated}
          postUpgradeConflict={postUpgradeConflict}
        />
      ) : preview ? (
        <div className="flex flex-col gap-3">
          {action === "uninstall" && preview.canExecute && (
            <StatusAlert
              tone="warning"
              density="compact"
              description={t(
                "marketplace.detailActionDialogUninstallPreservesNote",
              )}
            />
          )}

          {preview.canExecute && preview.commandPreview && (
            <CopyableCommandBox
              label={t("marketplace.detailActionDialogCommandLabel")}
              command={preview.commandPreview}
              testId="marketplace-preview-command"
            />
          )}

          {preview.environmentNote && (
            <div className="rounded-lg border border-border-subtle bg-surface px-3.5 py-2.5 text-ui-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                {t("marketplace.detailActionDialogEnvironmentLabel")}:{" "}
              </span>
              <span>{preview.environmentNote}</span>
            </div>
          )}

          <PrerequisiteChecklist preview={preview} />

          {!preview.canExecute && preview.manualGuidance && (
            <div
              data-testid="marketplace-manual-guidance"
              className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-panel p-3.5"
            >
              <div className="text-ui-xs text-muted-foreground">
                <span className="font-medium text-foreground">
                  {preview.manualGuidance.manager} ·{" "}
                  {t("marketplace.detailActionDialogManualReasonLabel")}:{" "}
                </span>
                <span>{preview.manualGuidance.reason}</span>
              </div>
              <CopyableCommandBox
                label={t("marketplace.detailActionDialogManualCommandLabel")}
                command={preview.manualGuidance.command}
                testId="marketplace-manual-guidance-command"
              />
            </div>
          )}

          {!preview.canExecute && safeWebsiteUrl && (
            <div
              data-testid="marketplace-website-guidance"
              className="flex flex-wrap items-center gap-2 pt-1"
            >
              <Button
                type="button"
                size="sm"
                data-testid="marketplace-open-website-button"
                onClick={() => void onOpenExternalUrl(safeWebsiteUrl)}
              >
                <ExternalLink data-icon="inline-start" />
                {t("marketplace.detailActionDialogOpenWebsite")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="marketplace-refresh-after-website-button"
                onClick={onRefreshAfterWebsite}
              >
                <RefreshCw data-icon="inline-start" />
                {t("marketplace.detailActionDialogRefreshAfterWebsite")}
              </Button>
            </div>
          )}
        </div>
      ) : null}

      {submitError && (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={submitError}
        />
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3">
        {isTaskActive ? (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="marketplace-cancel-task-button"
            onClick={onCancelTask}
          >
            <Square data-icon="inline-start" />
            {t("marketplace.detailActionDialogCancelTask")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClose}
            disabled={submitting}
          >
            {t("marketplace.detailActionDialogClose")}
          </Button>
        )}

        {!task && preview?.canExecute && (
          <Button
            type="button"
            variant={action === "uninstall" ? "destructive" : "default"}
            size="sm"
            data-testid="marketplace-confirm-action-button"
            disabled={!canConfirm || submitting}
            onClick={onConfirm}
          >
            {submitting && <Spinner data-icon="inline-start" />}
            <span>
              {action === "install"
                ? t("marketplace.detailActionDialogConfirmInstall")
                : action === "upgrade"
                  ? t("marketplace.detailActionDialogConfirmUpgrade")
                  : t("marketplace.detailActionDialogConfirmUninstall")}
            </span>
          </Button>
        )}
      </div>
    </div>
  );
}

export interface MarketplaceActionConfirmDialogProps
  extends Omit<MarketplaceActionConfirmBodyProps, "entry"> {
  open: boolean;
  entry: MarketplaceAgentEntry | null;
}

// Modal wrapper registering blocking modal scope while open.
export function MarketplaceActionConfirmDialog({
  open,
  entry,
  ...bodyProps
}: MarketplaceActionConfirmDialogProps) {
  const { t } = useTranslation();
  useModalScope("marketplace-action-confirm-dialog", open && Boolean(entry));
  if (!entry) return null;
  const titleKey = resolveDialogTitleKey(bodyProps.action, bodyProps.preview);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) bodyProps.onClose();
      }}
    >
      <AppDialogContent className="sm:max-w-xl">
        <AppDialogTitle className="sr-only">
          {t(titleKey, { name: entry.name })}
        </AppDialogTitle>
        <MarketplaceActionConfirmBody entry={entry} {...bodyProps} />
      </AppDialogContent>
    </Dialog>
  );
}
