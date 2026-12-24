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
  Paperclip,
  RotateCcw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/i18n";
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
  onDismissError: () => void;
}

// Renders one 48x48 square image thumbnail tile or compact file card with progress, error/retry, and remove affordances.
function AttachmentCard({
  item,
  onRemove,
  onRetry,
}: {
  item: ComposerAttachmentItem;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  const { t } = useTranslation();
  const isImage = isImageAttachmentMime(item.mimeType);
  const isPending = item.status === "queued" || item.status === "staging";
  const isFailed = item.status === "failed";

  if (isImage && !isFailed) {
    return (
      <div
        data-testid={`attachment-item-${item.id}`}
        data-attachment-kind="image"
        data-attachment-status={item.status}
        title={`${item.fileName}${item.sizeBytes > 0 ? ` (${formatAttachmentBytes(item.sizeBytes)})` : ""}`}
        className="group relative size-12 shrink-0 overflow-hidden rounded-lg border border-border-subtle bg-surface"
      >
        {item.thumbnailDataUrl ? (
          <img
            src={item.thumbnailDataUrl}
            alt={item.fileName}
            className="size-full object-cover"
          />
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
            <Spinner className="size-4 text-foreground" />
          </div>
        )}

        <Pressable
          type="button"
          data-testid={`attachment-remove-${item.id}`}
          aria-label={t("attachments.removeAction", { name: item.fileName })}
          onClick={() => onRemove(item.id)}
          className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground opacity-0 transition-opacity after:absolute after:-inset-1.5 hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
        >
          <X className="size-2.5" />
        </Pressable>
      </div>
    );
  }

  return (
    <div
      data-testid={`attachment-item-${item.id}`}
      data-attachment-kind={isImage ? "image" : "file"}
      data-attachment-status={item.status}
      title={item.error ? `${item.fileName}: ${item.error}` : item.fileName}
      className={cn(
        "group relative flex h-12 max-w-56 shrink-0 items-center gap-2 rounded-lg border px-2.5 pr-7 transition-colors",
        isFailed
          ? "border-destructive bg-destructive-surface text-destructive-surface-foreground"
          : "border-border-subtle bg-surface text-foreground",
      )}
    >
      <div className="flex size-7 shrink-0 items-center justify-center rounded-md bg-card text-muted-foreground">
        {isPending ? (
          <Spinner className="size-3.5 text-foreground" />
        ) : isFailed ? (
          <AlertCircle className="size-3.5 text-destructive" />
        ) : item.mimeType === "text/plain" ||
          item.mimeType === "text/markdown" ||
          item.mimeType === "application/pdf" ? (
          <FileText className="size-3.5" />
        ) : (
          <Paperclip className="size-3.5" />
        )}
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-medium">{item.fileName}</span>
        <span
          className={cn(
            "truncate text-xs",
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

      {isFailed && (
        <Pressable
          type="button"
          data-testid={`attachment-retry-${item.id}`}
          aria-label={t("attachments.retryAction", { name: item.fileName })}
          title={t("attachments.retryAction", { name: item.fileName })}
          onClick={() => onRetry(item.id)}
          className="relative flex size-5 shrink-0 items-center justify-center rounded-md text-destructive-surface-foreground after:absolute after:-inset-1 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RotateCcw className="size-3" />
        </Pressable>
      )}

      <Pressable
        type="button"
        data-testid={`attachment-remove-${item.id}`}
        aria-label={t("attachments.removeAction", { name: item.fileName })}
        onClick={() => onRemove(item.id)}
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
            />
          ))}
        </div>
      )}

      {scopeError && (
        <div
          data-testid="attachment-limit-error"
          className="flex items-start justify-between gap-2 rounded-lg border border-destructive bg-destructive-surface px-2.5 py-1.5 text-xs text-destructive-surface-foreground"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0 text-destructive" />
            <span className="min-w-0 break-words">{t(scopeError)}</span>
          </div>
          <Pressable
            type="button"
            aria-label={t("errors.dismiss")}
            onClick={onDismissError}
            className="shrink-0 rounded-sm p-0.5 text-destructive-surface-foreground hover:bg-surface-hover"
          >
            <X className="size-3" />
          </Pressable>
        </div>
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
          <div
            key={warning.kind}
            data-testid={`attachment-provider-warning-${warning.kind}`}
            className="flex items-start gap-1.5 rounded-lg bg-warning-surface px-2.5 py-1.5 text-xs text-warning-surface-foreground"
          >
            <Info className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span className="min-w-0 break-words">{message}</span>
          </div>
        );
      })}
    </div>
  );
}
