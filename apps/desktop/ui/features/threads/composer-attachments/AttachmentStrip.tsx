/**
 * Composer attachment strip rendered above the prompt editor.
 * Displays 48x48 image thumbnail tiles before generic file cards, staging progress indicators,
 * hover/focus cancel/remove buttons, failed cards with one-click retry, and proactive provider capability warnings.
 */

import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  FileText,
  Image as ImageIcon,
  Info,
  RotateCcw,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AttachmentDocumentPreviewDialog,
  detectDocumentPreviewKind,
} from "@/components/document-preview";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { ImageLightboxDialog } from "@/components/image-preview";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import type { TranslationKey } from "@/i18n";
import { homeQuoteScope, useNavigationStore } from "@/state";
import {
  type ComposerAttachmentItem,
  formatAttachmentBytes,
  isImageAttachmentMime,
  type ProviderAttachmentWarning,
} from "./attachmentModel";

interface AttachmentStripProps {
  items: readonly ComposerAttachmentItem[];
  scopeError: TranslationKey | null;
  providerWarnings: readonly ProviderAttachmentWarning[];
  providerLabel: string;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onExpandToText?: (id: string) => void;
  onDismissError: () => void;
}

// Renders one 48x48 square image thumbnail tile or compact file card with progress, error/retry, and remove affordances.
function AttachmentCard({
  item,
  onRemove,
  onRetry,
  onExpandToText,
}: {
  item: ComposerAttachmentItem;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onExpandToText?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [docPreviewOpen, setDocPreviewOpen] = useState(false);
  const isImage = isImageAttachmentMime(item.mimeType);
  const isPending = item.status === "queued" || item.status === "staging";
  const isFailed = item.status === "failed";
  const docKind = !isImage
    ? detectDocumentPreviewKind(item.fileName, item.mimeType)
    : null;
  const canOpenDocPreview = Boolean(
    docKind && !isFailed && !isPending && item.stagedId,
  );
  const canOpenLightbox =
    isImage && !isFailed && !isPending && Boolean(item.thumbnailDataUrl);

  if (isImage && !isFailed) {
    return (
      <>
        <div
          data-testid={`attachment-item-${item.id}`}
          data-attachment-kind="image"
          data-attachment-status={item.status}
          title={`${item.fileName}${item.sizeBytes > 0 ? ` (${formatAttachmentBytes(item.sizeBytes)})` : ""}`}
          className="group relative size-12 shrink-0 overflow-hidden rounded-lg border border-border-subtle bg-surface"
        >
          {item.thumbnailDataUrl ? (
            <Pressable
              type="button"
              data-testid={`attachment-preview-${item.id}`}
              aria-label={t("imageAnnotation.openPreview")}
              disabled={!canOpenLightbox}
              onClick={() => {
                if (canOpenLightbox) setLightboxOpen(true);
              }}
              className="size-full cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
            >
              <img
                src={item.thumbnailDataUrl}
                alt={item.fileName}
                className="size-full object-cover"
              />
            </Pressable>
          ) : (
            <div className="flex size-full items-center justify-center text-muted-foreground">
              <ImageIcon className="size-4" />
            </div>
          )}

          {isPending && (
            <div
              data-testid={`attachment-progress-${item.id}`}
              className="absolute inset-0 flex items-center justify-center bg-drop-overlay"
            >
              <AppSpinner className="size-4 text-foreground" />
            </div>
          )}

          <Pressable
            type="button"
            data-testid={`attachment-remove-${item.id}`}
            aria-label={t("attachments.removeAction", { name: item.fileName })}
            onClick={(event) => {
              event.stopPropagation();
              onRemove(item.id);
            }}
            className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground opacity-0 transition-opacity after:absolute after:-inset-1.5 hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
          >
            <X className="size-2.5" />
          </Pressable>
        </div>
        {canOpenLightbox && (
          <ImageLightboxDialog
            open={lightboxOpen}
            onOpenChange={setLightboxOpen}
            src={item.thumbnailDataUrl}
            title={item.fileName}
          />
        )}
      </>
    );
  }

  return (
    <>
      <div
        data-testid={`attachment-item-${item.id}`}
        data-attachment-kind={isImage ? "image" : "file"}
        data-attachment-status={item.status}
        title={item.error ? `${item.fileName}: ${item.error}` : item.fileName}
        className={cn(
          "group relative flex h-12 max-w-56 shrink-0 items-center gap-2 rounded-lg border px-2.5 pr-7 transition-colors",
          isFailed
            ? "border-destructive/30 bg-destructive-surface text-destructive-surface-foreground"
            : "border-border-subtle bg-surface text-foreground",
          canOpenDocPreview ? "hover:border-border-hover" : undefined,
        )}
      >
        {canOpenDocPreview ? (
          <Pressable
            type="button"
            data-testid={`attachment-preview-${item.id}`}
            aria-label={item.fileName}
            onClick={() => setDocPreviewOpen(true)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <WorkspaceFileIcon
              name={item.fileName}
              kind="file"
              className="size-4 shrink-0"
            />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium">
                {item.fileName}
              </span>
              <span className="truncate text-xs tabular-nums text-muted-foreground">
                {formatAttachmentBytes(item.sizeBytes)}
              </span>
            </div>
          </Pressable>
        ) : (
          <>
            {isPending ? (
              <AppSpinner className="size-4 shrink-0 text-foreground" />
            ) : isFailed ? (
              <AlertCircle className="size-4 shrink-0 text-destructive-surface-foreground" />
            ) : (
              <WorkspaceFileIcon
                name={item.fileName}
                kind="file"
                className="size-4 shrink-0"
              />
            )}

            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium">
                {item.fileName}
              </span>
              <span
                className={cn(
                  "truncate text-xs tabular-nums",
                  isFailed
                    ? "text-destructive-surface-foreground"
                    : "text-muted-foreground",
                )}
              >
                {isFailed
                  ? (item.error ?? t("attachments.stageFailedShort"))
                  : isPending
                    ? t("attachments.stagingStatus")
                    : formatAttachmentBytes(item.sizeBytes)}
              </span>
            </div>
          </>
        )}

        {item.source === "oversized_text" &&
          !isPending &&
          !isFailed &&
          onExpandToText && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Pressable
                    type="button"
                    data-testid={`attachment-expand-${item.id}`}
                    aria-label={t("attachments.expandToTextAction")}
                    onClick={() => onExpandToText(item.id)}
                    className="relative flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <FileText className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="top">
                <span className="text-sm">
                  {t("attachments.expandToTextAction")}
                </span>
              </AppTooltipContent>
            </Tooltip>
          )}

        {isFailed && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Pressable
                  type="button"
                  data-testid={`attachment-retry-${item.id}`}
                  aria-label={t("attachments.retryAction", {
                    name: item.fileName,
                  })}
                  onClick={() => onRetry(item.id)}
                  className="relative flex size-6 shrink-0 items-center justify-center rounded-md text-destructive-surface-foreground hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
              <RotateCcw className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">
                {t("attachments.retryAction", { name: item.fileName })}
              </span>
            </AppTooltipContent>
          </Tooltip>
        )}

        <Pressable
          type="button"
          data-testid={`attachment-remove-${item.id}`}
          aria-label={t("attachments.removeAction", { name: item.fileName })}
          onClick={(event) => {
            event.stopPropagation();
            onRemove(item.id);
          }}
          className={cn(
            "absolute top-1 right-1 flex size-4 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground transition-opacity after:absolute after:-inset-1.5 hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isFailed || isPending
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100",
          )}
        >
          <X className="size-2.5" />
        </Pressable>
      </div>
      {canOpenDocPreview && docKind && (
        <AttachmentDocumentPreviewDialog
          open={docPreviewOpen}
          onOpenChange={setDocPreviewOpen}
          threadId={null}
          attachmentId={item.stagedId}
          fileName={item.fileName}
          documentKind={docKind}
          sizeBytes={item.sizeBytes}
          targetScopeId={activeThreadId ?? homeQuoteScope(activeWorkspaceId)}
        />
      )}
    </>
  );
}

