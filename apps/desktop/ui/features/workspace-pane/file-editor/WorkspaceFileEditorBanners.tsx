/**
 * Inline semantic status banners for the workspace file editor pane:
 * - Capacity & dirty-buffer budget notice (`16 tabs` all-dirty / `16 MiB` budget exceeded)
 * - Over-2 MiB read-only info banner with explicit external-app open CTA (`2 MiB < size <= 8 MiB`)
 * - Recoverable save failure banner displaying sanitized copy, traceable Pamu Error ID, and Retry CTA
 */

import { WORKSPACE_EDIT_MAX_BYTES } from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  Info,
  RotateCw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { formatFileByteSize } from "../file-preview/filePreviewModel";
import type { FileEditorNotice, FileSaveErrorInfo } from "./fileEditorModel";

export interface WorkspaceFileLimitNoticeBannerProps {
  notice: FileEditorNotice;
  onDismiss: () => void;
}

export interface WorkspaceFileOverEditLimitBannerProps {
  byteLength: number;
  onOpenExternal: () => void;
}

export interface WorkspaceFileSaveErrorBannerProps {
  error: FileSaveErrorInfo;
  saving: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}

// Renders a semantic warning banner when the 16-tab all-dirty or 16 MiB dirty-buffer cap is reached.
export function WorkspaceFileLimitNoticeBanner({
  notice,
  onDismiss,
}: WorkspaceFileLimitNoticeBannerProps) {
  const { t } = useTranslation();
  const message = notice.params
    ? t(notice.messageKey, notice.params)
    : t(notice.messageKey);

  return (
    <div
      data-testid="workspace-files-limit-notice"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <StatusAlert
        tone="warning"
        density="compact"
        icon={<AlertTriangle />}
        description={message}
        action={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("files.dismissBanner")}
            onClick={onDismiss}
            className="text-warning-surface-foreground"
          >
            <X />
          </Button>
        }
      />
    </div>
  );
}

// Renders a semantic info banner for read-only previews exceeding the 2 MiB edit cap with an external-open CTA.
export function WorkspaceFileOverEditLimitBanner({
  byteLength,
  onOpenExternal,
}: WorkspaceFileOverEditLimitBannerProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="workspace-file-over-edit-limit-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <StatusAlert
        tone="info"
        icon={<Info />}
        title={t("files.overEditLimitBannerTitle")}
        description={t("files.overEditLimitBannerDescription", {
          size: formatFileByteSize(byteLength),
          limit: formatFileByteSize(WORKSPACE_EDIT_MAX_BYTES),
        })}
        action={
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="workspace-file-over-edit-limit-open-external"
            onClick={onOpenExternal}
            className="border-info bg-card"
          >
            <ExternalLink />
            <span>{t("files.openExternal")}</span>
          </Button>
        }
      />
    </div>
  );
}

// Renders a recoverable save failure banner with sanitized detail, traceable Pamu Error ID, and Retry button.
export function WorkspaceFileSaveErrorBanner({
  error,
  saving,
  onRetry,
  onDismiss,
}: WorkspaceFileSaveErrorBannerProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="workspace-file-save-error-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <StatusAlert
        tone="destructive"
        icon={<AlertCircle />}
        title={t("files.saveErrorTitle")}
        description={<span className="break-words">{error.message}</span>}
        action={
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="workspace-file-save-retry-button"
              disabled={saving}
              onClick={onRetry}
              className="border-destructive bg-card"
            >
              <RotateCw />
              <span>{t("files.saveRetryAction")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("files.dismissBanner")}
              onClick={onDismiss}
              className="text-destructive-surface-foreground"
            >
              <X />
            </Button>
          </>
        }
      >
        {error.errorId && (
          <span
            data-testid="workspace-file-save-error-id"
            className="font-mono text-ui-xs tabular-nums text-destructive-surface-foreground"
          >
            {t("files.saveErrorIdLabel")}: {error.errorId}
          </span>
        )}
      </StatusAlert>
    </div>
  );
}