// Renders the composer attachment strip, limit errors, and proactive provider inline-limit warnings.
export function AttachmentStrip({
  items,
  scopeError,
  providerWarnings,
  providerLabel,
  onRemove,
  onRetry,
  onExpandToText,
  onDismissError,
}: AttachmentStripProps) {
  const { t } = useTranslation();
  if (items.length === 0 && !scopeError && providerWarnings.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="composer-attachment-strip"
      className="flex flex-col gap-1.5 border-b border-border-subtle px-3.5 pt-2.5 pb-2"
    >
      {items.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {items.map((item) => (
            <AttachmentCard
              key={item.id}
              item={item}
              onRemove={onRemove}
              onRetry={onRetry}
              onExpandToText={onExpandToText}
            />
          ))}
        </div>
      )}

      {scopeError && (
        <StatusAlert
          tone="destructive"
          density="compact"
          flush
          data-testid="attachment-limit-error"
          icon={<AlertTriangle />}
          description={t(scopeError)}
          className="px-0 py-1"
          action={
            <Pressable
              type="button"
              aria-label={t("errors.dismiss")}
              onClick={onDismissError}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-destructive-surface-foreground hover:bg-surface-hover"
            >
              <X className="size-3.5" />
            </Pressable>
          }
        />
      )}

      {providerWarnings.map((warning) => {
        const message =
          warning.kind === "pdf_path_fallback"
            ? t("attachments.warningPdfPathFallback", {
                provider: providerLabel,
              })
            : warning.kind === "image_path_fallback"
              ? t("attachments.warningImagePathFallback", {
                  provider: providerLabel,
                })
              : warning.kind === "oversized_inline_fallback"
                ? t("attachments.warningOversizedInlineFallback", {
                    provider: providerLabel,
                    limit: formatAttachmentBytes(warning.limitBytes ?? 0),
                  })
                : t("attachments.warningInlineLimitLower", {
                    provider: providerLabel,
                    limit: formatAttachmentBytes(warning.limitBytes ?? 0),
                  });

        return (
          <StatusAlert
            key={warning.kind}
            tone="warning"
            role="status"
            density="compact"
            flush
            data-testid={`attachment-provider-warning-${warning.kind}`}
            icon={<Info />}
            description={message}
            className="px-0 py-1"
          />
        );
      })}
    </div>
  );
}
